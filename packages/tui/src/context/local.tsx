import { createStore } from "solid-js/store"
import { createSimpleContext } from "./helper"
import { batch, createEffect, createMemo } from "solid-js"
import { useSync } from "./sync"
import { useEvent } from "./event"
import path from "path"
import { useTuiPaths } from "./runtime"
import { useArgs } from "./args"
import { useSDK } from "./sdk"
import { RGBA } from "@opentui/core"
import { readJson, writeJsonAtomic } from "../util/persistence"
import { useTheme } from "./theme"
import { useToast } from "../ui/toast"
import { useRoute } from "./route"
import { useKV } from "./kv"
import { PERMISSION_MODE_RULES, permissionModeOf, type PermissionMode } from "@opencode-ai/core/permission/mode"
import { modeOf, nextMode, PLAN_AGENT } from "../util/mode-cycle"
import { pruneSeen } from "../util/session-board"

export type LocalTheme = {
  secondary: RGBA
  accent: RGBA
  success: RGBA
  warning: RGBA
  primary: RGBA
  error: RGBA
  info: RGBA
}

export function parseModel(model: string) {
  const [providerID, ...rest] = model.split("/")
  return {
    providerID: providerID,
    modelID: rest.join("/"),
  }
}

export function recentModels(
  model: { providerID: string; modelID: string },
  recent: { providerID: string; modelID: string }[],
) {
  const seen = new Set<string>()
  return [model, ...recent]
    .filter((item) => {
      const key = `${item.providerID}/${item.modelID}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, 10)
    .map((item) => ({ providerID: item.providerID, modelID: item.modelID }))
}

export const { use: useLocal, provider: LocalProvider } = createSimpleContext({
  name: "Local",
  init: () => {
    const sync = useSync()
    const sdk = useSDK()
    const toast = useToast()
    const theme = useTheme().theme
    const route = useRoute()
    const paths = useTuiPaths()

    function isModelValid(model: { providerID: string; modelID: string }) {
      const provider = sync.data.provider.find((item) => item.id === model.providerID)
      return !!provider?.models[model.modelID]
    }

    function getFirstValidModel(...modelFns: (() => { providerID: string; modelID: string } | undefined)[]) {
      for (const modelFn of modelFns) {
        const model = modelFn()
        if (!model) continue
        if (isModelValid(model)) return model
      }
    }

    function createAgent() {
      const agents = createMemo(() => sync.data.agent.filter((agent) => agent.mode !== "subagent" && !agent.hidden))
      const visibleAgents = createMemo(() => sync.data.agent.filter((agent) => !agent.hidden))
      const [agentStore, setAgentStore] = createStore({
        current: undefined as string | undefined,
        // the agent that was active before Plan, so leaving plan mode (shift+tab) goes back to it
        beforePlan: undefined as string | undefined,
      })
      // Every change of agent goes through here, so "before plan" is known however plan was entered.
      function go(name: string) {
        const from = (agents().find((x) => x.name === agentStore.current) ?? agents().at(0))?.name
        if (name === PLAN_AGENT && from && from !== PLAN_AGENT) setAgentStore("beforePlan", from)
        setAgentStore("current", name)
      }
      const colors = createMemo(() => [
        theme.secondary,
        theme.accent,
        theme.success,
        theme.warning,
        theme.primary,
        theme.error,
        theme.info,
      ])
      return {
        list() {
          return agents()
        },
        current() {
          return agents().find((x) => x.name === agentStore.current) ?? agents().at(0)
        },
        beforePlan() {
          return agentStore.beforePlan
        },
        set(name: string) {
          if (!agents().some((x) => x.name === name))
            return toast.show({
              variant: "warning",
              message: `Agent not found: ${name}`,
              duration: 3000,
            })
          go(name)
        },
        move(direction: 1 | -1) {
          batch(() => {
            const current = this.current()
            if (!current) return
            let next = agents().findIndex((x) => x.name === current.name) + direction
            if (next < 0) next = agents().length - 1
            if (next >= agents().length) next = 0
            const value = agents()[next]
            go(value.name)
          })
        },
        color(name: string) {
          const index = visibleAgents().findIndex((x) => x.name === name)
          if (index === -1) return colors()[0]
          const agent = visibleAgents()[index]

          if (agent?.color) {
            const color = agent.color
            if (color.startsWith("#")) return RGBA.fromHex(color)
            // already validated by config, just satisfying TS here
            return theme[color as keyof typeof theme] as RGBA
          }
          return colors()[index % colors().length]
        },
      }
    }

    const agent = createAgent()

    function createModel() {
      const [modelStore, setModelStore] = createStore<{
        ready: boolean
        model: Record<
          string,
          {
            providerID: string
            modelID: string
          }
        >
        recent: {
          providerID: string
          modelID: string
        }[]
        favorite: {
          providerID: string
          modelID: string
        }[]
        variant: Record<string, string | undefined>
      }>({
        ready: false,
        model: {},
        recent: [],
        favorite: [],
        variant: {},
      })

      const filePath = path.join(paths.state, "model.json")
      const state = {
        pending: false,
      }

      function save() {
        if (!modelStore.ready) {
          state.pending = true
          return
        }
        state.pending = false
        void writeJsonAtomic(filePath, {
          recent: modelStore.recent,
          favorite: modelStore.favorite,
          variant: modelStore.variant,
        })
      }

      readJson<unknown>(filePath)
        .then((x) => {
          if (!x || typeof x !== "object") return
          const value = x as Record<string, unknown>
          if (Array.isArray(value.recent)) setModelStore("recent", value.recent)
          if (Array.isArray(value.favorite)) setModelStore("favorite", value.favorite)
          if (typeof value.variant === "object" && value.variant !== null)
            setModelStore("variant", value.variant as Record<string, string | undefined>)
        })
        .catch(() => {})
        .finally(() => {
          setModelStore("ready", true)
          if (state.pending) save()
        })

      const args = useArgs()
      const fallbackModel = createMemo(() => {
        if (args.model) {
          const { providerID, modelID } = parseModel(args.model)
          if (isModelValid({ providerID, modelID })) {
            return {
              providerID,
              modelID,
            }
          }
        }

        if (sync.data.config.model) {
          const { providerID, modelID } = parseModel(sync.data.config.model)
          if (isModelValid({ providerID, modelID })) {
            return {
              providerID,
              modelID,
            }
          }
        }

        for (const item of modelStore.recent) {
          if (isModelValid(item)) {
            return item
          }
        }

        // Signed out of Praex, a provider the user set up comes first (10-20 audit F7).
        const provider =
          sync.data.provider.find((p) => p.id !== "praex-cloud" || p.options?.["signedIn"] === true) ??
          sync.data.provider[0]
        if (!provider) return undefined
        const defaultModel = sync.data.provider_default[provider.id]
        const firstModel = Object.values(provider.models)[0]
        const model = defaultModel ?? firstModel?.id
        if (!model) return undefined
        return {
          providerID: provider.id,
          modelID: model,
        }
      })

      const currentModel = createMemo(() => {
        const a = agent.current()
        return (
          getFirstValidModel(
            () => a && modelStore.model[a.name],
            () => a && a.model,
            fallbackModel,
          ) ?? undefined
        )
      })

      return {
        current: currentModel,
        get ready() {
          return modelStore.ready
        },
        recent() {
          return modelStore.recent
        },
        favorite() {
          return modelStore.favorite
        },
        parsed: createMemo(() => {
          const value = currentModel()
          if (!value) {
            return {
              provider: "Connect a provider",
              model: "No provider selected",
              reasoning: false,
            }
          }
          const provider = sync.data.provider.find((item) => item.id === value.providerID)
          const info = provider?.models[value.modelID]
          return {
            provider: provider?.name ?? value.providerID,
            model: info?.name ?? value.modelID,
            reasoning: info?.capabilities?.reasoning ?? false,
          }
        }),
        cycle(direction: 1 | -1) {
          const current = currentModel()
          if (!current) return
          // Only cycle through recents a connected provider still serves; stale ids (a
          // retired tier, a provider that was removed) are skipped, and the store is left
          // alone so nothing is lost if the provider comes back.
          const recent = modelStore.recent.filter((x) =>
            Boolean(sync.data.provider.find((p) => p.id === x.providerID)?.models[x.modelID]),
          )
          const index = recent.findIndex((x) => x.providerID === current.providerID && x.modelID === current.modelID)
          if (index === -1) return
          let next = index + direction
          if (next < 0) next = recent.length - 1
          if (next >= recent.length) next = 0
          const val = recent[next]
          if (!val) return
          const a = agent.current()
          if (!a) return
          setModelStore("model", a.name, { ...val })
        },
        cycleFavorite(direction: 1 | -1) {
          const favorites = modelStore.favorite.filter((item) => isModelValid(item))
          if (!favorites.length) {
            toast.show({
              variant: "info",
              message: "Add a favorite model to use this shortcut",
              duration: 3000,
            })
            return
          }
          const current = currentModel()
          let index = -1
          if (current) {
            index = favorites.findIndex((x) => x.providerID === current.providerID && x.modelID === current.modelID)
          }
          if (index === -1) {
            index = direction === 1 ? 0 : favorites.length - 1
          } else {
            index += direction
            if (index < 0) index = favorites.length - 1
            if (index >= favorites.length) index = 0
          }
          const next = favorites[index]
          if (!next) return
          const a = agent.current()
          if (!a) return
          setModelStore("model", a.name, { ...next })
          setModelStore("recent", recentModels(next, modelStore.recent))
          save()
        },
        set(model: { providerID: string; modelID: string }, options?: { recent?: boolean }) {
          batch(() => {
            if (!isModelValid(model)) {
              toast.show({
                message: `Model ${model.providerID}/${model.modelID} is not valid`,
                variant: "warning",
                duration: 3000,
              })
              return
            }
            const a = agent.current()
            if (!a) return
            setModelStore("model", a.name, model)
            if (options?.recent) {
              setModelStore("recent", recentModels(model, modelStore.recent))
              save()
            }
          })
        },
        toggleFavorite(model: { providerID: string; modelID: string }) {
          batch(() => {
            if (!isModelValid(model)) {
              toast.show({
                message: `Model ${model.providerID}/${model.modelID} is not valid`,
                variant: "warning",
                duration: 3000,
              })
              return
            }
            const exists = modelStore.favorite.some(
              (x) => x.providerID === model.providerID && x.modelID === model.modelID,
            )
            const next = exists
              ? modelStore.favorite.filter((x) => x.providerID !== model.providerID || x.modelID !== model.modelID)
              : [model, ...modelStore.favorite]
            setModelStore(
              "favorite",
              next.map((x) => ({ providerID: x.providerID, modelID: x.modelID })),
            )
            save()
          })
        },
        variant: {
          selected() {
            const m = currentModel()
            if (!m) return undefined
            const key = `${m.providerID}/${m.modelID}`
            return modelStore.variant[key]
          },
          current() {
            const v = this.selected()
            if (!v) return undefined
            if (!this.list().includes(v)) return undefined
            return v
          },
          list() {
            const m = currentModel()
            if (!m) return []
            const provider = sync.data.provider.find((item) => item.id === m.providerID)
            const info = provider?.models[m.modelID]
            if (!info?.variants) return []
            return Object.keys(info.variants)
          },
          set(value: string | undefined) {
            const m = currentModel()
            if (!m) return
            const key = `${m.providerID}/${m.modelID}`
            setModelStore("variant", key, value ?? "default")
            save()
          },
          cycle() {
            const variants = this.list()
            if (variants.length === 0) return
            const current = this.current()
            if (!current) {
              this.set(variants[0])
              return
            }
            const index = variants.indexOf(current)
            if (index === -1 || index === variants.length - 1) {
              this.set(undefined)
              return
            }
            this.set(variants[index + 1])
          },
        },
      }
    }

    const model = createModel()

    function createSession() {
      // seen (5 Dec, session board): session ID -> its updated time when it was last on screen, so the board
      // can tell which sessions finished while you were elsewhere.
      const [sessionStore, setSessionStore] = createStore<{
        ready: boolean
        pinned: string[]
        seen: Record<string, number>
      }>({
        ready: false,
        pinned: [],
        seen: {},
      })

      const filePath = path.join(paths.state, "session.json")
      const state = {
        pending: false,
      }

      function save() {
        if (!sessionStore.ready) {
          state.pending = true
          return
        }
        state.pending = false
        void writeJsonAtomic(filePath, {
          pinned: sessionStore.pinned,
          seen: pruneSeen(sessionStore.seen),
        })
      }

      // A session on screen updates many times a second while it streams; write its seen time at most every 2 s.
      let seenTimer: ReturnType<typeof setTimeout> | undefined
      function saveSoon() {
        if (seenTimer) return
        seenTimer = setTimeout(() => {
          seenTimer = undefined
          save()
        }, 2000)
      }

      readJson<unknown>(filePath)
        .then((x) => {
          if (!x || typeof x !== "object") return
          const pinned = (x as Record<string, unknown>).pinned
          if (Array.isArray(pinned))
            setSessionStore(
              "pinned",
              pinned.filter((item): item is string => typeof item === "string"),
            )
          const seen = (x as Record<string, unknown>).seen
          if (seen && typeof seen === "object" && !Array.isArray(seen)) {
            const valid = Object.entries(seen).filter(
              (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]),
            )
            // Entries marked while the file was loading are newer than the file's, so they win.
            setSessionStore("seen", (current) => ({ ...Object.fromEntries(valid), ...current }))
          }
        })
        .catch(() => {})
        .finally(() => {
          setSessionStore("ready", true)
          if (state.pending) save()
        })

      const event = useEvent()

      const slots = createMemo(() => {
        const existing = new Set(sync.data.session.filter((x) => x.parentID === undefined).map((x) => x.id))
        return sessionStore.pinned.filter((id) => existing.has(id)).slice(0, 9)
      })

      function prune(sessionID: string) {
        batch(() => {
          if (sessionStore.pinned.includes(sessionID)) {
            setSessionStore(
              "pinned",
              sessionStore.pinned.filter((x) => x !== sessionID),
            )
          }
          if (sessionID in sessionStore.seen) {
            const { [sessionID]: _, ...rest } = sessionStore.seen
            setSessionStore("seen", rest)
          }
          save()
        })
      }

      // The top-level session on screen counts as seen up to its latest update.
      createEffect(() => {
        if (route.data.type !== "session") return
        const id = route.data.sessionID
        const info = sync.data.session.find((x) => x.id === id)
        if (!info || info.parentID !== undefined) return
        const updated = info.time.updated
        if (sessionStore.seen[id] === updated) return
        setSessionStore("seen", id, updated)
        saveSoon()
      })

      event.on("session.deleted", (evt) => {
        prune(evt.properties.info.id)
      })

      return {
        get ready() {
          return sessionStore.ready
        },
        pinned() {
          return sessionStore.pinned
        },
        seen() {
          return sessionStore.seen
        },
        slots,
        isPinned(sessionID: string) {
          return sessionStore.pinned.includes(sessionID)
        },
        togglePin(sessionID: string) {
          batch(() => {
            const exists = sessionStore.pinned.includes(sessionID)
            const next = exists
              ? sessionStore.pinned.filter((x) => x !== sessionID)
              : [...sessionStore.pinned, sessionID]
            setSessionStore("pinned", next)
            save()
          })
        },
        quickSwitch(slot: number) {
          const target = slots()[slot - 1]
          if (!target) return
          if (route.data.type === "session" && route.data.sessionID === target) return
          route.navigate({ type: "session", sessionID: target })
        },
      }
    }

    const session = createSession()

    function createPermissionMode() {
      // Claude Code-style runtime permission modes: the TUI enforces "manual" by pushing session-level ask rules
      // for sensitive tools, and "auto" by pushing a blanket allow plus the destructive-action guard.
      // 22 Nov (audit 13): the rules of each mode, and the notes on them, live in @opencode-ai/core/permission/mode
      // now, so the Remote Control tunnel applies the same rules to a session the phone uses.
      const RULES = PERMISSION_MODE_RULES
      // 10-28 (founder: "I have automode on and it still asks"): the mode used to reset to manual on every launch.
      // It is kept in the TUI's kv state now, so auto stays on until it is switched off.
      const kv = useKV()
      const [stored, setStored] = kv.signal<string>("permission_mode", "manual")
      const current = () => permissionModeOf(stored())
      const [store, setStore] = createStore({
        synced: {} as Record<string, string | undefined>,
      })
      return {
        current,
        set(mode: PermissionMode) {
          if (mode !== current()) setStored(() => mode)
        },
        // 10-22: resolves once the session carries the current mode's rules (true), or false when the update
        // failed. The prompt awaits it before a session's first message: the route change that runs sync()
        // happens after the send, so a new session's first edits used to run with the agent's blanket allow.
        async ensure(sessionID: string) {
          const mode = current()
          if (store.synced[sessionID] === mode) return true
          const result: unknown = await sdk.client.session
            .update({ sessionID, permission: RULES[mode] })
            .catch(() => ({ error: true }))
          const ok = !(result && typeof result === "object" && "error" in result && (result as { error?: unknown }).error)
          setStore("synced", sessionID, ok ? mode : undefined)
          return ok
        },
        sync(sessionID: string) {
          const mode = current()
          if (store.synced[sessionID] === mode) return
          setStore("synced", sessionID, mode)
          sdk.client.session
            .update({ sessionID, permission: RULES[mode] })
            .then((result: unknown) => {
              if (result && typeof result === "object" && "error" in result && result.error)
                setStore("synced", sessionID, undefined)
            })
            .catch(() => setStore("synced", sessionID, undefined))
        },
      }
    }

    const permission = createPermissionMode()

    createEffect(() => {
      if (route.data.type === "session") permission.sync(route.data.sessionID)
    })

    // 4 Dec: shift+tab goes manual, auto, plan (util/mode-cycle.ts). The approval mode above and the active
    // agent stay two separate things; this only reads them and moves both in one step.
    const mode = {
      current: createMemo(() => modeOf({ agent: agent.current()?.name, approval: permission.current() })),
      cycle() {
        const step = nextMode({
          agent: agent.current()?.name,
          approval: permission.current(),
          agents: agent.list().map((item) => item.name),
          before: agent.beforePlan(),
        })
        batch(() => {
          permission.set(step.approval)
          if (step.agent) agent.set(step.agent)
        })
      },
    }

    const mcp = {
      isEnabled(name: string) {
        const status = sync.data.mcp[name]
        return status?.status === "connected"
      },
      async toggle(name: string) {
        const status = sync.data.mcp[name]
        if (status?.status === "connected") {
          // Disable: disconnect the MCP
          await sdk.client.mcp.disconnect({ name })
        } else {
          // Enable/Retry: connect the MCP (handles disabled, failed, and other states)
          await sdk.client.mcp.connect({ name })
        }
      },
    }

    createEffect(() => {
      const value = agent.current()
      if (!value?.model) return
      if (isModelValid(value.model)) return
      toast.show({
        variant: "warning",
        message: `Agent ${value.name}'s configured model ${value.model.providerID}/${value.model.modelID} is not valid`,
        duration: 3000,
      })
    })

    const result = {
      model,
      agent,
      mcp,
      session,
      permission,
      mode,
    }
    return result
  },
})

// 22 Nov (audit 13): permissionModeOf moved to @opencode-ai/core/permission/mode with the mode rules; still exported
// from here for the code and tests that import it from this file.
export { permissionModeOf }
