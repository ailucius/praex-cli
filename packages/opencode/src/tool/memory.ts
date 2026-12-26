import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Memory } from "../session/memory"
import { forgetMemory, getMemory, listMemories, safeMemorySlug, upsertMemory } from "@/pulse/memory"
import { duplicateOf, similarTo, tidyMemories } from "@/pulse/memory-tidy"

export const Parameters = Schema.Struct({
  action: Schema.Union([Schema.Literal("remember"), Schema.Literal("recall"), Schema.Literal("forget")]).annotate({
    description:
      "remember = save a new durable fact about the user; recall = read saved memories (all, or one by slug); forget = drop a memory by slug",
  }),
  title: Schema.optional(Schema.String).annotate({
    description: "Short human-readable title for the memory (required for remember)",
  }),
  content: Schema.optional(Schema.String).annotate({
    description: "The fact to remember, one fact per call (required for remember)",
  }),
  slug: Schema.optional(Schema.String).annotate({
    description: "The memory's file slug — required for forget, optional for recall (omit to list all)",
  }),
  overwrite: Schema.optional(Schema.Boolean).annotate({
    description:
      "Must be true to update an existing memory with the same slug; omit or leave false when creating a new memory",
  }),
})

type Metadata = { action: string; slug?: string; title?: string; overwritten?: boolean }

const DESCRIPTION = [
  "Your persistent memory across sessions — this is how you remember the user between conversations.",
  'action="remember": save a durable fact explicitly stated by the user (a preference, an ongoing project or goal, a',
  "correction, or a useful reference). Only save facts the user actually told you or asked you to remember; never guess",
  "or overwrite an existing memory unless updating it with overwrite=true.",
  'action="recall": read your memories (omit slug to list the index, or pass a slug for one memory).',
  'action="forget": remove a memory by slug when it becomes wrong or the user asks you to forget it.',
  "Never store secrets, credentials, or one-off task details. One fact per remember call.",
].join("\n")

export const MemoryTool = Tool.define<typeof Parameters, Metadata, FSUtil.Service>(
  "memory",
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          if (params.action === "remember") {
            const title = params.title?.trim()
            const content = params.content?.trim()
            if (!title || !content) {
              return {
                title: "memory",
                output: 'remember needs both "title" and "content".',
                metadata: { action: "remember" },
              }
            }
            const slug = safeMemorySlug(params.slug ?? title)
            const existing = getMemory(slug)

            const same = duplicateOf(listMemories(), content)
            if (same && same.slug !== slug) {
              return {
                title: `Already saved: ${same.title}`,
                output: `Already saved as "${same.title}" (${same.slug}.md). Nothing to add.`,
                metadata: { action: "remember", slug: same.slug, title: same.title },
              }
            }

            if (existing && !params.overwrite) {
              return {
                title: `Memory exists: ${title}`,
                output: [
                  `Refused to overwrite existing memory "${slug}.md" without overwrite=true.`,
                  `Existing content:\n${existing.content}`,
                  `Choose a distinct title/slug for a new fact, or call remember with overwrite=true only if the user asked to replace this memory.`,
                ].join("\n\n"),
                metadata: { action: "remember", slug, title },
              }
            }

            yield* ctx.ask({
              permission: "memory",
              patterns: [existing ? `overwrite:${slug}` : `remember:${slug}`],
              always: existing ? [`overwrite:${slug}`] : ["remember:*"],
              metadata: {
                action: existing ? "overwrite" : "remember",
                slug,
                title,
                content,
                ...(existing ? { existing: existing.content } : {}),
              },
            })

            upsertMemory({ slug, title, content, ...(existing ? {} : { source: "learned" }) })
            // the fact is saved by now, so a folder that cannot be tidied is only worth a log line
            yield* Effect.try({ try: () => tidyMemories(), catch: (error) => error }).pipe(
              Effect.catch((error) => Effect.logWarning("memory folder not tidied", { error: String(error) })),
            )
            const similar = similarTo(listMemories(), { slug, title, content })

            return {
              title: existing ? `Updated memory: ${title}` : `Remembered: ${title}`,
              output: [
                `${existing ? "Updated" : "Saved"} memory "${title}" → ${slug}.md`,
                ...(similar.length
                  ? [
                      "",
                      "Saved earlier about something close:",
                      ...similar.map((item) => `- ${item.slug}: ${item.content.replace(/\s+/g, " ").slice(0, 300)}`),
                      'If the new one makes any of these wrong, call memory with action "forget" and its slug. Otherwise leave them.',
                    ]
                  : []),
              ].join("\n"),
              metadata: { action: "remember", slug, title, overwritten: !!existing },
            }
          }

          if (params.action === "recall") {
            if (params.slug) {
              const slug = safeMemorySlug(params.slug)
              const c = yield* fs.readFileStringSafe(Memory.fileFor(slug))
              return {
                title: `recall ${slug}`,
                output: c ?? `No memory found: ${slug}`,
                metadata: { action: "recall", slug },
              }
            }
            const index = (yield* fs.readFileStringSafe(Memory.indexPath)) ?? ""
            return {
              title: "memory",
              output: index.trim() || "No memories saved yet.",
              metadata: { action: "recall" },
            }
          }

          // forget: the index line goes and the file stays as "(forgotten)"
          const rawSlug = (params.slug ?? "").trim()
          if (!rawSlug) {
            return { title: "memory", output: 'forget needs a "slug".', metadata: { action: "forget" } }
          }
          const slug = safeMemorySlug(rawSlug)
          if (!getMemory(slug)) {
            return { title: `forget ${slug}`, output: `No memory found: ${slug}`, metadata: { action: "forget", slug } }
          }
          yield* ctx.ask({
            permission: "memory",
            patterns: [`forget:${slug}`],
            always: ["forget:*"],
            metadata: { action: "forget", slug },
          })
          forgetMemory(slug)
          return { title: `Forgot ${slug}`, output: `Forgot memory: ${slug}`, metadata: { action: "forget", slug } }
        }).pipe(Effect.orDie),
    } satisfies Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)
