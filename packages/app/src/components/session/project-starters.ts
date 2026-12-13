import { base64Encode } from "@opencode-ai/core/util/encode"

export type ProjectStarterKey =
  | "home.project.starter.explain"
  | "home.project.starter.review"
  | "home.project.starter.tests"
  | "home.project.starter.feature"

export type ProjectStarter = {
  readonly id: string
  readonly key: ProjectStarterKey
  readonly text: string
}

// Starters prefill the composer (never auto-send), matching ChatHomeView's calm zero-friction start.
export const PROJECT_STARTERS: readonly ProjectStarter[] = [
  {
    id: "explain",
    key: "home.project.starter.explain",
    text: "Explain how this codebase is structured and where the main entry points live.",
  },
  {
    id: "review",
    key: "home.project.starter.review",
    text: "Review the recent git changes and highlight any bugs, regressions, or edge cases.",
  },
  {
    id: "tests",
    key: "home.project.starter.tests",
    text: "Run the test suite and help me fix any failing tests.",
  },
  {
    id: "feature",
    key: "home.project.starter.feature",
    text: "Help me build ",
  },
] as const

export function projectStarterHref(directory: string, text: string): string {
  return `/${base64Encode(directory)}/session?prompt=${encodeURIComponent(text)}`
}
