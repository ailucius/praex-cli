import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * CoW Workspace + Context Snapshot Backtracking ("Branch-on-Doubt").
 *
 * Captures lightweight git tree snapshots via a private temporary GIT_INDEX_FILE
 * so the user's real .git/index and staged changes are never disturbed.
 * When a solver hypothesis hits a doom loop or failing test dead-end, both the
 * working tree (excluding pre-existing user untracked WIP) and the conversation
 * context rewind cleanly to the checkpoint, leaving only a concise <dead-end-note>.
 *
 * Opt-in only (PRAEX_BRANCH_BACKTRACK=1 or --branch-backtrack), default off.
 */

export const DEFAULT_MAX_BACKTRACKS = 3

export type BacktrackFailureKind = "doom_loop" | "test_failure" | "timeout" | "manual"

export interface DeadEndNote {
  readonly branchId: string
  readonly checkpointId: string
  readonly hypothesis: string
  readonly failureKind: BacktrackFailureKind
  readonly errorSignature: string
  readonly commandsTried: readonly string[]
  readonly filesTouched: readonly string[]
  readonly doNotRepeat: string
  readonly recordedAt: number
}

export interface WorkspaceSnapshot {
  readonly id: string
  readonly label: string
  readonly repoDir: string
  readonly treeSha: string
  readonly untrackedBaseline: ReadonlySet<string>
  readonly messageCursor: string | undefined
  readonly createdAt: number
}

export interface RestoreSummary {
  readonly snapshotId: string
  readonly treeSha: string
  readonly revertedFiles: readonly string[]
  readonly removedFiles: readonly string[]
  readonly preservedUntracked: readonly string[]
}

export interface BacktrackMessage {
  readonly id: string
  readonly role: "user" | "assistant" | "system"
  readonly text?: string
}

export function isBranchBacktrackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.PRAEX_BRANCH_BACKTRACK ?? "").trim().toLowerCase()
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on"
}

function runGit(
  repoDir: string,
  args: string[],
  envExtra?: Record<string, string>,
): { ok: boolean; stdout: string; stderr: string; status: number } {
  const res = spawnSync("git", args, {
    cwd: repoDir,
    env: envExtra ? { ...process.env, ...envExtra } : process.env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
  return {
    ok: res.status === 0 && !res.error,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? String(res.error) : ""),
    status: res.status ?? 1,
  }
}

function splitNull(raw: string): string[] {
  if (!raw) return []
  return raw.split("\0").filter((entry) => entry.length > 0)
}

function listUntrackedNonIgnored(repoDir: string): string[] {
  const res = runGit(repoDir, ["ls-files", "--others", "--exclude-standard", "-z"])
  if (!res.ok) return []
  return splitNull(res.stdout)
}

function listTrackedFiles(repoDir: string): string[] {
  const res = runGit(repoDir, ["ls-files", "-z"])
  if (!res.ok) return []
  return splitNull(res.stdout)
}

function tempIndexPath(prefix: string): string {
  const suffix = crypto.randomBytes(6).toString("hex")
  return path.join(os.tmpdir(), `praex-${prefix}-${process.pid}-${suffix}.index`)
}

function safeUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath)
  } catch {}
}

/**
 * Capture a clean git tree snapshot of all tracked files in `repoDir` (reflecting
 * current working-tree modifications) without touching `.git/index`.
 * Pre-existing untracked files are recorded in `untrackedBaseline` so they are
 * never deleted when rewinding.
 */
export function captureWorkspaceSnapshot(input: {
  repoDir: string
  label: string
  messageCursor?: string
}): WorkspaceSnapshot {
  const repoDir = path.resolve(input.repoDir)
  const top = runGit(repoDir, ["rev-parse", "--show-toplevel"])
  if (!top.ok) {
    throw new Error(`Not a git repository: ${repoDir} (${top.stderr.trim()})`)
  }
  const root = top.stdout.trim()
  const untrackedBaseline = new Set(listUntrackedNonIgnored(root))

  const idxFile = tempIndexPath("snap")
  try {
    const env = { GIT_INDEX_FILE: idxFile }
    // Seed temporary index from HEAD (if it exists) so tracked deletions/modifications register cleanly.
    const hasHead = runGit(root, ["rev-parse", "--verify", "HEAD"]).ok
    if (hasHead) {
      const readTree = runGit(root, ["read-tree", "HEAD"], env)
      if (!readTree.ok) {
        throw new Error(`Failed to initialize snapshot index: ${readTree.stderr.trim()}`)
      }
      // Update only tracked files in the temp index from the working tree (keeps real index untouched).
      const addTracked = runGit(root, ["add", "-u"], env)
      if (!addTracked.ok) {
        throw new Error(`Failed to stage tracked files in snapshot index: ${addTracked.stderr.trim()}`)
      }
    } else {
      // Unborn HEAD: capture currently tracked files from real index if any exist.
      const tracked = listTrackedFiles(root)
      if (tracked.length > 0) {
        const add = runGit(root, ["add", "--", ...tracked], env)
        if (!add.ok) {
          throw new Error(`Failed to stage files in snapshot index: ${add.stderr.trim()}`)
        }
      }
    }

    const written = runGit(root, ["write-tree"], env)
    if (!written.ok) {
      throw new Error(`Failed to write snapshot git tree: ${written.stderr.trim()}`)
    }

    return {
      id: `snap_${crypto.randomBytes(4).toString("hex")}`,
      label: input.label,
      repoDir: root,
      treeSha: written.stdout.trim(),
      untrackedBaseline,
      messageCursor: input.messageCursor,
      createdAt: Date.now(),
    }
  } finally {
    safeUnlink(idxFile)
  }
}

