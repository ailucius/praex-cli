import { For } from "solid-js"
import { useNavigate } from "@solidjs/router"
import { Button } from "@opencode-ai/ui/button"
import { useDirectoryPicker } from "@/components/directory-picker"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useServer } from "@/context/server"
import { PROJECT_STARTERS, projectStarterHref } from "./project-starters"

/** 10-22: Code picked with no folder open: say what Code is for, offer the folder picker, and quiet starters. */
export function CodeHomeView() {
  const language = useLanguage()
  const command = useCommand()
  const layout = useLayout()
  const server = useServer()
  const navigate = useNavigate()
  const pickDirectory = useDirectoryPicker()

  const startWithFolder = (text: string) => {
    if (!server.current) {
      command.trigger("project.open")
      return
    }
    pickDirectory({
      server: server.current,
      title: language.t("command.project.open"),
      onSelect: (result) => {
        const directory = Array.isArray(result) ? result[0] : result
        if (!directory) return
        layout.projects.open(directory)
        server.projects.touch(directory)
        navigate(projectStarterHref(directory, text))
      },
    })
  }

  return (
    <div
      class="size-full overflow-y-auto"
      data-component="code-home"
      style={{
        background: "linear-gradient(color-mix(in srgb, var(--accent-base) 4%, transparent), transparent 240px)",
      }}
    >
      <div class="min-h-full flex flex-col items-center justify-center px-6 pt-10 pb-[14vh]">
        <div class="w-full max-w-[560px] flex flex-col items-center gap-5 text-center">
          <h1
            class="m-0 text-[28px] leading-[1.2] font-normal tracking-[-0.01em] text-text-strong [text-wrap:balance]"
            style={{ "font-family": "'Marcellus', serif" }}
          >
            {language.t("home.code.title")}
          </h1>
          <p class="m-0 max-w-[480px] text-14-regular text-text-weak leading-relaxed [text-wrap:pretty]">
            {language.t("home.code.description")}
          </p>
          <Button variant="primary" size="large" class="px-4" onClick={() => command.trigger("project.open")}>
            {language.t("home.code.openFolder")}
          </Button>
          <div class="pt-3 flex flex-col items-center gap-2.5 w-full">
            <p class="m-0 text-12-regular text-text-weaker">{language.t("home.code.startersHint")}</p>
            <div
              class="flex flex-wrap items-center justify-center gap-2"
              role="group"
              aria-label={language.t("home.project.starters")}
              data-component="code-home-starters"
            >
              <For each={PROJECT_STARTERS}>
                {(starter) => (
                  <button
                    type="button"
                    data-action="home-code-starter"
                    data-starter={starter.id}
                    class="min-h-8 py-1 px-3.5 rounded-full border border-border-weak-base bg-transparent text-[13px] text-text-weak transition-colors duration-150 hover:bg-surface-raised-base-hover hover:text-text-strong outline-none focus-visible:shadow-[var(--focus-ring)] cursor-pointer"
                    onClick={() => startWithFolder(starter.text)}
                  >
                    {language.t(starter.key)}
                  </button>
                )}
              </For>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
