declare const OPENCODE_VERSION: string | undefined
declare const OPENCODE_CHANNEL: string | undefined

// Early dispatch. `praex hands host` is started by Chrome and must stay light: it loads only
// the host module, never the CLI. Nothing here may print at load time (stdout is Chrome's channel).
// `--version` / `-v` also fast-paths here before loading yargs and the full CLI command tree.
if (process.argv[2] === "hands" && process.argv[3] === "host") {
  const { runHost } = await import("./hands/host")
  await runHost({ stdin: process.stdin, stdout: process.stdout })
  process.exit(0)
}
if (process.argv.length === 3 && (process.argv[2] === "--version" || process.argv[2] === "-v")) {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE") process.exit(0)
    throw err
  })
  if (process.platform === "win32" && typeof OPENCODE_CHANNEL === "string" && OPENCODE_CHANNEL !== "local") {
    const { cleanupOldBinaries } = await import("./installation/praex-update")
    await Promise.race([cleanupOldBinaries(), new Promise<void>((resolve) => setTimeout(resolve, 1500).unref())])
  }
  if (typeof OPENCODE_VERSION === "string") {
    process.stdout.write(`${OPENCODE_VERSION}\n`)
    process.exit(0)
  }
  const { InstallationVersion } = await import("@opencode-ai/core/installation/version")
  process.stdout.write(`${InstallationVersion}\n`)
  process.exit(0)
}
await import("./cli/main")