/**
 * Restore tracked files in `snapshot.repoDir` back to `snapshot.treeSha` and remove
 * only untracked non-ignored files created AFTER the snapshot was captured.
 * Pre-existing user untracked files in `snapshot.untrackedBaseline` are strictly preserved.
 */
export function restoreWorkspaceSnapshot(snapshot: WorkspaceSnapshot): RestoreSummary {
  const root = snapshot.repoDir
  const idxFile = tempIndexPath("restore")
  try {
    const env = { GIT_INDEX_FILE: idxFile }
    const readTree = runGit(root, ["read-tree", snapshot.treeSha], env)
    if (!readTree.ok) {
      throw new Error(`Failed to load snapshot tree ${snapshot.treeSha}: ${readTree.stderr.trim()}`)
    }

    // Determine which tracked files currently differ by content from the snapshot tree.
    const diffNames = runGit(root, ["diff", "--name-only", "-z", snapshot.treeSha])
    const revertedFiles = diffNames.ok ? splitNull(diffNames.stdout) : []

    // Checkout exact file contents from snapshot tree into the working tree without touching .git/index.
    const checkout = runGit(root, ["checkout-index", "--all", "--force"], env)
    if (!checkout.ok) {
      throw new Error(`Failed to restore working tree from ${snapshot.treeSha}: ${checkout.stderr.trim()}`)
    }

    // Remove only files created since the snapshot (never delete pre-existing untracked user WIP).
    const currentUntracked = listUntrackedNonIgnored(root)
    const removedFiles: string[] = []
    const preservedUntracked: string[] = []
    for (const rel of currentUntracked) {
      if (snapshot.untrackedBaseline.has(rel)) {
        preservedUntracked.push(rel)
        continue
      }
      const abs = path.join(root, rel)
      try {
        fs.rmSync(abs, { force: true, recursive: true })
        removedFiles.push(rel)
      } catch {}
    }

    return {
      snapshotId: snapshot.id,
      treeSha: snapshot.treeSha,
      revertedFiles,
      removedFiles,
      preservedUntracked,
    }
  } finally {
    safeUnlink(idxFile)
  }
}

/**
 * Compute changed tracked + newly created untracked files since a snapshot.
 */
export function listChangedFilesSince(snapshot: WorkspaceSnapshot): string[] {
  const root = snapshot.repoDir
  const diffRes = runGit(root, ["diff", "--name-only", "-z", snapshot.treeSha])
  const trackedChanged = diffRes.ok ? splitNull(diffRes.stdout) : []
  const newUntracked = listUntrackedNonIgnored(root).filter((rel) => !snapshot.untrackedBaseline.has(rel))
  return Array.from(new Set([...trackedChanged, ...newUntracked])).sort()
}

function sanitizeInline(text: string, maxChars: number): string {
  const flat = text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim()
  return flat.length > maxChars ? flat.slice(0, maxChars - 3).trimEnd() + "..." : flat
}

export function buildDeadEndNote(input: {
  branchId: string
  checkpointId: string
  hypothesis: string
  failureKind: BacktrackFailureKind
  errorSignature: string
  commandsTried?: readonly string[]
  filesTouched?: readonly string[]
  doNotRepeat?: string
}): DeadEndNote {
  const commandsTried = Array.from(
    new Set((input.commandsTried ?? []).map((c) => sanitizeInline(c, 120)).filter(Boolean)),
  ).slice(0, 6)
  const filesTouched = Array.from(new Set((input.filesTouched ?? []).map((f) => f.trim()).filter(Boolean))).slice(0, 12)
  const hypothesis = sanitizeInline(input.hypothesis || "Previous edit attempt", 180)
  const errorSignature = sanitizeInline(input.errorSignature || input.failureKind, 220)
  const doNotRepeat = sanitizeInline(
    input.doNotRepeat ||
      `Do not repeat the "${hypothesis}" approach or re-run the same failing command sequence without changing root cause.`,
    240,
  )
  return {
    branchId: input.branchId,
    checkpointId: input.checkpointId,
    hypothesis,
    failureKind: input.failureKind,
    errorSignature,
    commandsTried,
    filesTouched,
    doNotRepeat,
    recordedAt: Date.now(),
  }
}

