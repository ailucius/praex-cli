// Starts the real file watcher for a repository and says so once the program could carry on.
import { ConfigProvider, Effect, Layer } from "effect"
import path from "path"
import { Config } from "@opencode-ai/core/config"
import { EventV2 } from "@opencode-ai/core/event"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { Git } from "@opencode-ai/core/git"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { location } from "./location"

const directory = AbsolutePath.make(process.argv[2]!)
const vcs = { type: "git" as const, store: AbsolutePath.make(path.join(directory, ".git")) }
const layer = Watcher.layer.pipe(
  Layer.provide(Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([]) }))),
  Layer.provide(Git.defaultLayer),
  Layer.provide(Layer.succeed(Location.Service, Location.Service.of(location({ directory }, { vcs })))),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ OPENCODE_EXPERIMENTAL_FILEWATCHER: "true" }))),
  Layer.provideMerge(Layer.mergeAll(FSUtil.defaultLayer, EventV2.defaultLayer)),
)

await Effect.runPromise(
  Effect.gen(function* () {
    yield* Watcher.Service
    yield* Effect.sleep("300 millis")
    console.log("carried on")
  }).pipe(Effect.provide(layer), Effect.scoped),
)
process.exit(0)
