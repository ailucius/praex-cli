import { NodeFileSystem } from "@effect/platform-node"
import { basename, dirname, isAbsolute, join, relative, resolve as pathResolve, sep } from "path"
import { randomUUID } from "crypto"
import { realpathSync } from "fs"
import * as NFS from "fs/promises"
import { lookup } from "mime-types"
import { Context, Effect, FileSystem, Layer, Schema } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { Glob } from "./util/glob"
import { serviceUse } from "./effect/service-use"
import { LayerNode } from "./effect/layer-node"
import { filesystem } from "./effect/layer-node-platform"

export namespace FSUtil {
  export class FileSystemError extends Schema.TaggedErrorClass<FileSystemError>()("FileSystemError", {
    method: Schema.String,
    cause: Schema.optional(Schema.Defect),
  }) {}

  export type Error = PlatformError | FileSystemError

  export interface DirEntry {
    readonly name: string
    readonly type: "file" | "directory" | "symlink" | "other"
  }

  export interface Interface extends FileSystem.FileSystem {
    readonly isDir: (path: string) => Effect.Effect<boolean>
    readonly isFile: (path: string) => Effect.Effect<boolean>
    readonly existsSafe: (path: string) => Effect.Effect<boolean>
    readonly readFileStringSafe: (path: string) => Effect.Effect<string | undefined, Error>
    readonly readJson: (path: string) => Effect.Effect<unknown, Error>
    readonly writeJson: (path: string, data: unknown, mode?: number) => Effect.Effect<void, Error>
    readonly ensureDir: (path: string) => Effect.Effect<void, Error>
    readonly writeWithDirs: (path: string, content: string | Uint8Array, mode?: number) => Effect.Effect<void, Error>
    readonly readDirectoryEntries: (path: string) => Effect.Effect<DirEntry[], Error>
    readonly findUp: (target: string, start: string, stop?: string) => Effect.Effect<string[], Error>
    readonly up: (options: { targets: string[]; start: string; stop?: string }) => Effect.Effect<string[], Error>
    readonly globUp: (pattern: string, start: string, stop?: string) => Effect.Effect<string[], Error>
    readonly glob: (pattern: string, options?: Glob.Options) => Effect.Effect<string[], Error>
    readonly globMatch: (pattern: string, filepath: string) => boolean
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/FileSystem") {}

  export const use = serviceUse(Service)

