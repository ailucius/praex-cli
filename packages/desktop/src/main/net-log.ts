// The app's net log: a diagnostics file that goes into "export debug logs".
//
// Chromium can cap a net log's size only with a scratch folder that the network service creates
// in the temp folder (services/network/net_log_exporter.cc). On macOS that service is sandboxed,
// and from Electron 45 (Chromium 156) its sandbox no longer allows writing there, so a size-limited
// start is refused with net::ERR_INSUFFICIENT_RESOURCES. A log without a limit needs no scratch
// folder. That is the fallback here, with the size kept in check by the app: over the limit the
// log starts over, and the part before that is kept as one "previous" file.
//
// No electron import, so it is unit-testable.

type NetLog = {
  readonly currentlyLogging: boolean
  startLogging(path: string, options: { captureMode: "default"; maxFileSize?: number }): Promise<void>
  stopLogging(): Promise<void>
}

export const previousNetLog = (path: string) => path.replace(/\.netlog$/, ".previous.netlog")

export function createNetLog(input: {
  netLog: NetLog
  limit: number
  size: (path: string) => number | undefined
  rename: (from: string, to: string) => void
  log: (message: string, extra: Record<string, unknown>, level?: "info" | "warn") => void
}) {
  // capped: Chromium refused to limit this log, so cap() does it
  const state: { path?: string; capped?: boolean } = {}

  return {
    async start(path: string) {
      if (input.netLog.currentlyLogging) return
      state.path = path
      state.capped = await input.netLog.startLogging(path, { captureMode: "default", maxFileSize: input.limit }).then(
        () => false,
        async (error) => {
          input.log("size-limited net log refused, the app caps it instead", { error: String(error) }, "warn")
          // a refused start leaves Electron's exporter in place; stopping releases it (and rejects)
          await input.netLog.stopLogging().catch(() => undefined)
          await input.netLog.startLogging(path, { captureMode: "default" })
          return true
        },
      )
      input.log("net log started", { path, limited: !state.capped })
    },

    // Run on a timer. Does nothing for a log that Chromium limits itself.
    async cap() {
      const path = state.path
      if (!path || !state.capped || !input.netLog.currentlyLogging) return
      if ((input.size(path) ?? 0) < input.limit) return
      await input.netLog.stopLogging().catch(() => undefined)
      input.rename(path, previousNetLog(path))
      await input.netLog.startLogging(path, { captureMode: "default" })
      input.log("net log started over at its size limit", { path })
    },
  }
}
