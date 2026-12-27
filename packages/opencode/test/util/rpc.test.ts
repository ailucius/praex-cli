import { afterEach, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Rpc } from "../../src/util/rpc"

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "praex-rpc-"))
const workers: Worker[] = []
afterEach(() => {
  for (const worker of workers.splice(0)) worker.terminate()
  fs.rmSync(scratch, { recursive: true, force: true })
})

const calls = {
  add: (input: number) => input + 1,
  broken: (_: undefined): void => {},
  never: (_: undefined): void => {},
}

function start() {
  fs.mkdirSync(scratch, { recursive: true })
  const file = path.join(scratch, "worker.ts")
  fs.writeFileSync(
    file,
    `import { Rpc } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/util/rpc.ts"))}
Rpc.listen({
  add: (input) => input + 1,
  broken: async () => { throw new Error("port 3000 is in use") },
  never: () => new Promise(() => {}),
})
`,
  )
  const worker = new Worker(file)
  workers.push(worker)
  return Rpc.client<typeof calls>(worker)
}

const soon = <T>(promise: Promise<T>) =>
  Promise.race([
    promise.then(
      (value) => ({ value }),
      (error) => ({ error: String(error?.message ?? error) }),
    ),
    Bun.sleep(3000).then(() => "no answer in 3 s"),
  ])

test("a call that fails says why, and the next call still works", async () => {
  const client = start()
  expect(await soon(client.call("add", 1))).toEqual({ value: 2 })
  expect(await soon(client.call("broken", undefined))).toEqual({ error: "port 3000 is in use" })
  expect(await soon(client.call("add", 2))).toEqual({ value: 3 })
})

test("when the other side is gone, open calls and later ones fail instead of waiting for ever", async () => {
  const client = start()
  await client.call("add", 1)
  const open = soon(client.call("never", undefined))
  client.close(new Error("The engine stopped."))
  expect(await open).toEqual({ error: "The engine stopped." })
  expect(await soon(client.call("add", 1))).toEqual({ error: "The engine stopped." })
})
