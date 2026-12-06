// Usage: node run-client.mjs <built client.mjs> <socket>
import { pathToFileURL } from "node:url"

const [, , built, socket] = process.argv
const { HandsClient } = await import(pathToFileURL(built).href)
const client = await HandsClient.connect({ socket, timeoutMs: 5000 })
const result = await client.call("s1", "tabs.list", {})
client.close()
console.log(result?.tabs?.[0]?.id === 7 ? "ok" : "bad " + JSON.stringify(result))
process.exit(0)
