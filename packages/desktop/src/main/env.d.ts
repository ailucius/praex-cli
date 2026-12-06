interface ImportMetaEnv {
  readonly OPENCODE_CHANNEL: string
  readonly PRAEX_MAC_SIGNED: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

declare module "virtual:opencode-server" {
  export namespace Server {
    export const listen: typeof import("../../../opencode/dist/types/src/node").Server.listen
    export type Listener = import("../../../opencode/dist/types/src/node").Server.Listener
  }
  export namespace Config {
    export const get: typeof import("../../../opencode/dist/types/src/node").Config.get
    export type Info = import("../../../opencode/dist/types/src/node").Config.Info
  }
  export const bootstrap: typeof import("../../../opencode/dist/types/src/node").bootstrap
  // Stage 2 item 14 part C (6 Dec). Written out, not `typeof import(...)`: dist/types is never generated, so those
  // resolve to any under skipLibCheck. The e2e run against a local relay checks these match the real exports.
  export const createRemoteControl: import("./sidecar-remote").CreateRemoteControl
  export const inProcessDispatch: (request: Request) => Promise<Response>
}
