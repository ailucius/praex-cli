// Remote Control requests are served in-process, exactly like the app's own requests: no TCP listener is opened for
// them. If a server password is armed (the desktop always arms one), it applies here too.
// Shared by the terminal's worker and, since 6 Dec (Stage 2 item 14 part C), the desktop's server process.
import { ServerAuth } from "@/server/auth"
import { Server } from "@/server/server"

export async function inProcessDispatch(request: Request) {
  const auth = ServerAuth.header()
  if (auth && !request.headers.has("authorization")) request.headers.set("authorization", auth)
  return Server.Default().app.fetch(request)
}
