// Electron 43 opens a dialog in Downloads when it gets no defaultPath, where the OS used to reopen
// the folder used last. The folder picker starts where the user picked last in this app session,
// or in their home folder. No electron import, so it is unit-testable.
export function createFolderPickerStart(home: () => string) {
  const state: { last?: string } = {}

  return {
    path: (requested?: string) => requested || state.last || home(),
    picked(paths: string[]) {
      if (paths[0]) state.last = paths[0]
    },
  }
}

/** Prevents concurrent native OS file/folder dialogs on the same window from stacking or racing. */
export function createDialogGate() {
  const active = new Set<number>()

  return {
    isOpen: (senderId: number) => active.has(senderId),
    async run<T>(senderId: number, task: () => Promise<T>): Promise<T | null> {
      if (active.has(senderId)) return null
      active.add(senderId)
      try {
        return await task()
      } finally {
        active.delete(senderId)
      }
    },
  }
}
