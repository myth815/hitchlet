# Hitchlet SQLite adapter

`openStorage(DATA_DIR)` starts one compiled JavaScript worker and opens
`DATA_DIR/hitchlet.sqlite`. The worker serializes all SQL, enables foreign
keys, WAL, FULL synchronous writes and a 5-second busy timeout, and holds
SQLite's EXCLUSIVE locking mode for its lifetime. A second controller opening
the same local database fails during startup. Closing the returned handle waits
for the worker to close SQLite and release that lock.

`packages/sqlite/src/migrations/001-initial.sql` is the single current schema.
The build copies this one file into `dist`. The worker initializes it in one
immediate transaction only when the database has no schema objects; a failure
rolls the whole initialization back. Reopening a current ledger leaves it
untouched. A non-empty database with any other structure is rejected without
overwriting it, and older schema versions are not upgraded. The
`schema_migrations` table contains one row for the initial schema version and
`PRAGMA user_version` mirrors it. Unknown structures fail closed.

The API offers parameterized `run`, `get`, `all`, and `batchTransaction` calls.
Each batch entry declares `run`, `get`, or `all`; entries are data, not callbacks.
Only `run` entries accept `expectChanges`, which adds a compare-and-swap condition whose failure
rolls back the whole batch. SQLite and CAS errors are typed and returned without SQL text or bound values. Integer reads use BigInt,
so SQLite event cursors remain exact beyond JavaScript's safe integer range.
Only short local transactions belong here. Provider/network work and HTTP must
remain outside the worker; this API is an internal package interface, not an
HTTP surface.

SQLite 3.53.4 is the version embedded by the pinned `better-sqlite3` package in
the tested macOS arm64 environment. D23 adds serialized online `backup` and `check` worker commands. Snapshot checks
include integrity/FK and conversion to self-contained DELETE journal mode.
The initial schema creates one local maintenance row and database-side admission gates.
Initialization or restore failures preserve maintenance markers. See the [operational runbook](../../docs/runbook.md#d23-operational-maintenance-and-isolated-restore)
for offline restore, independent secrets, credential revocation and retention.

D21 adds no migration: versioned HumanUsePolicy lives in existing Machine
management JSON and uses the existing root pool reserve columns. Migrations
`src/tickets/machine-admission.ts` owns one deterministic
read of the Machine dependency/budget/Host input and its exact comparison fence.
`../capacity/src/admission.ts` owns the pure admission rule used by scheduling, internal
validation and management previews. Claim insertion and policy updates compare
the whole input inside the same short write batch, so a heartbeat, policy,
Hold or sibling allocation change between reading and writing causes rollback.
Historical released allocations are excluded unless still backing a child pool.

The current schema keeps unresolved native power evidence on its original
target, per-boot login evidence, machine energy settings and metered watt
samples. The operations ledger serializes `environment.power` per machine or
allocation. Only the allocation cleanup path releases claims. See
[Environment power](../../docs/ENVIRONMENT-POWER.md).

D23 keeps SQL/history/CAS and local operational filesystem work in
`maintenance-store.ts`, `history-retention.ts` and `recovery-store.ts`; application
services decide gates and orchestrate external evidence. Recovery never copies a
live database file or overwrites the current data directory. The volatile write
failure latch blocks new work even if a full filesystem cannot persist its own
maintenance row. Healthy disk sampling clears it only after a successful write.
Retention uses fixed candidate-reference guards in the same deletion transaction;
no full-ledger JSON snapshot or second ownership ledger is created.
