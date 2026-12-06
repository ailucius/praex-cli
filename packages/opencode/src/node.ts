export { Config } from "@/config/config"
export { Server } from "./server/server"
export { bootstrap } from "./cli/bootstrap"
export { Database } from "@opencode-ai/core/database/database"
// Stage 2 item 14 part C (6 Dec): the desktop's server process runs Remote Control with the terminal's own code.
export { createRemoteControl, type RemoteStatus, type StartFailure, type StartResult } from "./remote"
export { inProcessDispatch } from "./remote/in-process"
