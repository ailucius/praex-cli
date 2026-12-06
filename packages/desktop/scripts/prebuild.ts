#!/usr/bin/env bun
import { $ } from "bun"

import { resolveChannel } from "./utils"

const channel = resolveChannel()
await $`bun ./scripts/copy-icons.ts ${channel}`
await $`bun ./scripts/copy-metainfo.ts ${channel}`

await $`cd ../opencode && bun script/build-node.ts`
// Stage 2 item 14 part C (6 Dec): the web build of the app, shipped as an extra resource for Remote Control. Same
// command the CLI build embeds (packages/opencode/script/build.ts); --bun because plain node vite runs out of memory.
await $`bun --bun run build`.cwd("../app").env({ ...process.env, OPENCODE_CHANNEL: channel })
