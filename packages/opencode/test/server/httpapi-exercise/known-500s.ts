/**
 * Protected routes whose valid-credential auth probe answers 500 today, keyed by the scenario name (its SDK operation
 * id, with a suffix where two scenarios share a route), each with the reason. The auth mode fails on a 500 from any
 * route not listed here, and on a listed route that no longer answers 500, so an entry is removed when its route is
 * fixed.
 */
const unknownAttempt = "unknown integration attempt on /api: the handler has no not-found answer"
const missingFile = "missing file on /api/fs/read: the handler has no not-found answer"

export const knownValidCredential500s: ReadonlyMap<string, string> = new Map<string, string>([
  ["v2.integration.attempt.status", unknownAttempt],
  ["v2.integration.attempt.complete", unknownAttempt],
  ["v2.fs.read", missingFile],
])