  export const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const existsSafe = Effect.fn("FileSystem.existsSafe")(function* (path: string) {
        return yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))
      })

      const readFileStringSafe = Effect.fn("FileSystem.readFileStringSafe")(function* (path: string) {
        return yield* fs
          .readFileString(path)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)))
      })

      const isDir = Effect.fn("FileSystem.isDir")(function* (path: string) {
        const info = yield* fs.stat(path).pipe(Effect.catch(() => Effect.void))
        return info?.type === "Directory"
      })

      const isFile = Effect.fn("FileSystem.isFile")(function* (path: string) {
        const info = yield* fs.stat(path).pipe(Effect.catch(() => Effect.void))
        return info?.type === "File"
      })

      const readDirectoryEntries = Effect.fn("FileSystem.readDirectoryEntries")(function* (dirPath: string) {
        return yield* Effect.tryPromise({
          try: async () => {
            const entries = await NFS.readdir(dirPath, { withFileTypes: true })
            return entries.map(
              (e): DirEntry => ({
                name: e.name,
                type: e.isDirectory() ? "directory" : e.isSymbolicLink() ? "symlink" : e.isFile() ? "file" : "other",
              }),
            )
          },
          catch: (cause) => new FileSystemError({ method: "readDirectoryEntries", cause }),
        })
      })

      const readJson = Effect.fn("FileSystem.readJson")(function* (path: string) {
        const text = yield* fs.readFileString(path)
        return yield* Effect.try({
          try: () => JSON.parse(text),
          catch: (cause) => new FileSystemError({ method: "readJson", cause }),
        })
      })

      const writeJson = Effect.fn("FileSystem.writeJson")(function* (path: string, data: unknown, mode?: number) {
        const content = JSON.stringify(data, null, 2)
        yield* writeWithDirs(path, content, mode)
      })

      const ensureDir = Effect.fn("FileSystem.ensureDir")(function* (path: string) {
        yield* fs.makeDirectory(path, { recursive: true })
      })

      const resolveSymlinkTarget = async (filePath: string): Promise<string> => {
        let current = filePath
        for (let hops = 0; hops < 40; hops++) {
          let lst
          try {
            lst = await NFS.lstat(current)
          } catch {
            return current
          }
          if (!lst.isSymbolicLink()) return current
          try {
            return await NFS.realpath(current)
          } catch (err: any) {
            if (err?.code !== "ENOENT") throw err
            const link = await NFS.readlink(current)
            current = pathResolve(dirname(current), link)
          }
        }
        return current
      }

      const writeTempFile = async (tmpPath: string, content: string | Uint8Array, targetMode?: number) => {
        const flags = NFS.constants.O_WRONLY | NFS.constants.O_CREAT | NFS.constants.O_EXCL
        const openMode = targetMode ?? 0o666
        const fh = await NFS.open(tmpPath, flags, openMode)
        try {
          if (typeof content === "string") {
            await fh.writeFile(content, "utf8")
          } else {
            await fh.writeFile(content)
          }
          if (targetMode !== undefined && process.platform !== "win32") {
            const st = await fh.stat()
            if ((st.mode & 0o7777) !== targetMode) {
              await fh.chmod(targetMode)
            }
          }
        } finally {
          await fh.close()
        }
      }

      const renameWithRetry = async (from: string, to: string) => {
        const maxAttempts = process.platform === "win32" ? 5 : 1
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            await NFS.rename(from, to)
            return
          } catch (err: any) {
            const retryable = process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EBUSY")
            if (!retryable || attempt === maxAttempts - 1) throw err
            await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
          }
        }
      }

      const writeWithDirs = Effect.fn("FileSystem.writeWithDirs")(function* (
        path: string,
        content: string | Uint8Array,
        mode?: number,
      ) {
        yield* Effect.tryPromise({
          try: async () => {
            const targetPath = await resolveSymlinkTarget(path)
            const dir = dirname(targetPath)
            const existingStat = await NFS.stat(targetPath).catch(() => undefined)
            if (existingStat?.isDirectory()) {
              const err = Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${targetPath}'`), {
                code: "EISDIR",
              })
              throw err
            }
            if (existingStat?.isFile()) {
              await NFS.access(targetPath, NFS.constants.W_OK)
            }

            const existingMode =
              mode === undefined && process.platform !== "win32" && existingStat?.isFile()
                ? existingStat.mode & 0o7777
                : undefined
            const targetMode = mode ?? existingMode
            const tmp = join(dir, `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`)

            let createdTmp = false
            try {
              try {
                await writeTempFile(tmp, content, targetMode)
                createdTmp = true
              } catch (err: any) {
                if (err?.code === "ENOENT") {
                  await NFS.mkdir(dir, { recursive: true })
                  await writeTempFile(tmp, content, targetMode)
                  createdTmp = true
                } else if (
                  existingStat?.isFile() &&
                  (err?.code === "EACCES" || err?.code === "EROFS" || err?.code === "EPERM")
                ) {
                  // Parent dir forbids creating sibling temp files (e.g. single-file bind mount or ro dir),
                  // while the existing target file itself is writable: fall back to direct in-place write.
                  if (typeof content === "string") {
                    await NFS.writeFile(targetPath, content, "utf8")
                  } else {
                    await NFS.writeFile(targetPath, content)
                  }
                  if (mode !== undefined && process.platform !== "win32") {
                    await NFS.chmod(targetPath, mode)
                  }
                  return
                } else {
                  throw err
                }
              }

              await renameWithRetry(tmp, targetPath)
              createdTmp = false
            } finally {
              if (createdTmp) {
                await NFS.rm(tmp, { force: true }).catch(() => {})
              }
            }
          },
          catch: (cause) => new FileSystemError({ method: "writeWithDirs", cause }),
        })
      })

      const glob = Effect.fn("FileSystem.glob")(function* (pattern: string, options?: Glob.Options) {
        return yield* Effect.tryPromise({
          try: () => Glob.scan(pattern, options),
          catch: (cause) => new FileSystemError({ method: "glob", cause }),
        })
      })

      const findUp = Effect.fn("FileSystem.findUp")(function* (target: string, start: string, stop?: string) {
        const result: string[] = []
        let current = start
        while (true) {
          const search = join(current, target)
          if (yield* fs.exists(search)) result.push(search)
          if (stop === current) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      const up = Effect.fn("FileSystem.up")(function* (options: { targets: string[]; start: string; stop?: string }) {
        const result: string[] = []
        let current = options.start
        while (true) {
          for (const target of options.targets) {
            const search = join(current, target)
            if (yield* fs.exists(search)) result.push(search)
          }
          if (options.stop === current) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      const globUp = Effect.fn("FileSystem.globUp")(function* (pattern: string, start: string, stop?: string) {
        const result: string[] = []
        let current = start
        while (true) {
          const matches = yield* glob(pattern, { cwd: current, absolute: true, include: "file", dot: true }).pipe(
            Effect.catch(() => Effect.succeed([] as string[])),
          )
          result.push(...matches)
          if (stop === current) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      return Service.of({
        ...fs,
        existsSafe,
        readFileStringSafe,
        isDir,
        isFile,
        readDirectoryEntries,
        readJson,
        writeJson,
        ensureDir,
        writeWithDirs,
        findUp,
        up,
        globUp,
        glob,
        globMatch: Glob.match,
      })
    }),
  )

  export const defaultLayer = layer.pipe(Layer.provide(NodeFileSystem.layer))
  export const node = LayerNode.make(layer, [filesystem])

  // Pure helpers that don't need Effect (path manipulation, sync operations)
  export function mimeType(p: string): string {
    return lookup(p) || "application/octet-stream"
  }

  export function normalizePath(p: string): string {
    if (process.platform !== "win32") return p
    const resolved = pathResolve(windowsPath(p))
    try {
      return realpathSync.native(resolved)
    } catch {
      return resolved
    }
  }

  export function normalizePathPattern(p: string): string {
    if (process.platform !== "win32") return p
    if (p === "*") return p
    const match = p.match(/^(.*)[\\/]\*$/)
    if (!match) return normalizePath(p)
    const dir = /^[A-Za-z]:$/.test(match[1]) ? match[1] + "\\" : match[1]
    return join(normalizePath(dir), "*")
  }

  export function resolve(p: string): string {
    const resolved = pathResolve(windowsPath(p))
    try {
      return normalizePath(realpathSync(resolved))
    } catch (e: any) {
      if (e?.code === "ENOENT") return normalizePath(resolved)
      throw e
    }
  }

  export function windowsPath(p: string): string {
    if (process.platform !== "win32") return p
    return p
      .replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/cygdrive\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/mnt\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
  }

  export function overlaps(a: string, b: string) {
    return contains(a, b) || contains(b, a)
  }

  export function contains(parent: string, child: string) {
    const result = relative(parent, child)
    return result === "" || (!isAbsolute(result) && result !== ".." && !result.startsWith(`..${sep}`))
  }
}
