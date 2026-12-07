// Early dispatch. `praex hands host` is started by Chrome and must stay light: it loads only
// the host module, never the CLI. Nothing here may print at load time (stdout is Chrome's channel).
if (process.argv[2] === "hands" && process.argv[3] === "host") {
  const { runHost } = await import("./hands/host")
  await runHost({ stdin: process.stdin, stdout: process.stdout })
  process.exit(0)
} else {
  await import("./cli/main")
}
