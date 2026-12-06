import fs from "fs/promises"
import path from "path"
import { describe, expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect, Layer, Option } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Npm } from "@opencode-ai/core/npm"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { tmpdir } from "./fixture/tmpdir"

const win = process.platform === "win32"

const writePackage = (dir: string, pkg: Record<string, unknown>) =>
  Bun.write(
    path.join(dir, "package.json"),
    JSON.stringify({
      version: "1.0.0",
      ...pkg,
    }),
  )

const npmLayer = (cache: string) =>
  Npm.layer.pipe(
    Layer.provide(EffectFlock.layer),
    Layer.provide(FSUtil.layer),
    Layer.provide(Global.layerWith({ cache, state: path.join(cache, "state") })),
    Layer.provide(NodeFileSystem.layer),
  )

describe("Npm.sanitize", () => {
  test("keeps normal scoped package specs unchanged", () => {
    expect(Npm.sanitize("@opencode/acme")).toBe("@opencode/acme")
    expect(Npm.sanitize("@opencode/acme@1.0.0")).toBe("@opencode/acme@1.0.0")
    expect(Npm.sanitize("prettier")).toBe("prettier")
  })

  test("handles git https specs", () => {
    const spec = "acme@git+https://github.com/opencode/acme.git"
    const expected = win ? "acme@git+https_//github.com/opencode/acme.git" : spec
    expect(Npm.sanitize(spec)).toBe(expected)
  })
})

describe("Npm.add", () => {
  test("reifies when package cache directory exists without the package installed", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "fixture-provider"))
    await writePackage(path.join(tmp.path, "fixture-provider"), {
      name: "fixture-provider",
      main: "index.js",
    })
    await Bun.write(path.join(tmp.path, "fixture-provider", "index.js"), "export const fixture = true\n")

    const spec = `fixture-provider@file:${path.join(tmp.path, "fixture-provider")}`
    await fs.mkdir(path.join(tmp.path, "cache", "packages", Npm.sanitize(spec)), { recursive: true })

    const entry = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return yield* npm.add(spec)
    }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)

    expect(Option.isSome(entry.entrypoint)).toBe(true)
  })
})

describe("Npm.install", () => {
  test("respects omit from project .npmrc", async () => {
    await using tmp = await tmpdir()

    await writePackage(tmp.path, {
      name: "fixture",
      dependencies: {
        "prod-pkg": "file:./prod-pkg",
      },
      devDependencies: {
        "dev-pkg": "file:./dev-pkg",
      },
    })
    await Bun.write(path.join(tmp.path, ".npmrc"), "omit=dev\n")
    await fs.mkdir(path.join(tmp.path, "prod-pkg"))
    await fs.mkdir(path.join(tmp.path, "dev-pkg"))
    await writePackage(path.join(tmp.path, "prod-pkg"), { name: "prod-pkg" })
    await writePackage(path.join(tmp.path, "dev-pkg"), { name: "dev-pkg" })

    await Npm.install(tmp.path)

    await expect(fs.stat(path.join(tmp.path, "node_modules", "prod-pkg"))).resolves.toBeDefined()
    await expect(fs.stat(path.join(tmp.path, "node_modules", "dev-pkg"))).rejects.toThrow()
  })
})


// 28 Nov (audit 14, A12-25): installing a package must never run its install scripts. The package below writes a
// marker file from postinstall. (Checked: with ignoreScripts false in the constructor this test fails, so it can see
// a script run; the reported bypass through reify's options did not reproduce: reify() does not take ignoreScripts.)
describe("Npm.add install scripts", () => {
  test("a package's postinstall script does not run", async () => {
    await using tmp = await tmpdir()
    const marker = path.join(tmp.path, "postinstall-ran")
    const pkgDir = path.join(tmp.path, "scripted-pkg")
    await fs.mkdir(pkgDir)
    await writePackage(pkgDir, {
      name: "scripted-pkg",
      main: "index.js",
      scripts: { postinstall: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"` },
    })
    await Bun.write(path.join(pkgDir, "index.js"), "module.exports = 1\n")
    const tgz = path.join(tmp.path, "scripted-pkg-1.0.0.tgz")
    const pack = Bun.spawnSync(["tar", "-czf", tgz, "-C", tmp.path, "--transform", "s,^scripted-pkg,package,", "scripted-pkg"])
    expect(pack.exitCode).toBe(0)
    const spec = `scripted-pkg@file:${tgz}`
    await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return yield* npm.add(spec)
    }).pipe(Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)
    expect(await Bun.file(marker).exists()).toBe(false)
  })
})

// 6 Dec: Arborist audits every install by default. The vulnerability check tests each published version of each
// dependency against advisory ranges, synchronously: on the desktop's server (Node) the first folder opened on a fresh
// profile froze the whole server for 60 to 90 s while @opencode-ai/plugin installed (Remote Control and the window got
// no answers). Praex never shows audit results, so an install must not audit. A local registry counts audit calls.
describe("Npm.add audit", () => {
  test("an install never calls the registry's audit endpoints", async () => {
    await using tmp = await tmpdir()
    const pkgDir = path.join(tmp.path, "reg-pkg")
    await fs.mkdir(pkgDir)
    await writePackage(pkgDir, { name: "reg-pkg", main: "index.js" })
    await Bun.write(path.join(pkgDir, "index.js"), "module.exports = 1\n")
    const tgz = path.join(tmp.path, "reg-pkg-1.0.0.tgz")
    const pack = Bun.spawnSync(["tar", "-czf", tgz, "-C", tmp.path, "--transform", "s,^reg-pkg,package,", "reg-pkg"])
    expect(pack.exitCode).toBe(0)
    const audits: string[] = []
    const server: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req: Request): Promise<Response> {
        const url = new URL(req.url)
        if (url.pathname.includes("/-/npm/v1/security/")) {
          audits.push(url.pathname)
          return Response.json({})
        }
        if (url.pathname === "/reg-pkg")
          return Response.json({
            name: "reg-pkg",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "reg-pkg",
                version: "1.0.0",
                main: "index.js",
                dist: { tarball: `http://127.0.0.1:${server.port}/reg-pkg/-/reg-pkg-1.0.0.tgz` },
              },
            },
          })
        if (url.pathname === "/reg-pkg/-/reg-pkg-1.0.0.tgz") return new Response(Bun.file(tgz))
        return new Response("not found", { status: 404 })
      },
    })
    const before = process.env.npm_config_registry
    process.env.npm_config_registry = `http://127.0.0.1:${server.port}/`
    try {
      await Effect.gen(function* () {
        const npm = yield* Npm.Service
        return yield* npm.add("reg-pkg@1.0.0")
      }).pipe(Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)
    } finally {
      if (before === undefined) delete process.env.npm_config_registry
      else process.env.npm_config_registry = before
      server.stop(true)
    }
    const installed = path.join(tmp.path, "cache", "packages", "reg-pkg@1.0.0", "node_modules", "reg-pkg", "index.js")
    expect(await Bun.file(installed).exists()).toBe(true)
    expect(audits).toEqual([])
  })
})
