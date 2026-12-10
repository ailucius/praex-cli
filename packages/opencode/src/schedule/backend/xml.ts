// 10 Dec: one XML text escaper shared by the launchd plist and the Task Scheduler XML.
export const xml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;")