export function formatDeadEndNote(note: DeadEndNote): string {
  const lines = [
    `<dead-end-note branch="${note.branchId}" checkpoint="${note.checkpointId}" reason="${note.failureKind}">`,
    `Hypothesis reverted: ${note.hypothesis}`,
    `Observed failure: ${note.errorSignature}`,
  ]
  if (note.filesTouched.length > 0) {
    lines.push(`Reverted files: ${note.filesTouched.join(", ")}`)
  }
  if (note.commandsTried.length > 0) {
    lines.push(`Commands already tried: ${note.commandsTried.join(" | ")}`)
  }
  lines.push(`Next constraint: ${note.doNotRepeat}`)
  lines.push(`</dead-end-note>`)
  return lines.join("\n")
}

/**
 * Rewind a chronological message list back to `checkpointMessageId` (inclusive),
 * pruning all dead-end turns after that cursor and appending a compact dead-end note.
 */
export function rewindContextMessages<T extends BacktrackMessage>(
  messages: readonly T[],
  checkpointMessageId: string | undefined,
  note: DeadEndNote,
  makeNoteMessage: (formatted: string, note: DeadEndNote) => T,
): { kept: T[]; prunedCount: number; formattedNote: string } {
  const formattedNote = formatDeadEndNote(note)
  if (!checkpointMessageId) {
    return {
      kept: [...messages, makeNoteMessage(formattedNote, note)],
      prunedCount: 0,
      formattedNote,
    }
  }
  const idx = messages.findIndex((m) => m.id === checkpointMessageId)
  if (idx < 0) {
    return {
      kept: [...messages, makeNoteMessage(formattedNote, note)],
      prunedCount: 0,
      formattedNote,
    }
  }
  const kept = messages.slice(0, idx + 1)
  const prunedCount = messages.length - kept.length
  kept.push(makeNoteMessage(formattedNote, note))
  return { kept, prunedCount, formattedNote }
}

/**
 * Stateful coordinator for CoW workspace + context backtracking inside a run.
 */
export class BranchBacktrackManager {
  private readonly snapshots: WorkspaceSnapshot[] = []
  private readonly deadEnds: DeadEndNote[] = []
  private readonly maxBacktracks: number
  private readonly repoDir: string

  constructor(opts: { repoDir: string; maxBacktracks?: number }) {
    this.repoDir = path.resolve(opts.repoDir)
    this.maxBacktracks = Math.max(1, opts.maxBacktracks ?? DEFAULT_MAX_BACKTRACKS)
  }

  get backtrackCount(): number {
    return this.deadEnds.length
  }

  get remainingBacktracks(): number {
    return Math.max(0, this.maxBacktracks - this.deadEnds.length)
  }

  get history(): readonly DeadEndNote[] {
    return this.deadEnds
  }

  get latestSnapshot(): WorkspaceSnapshot | undefined {
    return this.snapshots[this.snapshots.length - 1]
  }

  checkpoint(label: string, messageCursor?: string): WorkspaceSnapshot {
    const snap = captureWorkspaceSnapshot({
      repoDir: this.repoDir,
      label,
      messageCursor,
    })
    this.snapshots.push(snap)
    return snap
  }

  canBacktrack(): boolean {
    return this.snapshots.length > 0 && this.deadEnds.length < this.maxBacktracks
  }

  backtrack(input: {
    hypothesis: string
    failureKind: BacktrackFailureKind
    errorSignature: string
    commandsTried?: readonly string[]
    doNotRepeat?: string
    snapshotId?: string
  }): { restored: RestoreSummary; note: DeadEndNote; formattedNote: string } {
    if (!this.canBacktrack()) {
      throw new Error(
        this.snapshots.length === 0
          ? "Cannot backtrack: no workspace checkpoint captured."
          : `Backtrack budget exhausted (${this.deadEnds.length}/${this.maxBacktracks}).`,
      )
    }
    const target = input.snapshotId
      ? this.snapshots.find((s) => s.id === input.snapshotId)
      : this.snapshots[this.snapshots.length - 1]
    if (!target) {
      throw new Error(`Checkpoint not found: ${input.snapshotId}`)
    }
    const touched = listChangedFilesSince(target)
    const restored = restoreWorkspaceSnapshot(target)
    const branchId = `branch_${this.deadEnds.length + 1}`
    const note = buildDeadEndNote({
      branchId,
      checkpointId: target.id,
      hypothesis: input.hypothesis,
      failureKind: input.failureKind,
      errorSignature: input.errorSignature,
      commandsTried: input.commandsTried,
      filesTouched: touched,
      doNotRepeat: input.doNotRepeat,
    })
    this.deadEnds.push(note)
    return { restored, note, formattedNote: formatDeadEndNote(note) }
  }
}
