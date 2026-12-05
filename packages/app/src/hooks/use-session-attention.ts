import { type Accessor, createMemo, createSignal, onCleanup } from "solid-js"
import { useServerSync } from "@/context/server-sync"
import { useNotification } from "@/context/notification"
import type { AttentionDirectory, Unreviewed, Unseen } from "@/utils/session-attention"

/**
 * The live stores of some folders, shaped for utils/session-attention. `bootstrap` loads a folder the
 * app has not opened yet (the same as the rail's project rows do); without it the folder shows what
 * is already loaded.
 */
export function useAttentionDirectories(directories: Accessor<{ directory: string; bootstrap: boolean }[]>) {
  const serverSync = useServerSync()
  return createMemo<AttentionDirectory[]>(() =>
    directories().map(({ directory, bootstrap }) => {
      const [store] = serverSync().child(directory, { bootstrap })
      return {
        directory,
        session: store.session ?? [],
        permission: store.permission ?? {},
        question: store.question ?? {},
        status: store.session_status ?? {},
      }
    }),
  )
}

/** Unseen finished turns and errors per session, from the notification index. */
export function useUnseen(): Unseen {
  const notification = useNotification()
  return (sessionID) => ({
    count: notification.session.unseenCount(sessionID),
    error: notification.session.unseenHasError(sessionID),
  })
}

/** Whether a session has changes nobody kept or undid, from the device-local review record. */
export function useUnreviewed(): Unreviewed {
  const notification = useNotification()
  return (session) => notification.review.pending(session)
}

/** The time, refreshed every minute, so "recent" and relative times move on their own. */
export function useMinuteClock() {
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 60_000)
  onCleanup(() => clearInterval(timer))
  return now
}
