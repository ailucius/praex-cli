# mvcc

Snapshot-Isolation MVCC in-memory key-value store.

Exact semantics:
1. Snapshot Isolation: a transaction started at `start_ts` reads only versions with `commit_ts <= start_ts` (plus its own uncommitted writes/deletes). Concurrent commits after `start_ts` are invisible to it.
2. Read-your-own-writes: `get(k)` and `scan(prefix)` reflect uncommitted `put(k, v)` and `delete(k)` made inside the same transaction. Deleting a key makes `get(k)` return `None` and omits `k` from `scan()`.
3. First-committer-wins: on `commit()`, if ANY key in the transaction's write set (puts OR deletes) has a committed version (value OR tombstone) with `commit_ts > tx.start_ts`, `commit()` must raise `ConflictError`, mark the transaction aborted, and apply ZERO of its writes (atomic all-or-nothing!).
4. Garbage collection: `store.gc()` prunes obsolete older versions while NEVER pruning the latest version with `commit_ts <= ts` for any currently active transaction's `start_ts`, and never pruning the latest committed version overall (unless it is a tombstone older than all active snapshots).
