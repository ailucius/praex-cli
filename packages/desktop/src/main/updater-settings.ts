/**
 * How electron-updater is set up. Kept apart from updater.ts (which needs Electron) so it can be tested.
 *
 * 15 Dec: autoInstallOnAppQuit was false (inherited from the fork). A downloaded update then installed only when
 * the "restart to update" button was pressed, so an app that was simply closed and reopened stayed on its old
 * version for weeks. It is now true wherever the update can install in place: a normal quit installs it (on Linux
 * the AppImage file is replaced where it is, on Windows the installer runs silently). electron-updater registers
 * its quit handler when a download finishes and only if this is already true, so it must be set at start. A quit
 * with a non-zero exit code (a crash) does not install.
 */
export function updaterSettings(input: { canInstall: boolean }) {
  return {
    channel: "latest",
    allowPrerelease: false,
    // Never offer an older build: a rollback ships as a new, higher version. (Setting channel turns allowDowngrade
    // on inside electron-updater, so it is set back after it.)
    allowDowngrade: false,
    // The controller downloads (updater-controller.ts), so the library never downloads by itself.
    autoDownload: false,
    autoInstallOnAppQuit: input.canInstall,
  } as const
}
