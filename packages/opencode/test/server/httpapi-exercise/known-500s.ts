/**
 * Protected routes whose valid-credential auth probe answers 500 today, keyed by the scenario name (its SDK operation
 * id, with a suffix where two scenarios share a route), each with the reason. The auth mode fails on a 500 from any
 * route not listed here, and on a listed route that no longer answers 500, so an entry is removed when its route is
 * fixed.
 */
export const knownValidCredential500s: ReadonlyMap<string, string> = new Map<string, string>([])
