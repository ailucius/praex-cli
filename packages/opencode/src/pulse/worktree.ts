import fs from "node:fs"
import path from "node:path"
import { IN_PROGRESS_GIT_FILES } from "../schedule/store"
import { PulsePaths, recordApproval } from "./store"

export const PULSE_BRANCH_RE = /^praex\/(schedule|pulse)\/[a-z0-9][a-z0-9-]{0,31}\/[a-z0-9][a-z0-9._-]{0,63}$/
export const WORKTREE_DIFF_MAX_BYTES = 64 * 1024

const FALLBACK_AUTHOR = ["-c", "user.name=Praex", "-c", "user.email=noreply@praex.ai"]

export type WorktreeDiffResult = {
  ok: boolean
  stat: string
  diff: string
  files: string[]
  baseBranch: string
  truncated?: boolean
  error?: string
}

export type MergeWorktreeResult = {
  ok: boolean
  branch: string
  mergedInto?: string
  commitSha?: string
  conflict?: boolean
  error?: string
}

export type DiscardWorktreeResult = {
  ok: boolean
  branch: string
  error?: string
}

function git(cwd: string, args: string[], pre: string[] = []) {
  const r = Bun.spawnSync(["git", ...pre, ...args], {
    cwd,
    env: process.env as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    ok: r.exitCode === 0,
    out: r.stdout.toString().trim(),
    rawOut: r.stdout.toString(),
    err: r.stderr.toString().trim(),
  }
}

function firstLine(s: string): string {
  return s.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "git command failed"
}

export function isPulseBranch(branch: string): boolean {
  if (typeof branch !== "string") return false
  if (branch.includes("..")) return false
  return PULSE_BRANCH_RE.test(branch)
}

function resolveBaseBranch(dir: string, pulseBranch: string): string {
  const current = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (current.ok && current.out && current.out !== "HEAD" && current.out !== pulseBranch) {
    return current.out
  }
  for (const candidate of ["main", "master"]) {
    if (git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`]).ok) {
      return candidate
    }
  }
  return "HEAD"
}

function capUtf8Bytes(input: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(input, "utf8")
  if (buf.byteLength <= maxBytes) return { text: input, truncated: false }
  const suffix = "\n... [diff truncated at 64 KB]\n"
  const suffixBytes = Buffer.byteLength(suffix, "utf8")
  const sliced = buf.subarray(0, Math.max(0, maxBytes - suffixBytes)).toString("utf8")
  return { text: sliced + suffix, truncated: true }
}

export function listPulseBranches(dir: string): string[] {
  if (!dir || !fs.existsSync(dir)) return []
  const res = git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/praex/schedule", "refs/heads/praex/pulse"])
  if (!res.ok || !res.out) return []
  return res.out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((branch) => isPulseBranch(branch))
}

export function getWorktreeDiff(dir: string, branch: string): WorktreeDiffResult {
  if (!isPulseBranch(branch)) {
    return {
      ok: false,
      stat: "",
      diff: "",
      files: [],
      baseBranch: "",
      error: `Refused branch "${branch}": only praex/schedule/* and praex/pulse/* branches are allowed.`,
    }
  }
  if (!dir || !fs.existsSync(dir)) {
    return { ok: false, stat: "", diff: "", files: [], baseBranch: "", error: `Folder not found: ${dir}` }
  }
  if (!git(dir, ["rev-parse", "--git-dir"]).ok) {
    return { ok: false, stat: "", diff: "", files: [], baseBranch: "", error: `Not a git repository: ${dir}` }
  }
  if (!git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).ok) {
    return { ok: false, stat: "", diff: "", files: [], baseBranch: "", error: `Branch not found: ${branch}` }
  }

  const baseBranch = resolveBaseBranch(dir, branch)
  const range = `${baseBranch}...${branch}`
  const statRes = git(dir, ["diff", "--stat", range])
  if (!statRes.ok) {
    return { ok: false, stat: "", diff: "", files: [], baseBranch, error: firstLine(statRes.err) }
  }
  const namesRes = git(dir, ["diff", "--name-only", range])
  if (!namesRes.ok) {
    return { ok: false, stat: "", diff: "", files: [], baseBranch, error: firstLine(namesRes.err) }
  }
  const diffRes = git(dir, ["diff", range])
  if (!diffRes.ok) {
    return { ok: false, stat: "", diff: "", files: [], baseBranch, error: firstLine(diffRes.err) }
  }

  const files = namesRes.out
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter(Boolean)
  const capped = capUtf8Bytes(diffRes.rawOut, WORKTREE_DIFF_MAX_BYTES)

  return {
    ok: true,
    stat: statRes.out,
    diff: capped.text,
    files,
    baseBranch,
    ...(capped.truncated ? { truncated: true } : {}),
  }
}

export function mergeWorktreeBranch(
  dir: string,
  branch: string,
  opts: { approvalsFile?: string; targetBranch?: string; now?: () => number } = {},
): MergeWorktreeResult {
  if (!isPulseBranch(branch)) {
    return {
      ok: false,
      branch,
      error: `Refused branch "${branch}": only praex/schedule/* and praex/pulse/* branches can be merged by Pulse.`,
    }
  }
  if (!dir || !fs.existsSync(dir)) {
    return { ok: false, branch, error: `Folder not found: ${dir}` }
  }
  const gitDirRes = git(dir, ["rev-parse", "--absolute-git-dir"])
  if (!gitDirRes.ok || !gitDirRes.out) {
    return { ok: false, branch, error: `Not a git repository: ${dir}` }
  }
  if (!git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).ok) {
    return { ok: false, branch, error: `Branch not found: ${branch}` }
  }

  const inProgress = IN_PROGRESS_GIT_FILES.find((file) => fs.existsSync(path.join(gitDirRes.out, file)))
  if (inProgress) {
    return {
      ok: false,
      branch,
      error: `Cannot merge while a git operation is in progress (${inProgress}).`,
    }
  }

  const status = git(dir, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"])
  if (!status.ok) {
    return { ok: false, branch, error: firstLine(status.err) }
  }
  if (status.out) {
    return {
      ok: false,
      branch,
      error: "Working tree has uncommitted changes. Commit or stash them before approving a Pulse branch.",
    }
  }

  let current = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (!current.ok || !current.out || current.out === "HEAD") {
    return {
      ok: false,
      branch,
      error: "Repository is on a detached HEAD. Check out a target branch before merging.",
    }
  }

  let mergedInto = current.out
  if (opts.targetBranch && opts.targetBranch !== mergedInto) {
    if (!git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${opts.targetBranch}`]).ok) {
      return { ok: false, branch, error: `Target branch not found: ${opts.targetBranch}` }
    }
    const co = git(dir, ["checkout", opts.targetBranch])
    if (!co.ok) {
      return { ok: false, branch, error: firstLine(co.err) }
    }
    mergedInto = opts.targetBranch
  }

  if (mergedInto === branch) {
    return {
      ok: false,
      branch,
      error: `Cannot merge "${branch}" into itself. Check out your target branch first.`,
    }
  }

  const hasEmail = git(dir, ["config", "user.email"]).out !== ""
  const pre = ["-c", "commit.gpgsign=false", ...(hasEmail ? [] : FALLBACK_AUTHOR)]
  const mergeRes = git(dir, ["merge", "--no-ff", "--no-edit", "-m", `Merge Pulse branch ${branch}`, branch], pre)
  if (!mergeRes.ok) {
    const mergeHead = path.join(gitDirRes.out, "MERGE_HEAD")
    const isConflict =
      fs.existsSync(mergeHead) || /conflict/i.test(mergeRes.out) || /conflict/i.test(mergeRes.err)
    if (fs.existsSync(mergeHead)) {
      git(dir, ["merge", "--abort"])
    }
    return {
      ok: false,
      branch,
      mergedInto,
      conflict: isConflict,
      error: isConflict
        ? `Merge conflict when merging ${branch} into ${mergedInto}. Merge was aborted cleanly.`
        : firstLine(mergeRes.err || mergeRes.out),
    }
  }

  const headRes = git(dir, ["rev-parse", "HEAD"])
  const commitSha = headRes.ok ? headRes.out : undefined

  const del = git(dir, ["branch", "-d", branch])
  if (!del.ok) {
    git(dir, ["branch", "-D", branch])
  }

  const resolvedDir = fs.realpathSync(dir)
  recordApproval(
    {
      branch,
      dir: resolvedDir,
      status: "merged",
      updatedAt: (opts.now ?? Date.now)(),
      mergedInto,
      ...(commitSha ? { commitSha } : {}),
    },
    opts.approvalsFile ?? PulsePaths.approvals(),
  )

  return {
    ok: true,
    branch,
    mergedInto,
    ...(commitSha ? { commitSha } : {}),
  }
}

export function discardWorktreeBranch(
  dir: string,
  branch: string,
  opts: { approvalsFile?: string; now?: () => number } = {},
): DiscardWorktreeResult {
  if (!isPulseBranch(branch)) {
    return {
      ok: false,
      branch,
      error: `Refused branch "${branch}": only praex/schedule/* and praex/pulse/* branches can be discarded by Pulse.`,
    }
  }
  if (!dir || !fs.existsSync(dir)) {
    return { ok: false, branch, error: `Folder not found: ${dir}` }
  }
  if (!git(dir, ["rev-parse", "--git-dir"]).ok) {
    return { ok: false, branch, error: `Not a git repository: ${dir}` }
  }
  if (!git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).ok) {
    return { ok: false, branch, error: `Branch not found: ${branch}` }
  }
  const current = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (current.ok && current.out === branch) {
    return {
      ok: false,
      branch,
      error: `Branch "${branch}" is currently checked out. Switch branches before discarding it.`,
    }
  }

  const del = git(dir, ["branch", "-D", branch])
  if (!del.ok) {
    return { ok: false, branch, error: firstLine(del.err) }
  }

  const resolvedDir = fs.realpathSync(dir)
  recordApproval(
    {
      branch,
      dir: resolvedDir,
      status: "discarded",
      updatedAt: (opts.now ?? Date.now)(),
    },
    opts.approvalsFile ?? PulsePaths.approvals(),
  )

  return { ok: true, branch }
}
