// Preload for CLI processes that tests spawn (`bun --preload <this file> <entry> ...`): installs only the network
// guard. Each spawn sets its own environment, so this sets no folders, clears no keys and imports nothing from
// src. Hosts the child reaches go to the parent's log, passed in NetworkGuard.logEnv.
import { NetworkGuard } from "./network-guard"

await NetworkGuard.install({ log: process.env[NetworkGuard.logEnv] })
