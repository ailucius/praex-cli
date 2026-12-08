/**
 * Protected routes whose valid-credential auth probe answers 500 today, keyed by the scenario's SDK operation id,
 * each with the reason. The auth mode fails on a 500 from any route not listed here, and on a listed route that
 * no longer answers 500, so an entry is removed when its route is fixed.
 */
const malformedSessionID = "malformed session id in the path: workspace routing throws decoding it"
const unknownAttempt = "unknown integration attempt on /api: the handler has no not-found answer"
const missingFile = "missing file on /api/fs/read: the handler has no not-found answer"

export const knownValidCredential500s: ReadonlyMap<string, string> = new Map<string, string>([
  ["experimental.session.background", malformedSessionID],
  ["session.get", malformedSessionID],
  ["session.get.missing", malformedSessionID],
  ["session.update", malformedSessionID],
  ["session.update.invalid", malformedSessionID],
  ["session.delete", malformedSessionID],
  ["session.children", malformedSessionID],
  ["session.todo", malformedSessionID],
  ["session.diff", malformedSessionID],
  ["session.messages", malformedSessionID],
  ["session.message", malformedSessionID],
  ["part.update", malformedSessionID],
  ["part.delete", malformedSessionID],
  ["session.deleteMessage", malformedSessionID],
  ["session.fork", malformedSessionID],
  ["session.abort", malformedSessionID],
  ["session.abort.missing", malformedSessionID],
  ["session.init", malformedSessionID],
  ["session.prompt", malformedSessionID],
  ["session.prompt_async", malformedSessionID],
  ["session.command", malformedSessionID],
  ["session.shell", malformedSessionID],
  ["session.summarize", malformedSessionID],
  ["session.revert", malformedSessionID],
  ["session.unrevert", malformedSessionID],
  ["permission.respond", malformedSessionID],
  ["session.share", malformedSessionID],
  ["session.unshare", malformedSessionID],
  ["v2.integration.attempt.status", unknownAttempt],
  ["v2.integration.attempt.complete", unknownAttempt],
  ["v2.fs.read", missingFile],
])
