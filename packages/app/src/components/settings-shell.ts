/**
 * Saves the shell picked in settings. A save the server refuses is reported: the picker shows the saved
 * value, so without a message it just snaps back and nothing says why.
 */
export function saveShell(
  shell: string,
  update: (config: { shell: string }) => Promise<unknown>,
  report: (message: string) => void,
) {
  void update({ shell }).catch((error: unknown) => report(error instanceof Error ? error.message : String(error)))
}
