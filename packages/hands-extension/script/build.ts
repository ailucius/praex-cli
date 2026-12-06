import fs from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const dist = path.join(root, "dist")

fs.rmSync(dist, { recursive: true, force: true })
const result = await Bun.build({
  entrypoints: [path.join(root, "src/sw.ts")],
  outdir: dist,
  target: "browser",
  format: "esm",
})
if (!result.success) {
  for (const log of result.logs) console.error(String(log))
  process.exit(1)
}
fs.copyFileSync(path.join(root, "manifest.json"), path.join(dist, "manifest.json"))
console.log(`built ${dist}`)
