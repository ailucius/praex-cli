import path from "path"
import { pathToFileURL } from "url"
import { Effect, Schema } from "effect"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Skill } from "../skill"
import * as Tool from "./tool"
import DESCRIPTION from "./skill.txt"

export const Parameters = Schema.Struct({
  name: Schema.String.annotate({ description: "The name of the skill from available_skills" }),
})

export const SkillTool = Tool.define(
  "skill",
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const ripgrep = yield* Ripgrep.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const info = yield* skill
            .require(params.name)
            .pipe(Effect.catchTag("Skill.NotFoundError", (error) => Effect.die(new Error(error.message))))

          yield* ctx.ask({
            permission: "skill",
            patterns: [params.name],
            always: [params.name],
            metadata: {},
          })

          // The built-in skill has no folder: path.dirname of its marker is ".",
          // which would list the user's project as the skill's files. It gets
          // its content only, with no base directory and no file list.
          const dir = info.location === Skill.BUILT_IN_LOCATION ? undefined : path.dirname(info.location)
          const files =
            dir === undefined
              ? []
              : yield* ripgrep.find({
                  cwd: dir,
                  pattern: "!**/SKILL.md",
                  hidden: true,
                  follow: false,
                  signal: ctx.abort,
                  limit: 10,
                })
          const folder =
            dir === undefined
              ? []
              : [
                  `Base directory for this skill: ${pathToFileURL(dir).href}`,
                  "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
                  "Note: file list is sampled.",
                  "",
                  "<skill_files>",
                  files.map((file) => `<file>${path.resolve(dir, file.path)}</file>`).join("\n"),
                  "</skill_files>",
                ]

          return {
            title: `Loaded skill: ${info.name}`,
            output: [
              `<skill_content name="${info.name}">`,
              `# Skill: ${info.name}`,
              "",
              info.content.trim(),
              "",
              ...folder,
              "</skill_content>",
            ].join("\n"),
            metadata: {
              name: info.name,
              dir,
            },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
