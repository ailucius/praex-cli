import fs from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const dist = path.join(root, "dist")

fs.rmSync(dist, { recursive: true, force: true })
const result = await Bun.build({
  entrypoints: [path.join(root, "src/sw.ts"), path.join(root, "src/popup.ts")],
  outdir: dist,
  target: "browser",
  format: "esm",
})
if (!result.success) {
  for (const log of result.logs) console.error(String(log))
  process.exit(1)
}
fs.copyFileSync(path.join(root, "manifest.json"), path.join(dist, "manifest.json"))
for (const file of ["popup.html", "popup.css"]) fs.copyFileSync(path.join(root, "src", file), path.join(dist, file))
fs.cpSync(path.join(root, "src/fonts"), path.join(dist, "fonts"), { recursive: true })
fs.cpSync(path.join(root, "icons"), path.join(dist, "icons"), { recursive: true })
console.log(`built ${dist}`)
