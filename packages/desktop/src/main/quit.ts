export async function stopWithDeadline(stop: () => Promise<void>, deadlineMs = 3000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let task: Promise<void>
  try {
    task = Promise.resolve(stop()).catch(() => undefined)
  } catch {
    task = Promise.resolve()
  }
  try {
    await Promise.race([
      task,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, deadlineMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Coordinates Electron's `before-quit` event so child sidecars/PTYs are awaited up to `deadlineMs`
 * without letting duplicate quit events bypass cleanup or re-entering indefinitely.
 */
export function createBeforeQuitHandler(stop: () => Promise<void>, quit: () => void, deadlineMs = 3000) {
  let phase: "idle" | "stopping" | "stopped" = "idle"

  return (event: { preventDefault: () => void }) => {
    if (phase === "stopped") return
    event.preventDefault()
    if (phase === "stopping") return
    phase = "stopping"
    void stopWithDeadline(stop, deadlineMs).finally(() => {
      phase = "stopped"
      quit()
    })
  }
}
