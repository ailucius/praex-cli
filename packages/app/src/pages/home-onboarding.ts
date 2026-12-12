// 29 Nov (audit P1-CLI-NEW-03): the first-run choice in the desktop app.
//
// Desktop 0.1.34 to 0.1.36 wrote the "welcome dismissed" flag as soon as "Use my own model key instead" was
// clicked, before any key was saved. Closing the provider list then left the person in a chat with no model, and
// the welcome never came back. Now onboarding counts as complete only once a provider is connected (the server
// lists it after the key is saved and the instance reloads). Closing the list just returns to the welcome. A
// person who has been here before and has no working provider sees "Finish setup" instead of the first-run
// welcome, with a way into the app for this run only.

/** Written by 0.1.34 to 0.1.36 on the BYOK click. Now read only as "this person has been here before". */
export const LEGACY_WELCOME_KEY = "praex.welcome.dismissed"
/** Written once a provider is connected (Praex sign-in or the person's own key). */
export const ONBOARDING_KEY = "praex.onboarding.complete"

export type OnboardingView = "chat" | "welcome" | "finish-setup"

export type OnboardingInput = {
  /** The Praex provider is in the server's list (no welcome without it). */
  praexAvailable: boolean
  praexSignedIn: boolean
  /** Any provider other than Praex is connected. */
  otherConnected: boolean
  /** Onboarding finished before, or the old dismissed flag is set. */
  returning: boolean
  /** "Not now" was picked on the Finish setup screen during this run. Never persisted. */
  skipped: boolean
}

export function onboardingView(input: OnboardingInput): OnboardingView {
  if (!input.praexAvailable) return "chat"
  if (input.praexSignedIn || input.otherConnected) return "chat"
  if (input.skipped) return "chat"
  return input.returning ? "finish-setup" : "welcome"
}

/** True when a working provider exists, which is the only thing that completes onboarding. */
export function onboardingComplete(input: Pick<OnboardingInput, "praexSignedIn" | "otherConnected">) {
  return input.praexSignedIn || input.otherConnected
}

type Store = Pick<Storage, "getItem" | "setItem">

function storage(): Store | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage
  } catch {
    return undefined
  }
}

export function readReturning(store: Store | undefined = storage()) {
  try {
    return store?.getItem(ONBOARDING_KEY) === "1" || store?.getItem(LEGACY_WELCOME_KEY) === "1"
  } catch {
    return false
  }
}

export function writeOnboardingComplete(store: Store | undefined = storage()) {
  try {
    store?.setItem(ONBOARDING_KEY, "1")
  } catch {}
}

/** The provider list for the "use my own key" path: Praex is the other choice on the welcome, so it is left out. */
export function byokProviders<T extends { id: string }>(list: readonly T[]): T[] {
  return list.filter((item) => item.id !== "praex-cloud")
}

/** Praex carries the Recommended tag only in the general provider list, never in the own-key path. */
export function showRecommended(id: string, byok: boolean | undefined) {
  return id === "praex-cloud" && !byok
}

export type WelcomeTarget = { kind: "chat"; server: string } | { kind: "folder"; server: string; directory: string }

// A native picker can resolve after a server switch. The browser picker also sends
// null when its dialog closes after a successful selection.
export function pickedFolder(
  result: string | string[] | null,
  requested: string,
  active: string,
): WelcomeTarget | undefined {
  if (requested !== active || (Array.isArray(result) && result.length !== 1)) return
  const directory = Array.isArray(result) ? result[0] : result
  if (!directory?.trim()) return
  return { kind: "folder", directory, server: active }
}

export function selectedProject(target: WelcomeTarget | undefined, active: string, connected: boolean) {
  if (!connected || target?.kind !== "folder" || target.server !== active) return
  return target.directory
}
