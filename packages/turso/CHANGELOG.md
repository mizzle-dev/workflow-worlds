# @workflow-worlds/turso

## 0.3.0

### Minor Changes

- [#44](https://github.com/mizzle-dev/workflow-worlds/pull/44) [`32a2563`](https://github.com/mizzle-dev/workflow-worlds/commit/32a256353b4c58f41a5dafdbdfc33afa10c9c332) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Support Workflow 5 (`workflow@5`, `@workflow/world@5`): positional event IDs, spec version 8 via `mintedSpecVersion()`, the `streams` API, lazy step starts, and waits. Runs created by an earlier version cannot be replayed; drain them before upgrading.
  
  Upgrade steps:
  
  1. Drain in-flight runs on 0.2.x before you upgrade. The v5 runtime cannot replay runs that 0.2.x created, because their event IDs are ULIDs. Those runs can still be listed, read and cancelled after the upgrade.
  2. Turso: run `pnpm exec workflow-turso-setup` to apply migration `0003`. The Turso World does not migrate on startup. Without `0003`, every event write fails with `no such column: spec_version`.
  3. Redis: Redis Cluster and Dragonfly are not supported. The Redis World commits each event with a Lua script that uses keys it does not declare in `KEYS`. Dragonfly accepts the script only with `--default_lua_flags=allow-undeclared-keys`.

### Patch Changes

- [#48](https://github.com/mizzle-dev/workflow-worlds/pull/48) [`122323c`](https://github.com/mizzle-dev/workflow-worlds/commit/122323c91885db142e90f774781ad46cf92aecf9) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Runs written before positional event IDs (spec versions 2 to 5, created by 0.2.x) now accept only `run_cancelled`, as on MongoDB. Turso refused nothing and appended ULID-numbered events to them. Redis now decides from the run's stored spec version, so `events.create` no longer makes an extra round trip to check for the run's event counter.

- [#32](https://github.com/mizzle-dev/workflow-worlds/pull/32) [`483d576`](https://github.com/mizzle-dev/workflow-worlds/commit/483d5763b52eca176554566d84f0b5d233863b73) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Configure runtime local SQLite connections with `PRAGMA journal_mode = WAL` and `PRAGMA busy_timeout = 5000` to reduce transient `SQLITE_BUSY` lock failures under e2e workloads.

## 0.2.2

### Patch Changes

- [#29](https://github.com/mizzle-dev/workflow-worlds/pull/29) [`67def3c`](https://github.com/mizzle-dev/workflow-worlds/commit/67def3c1468d0df1b8c46336bfd4459f7f065f59) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Fix webhook e2e regressions where webhook endpoints could return 404 in Redis and Turso worlds.

  - Redis: avoid closing stream readers before final persisted chunks are drained.
  - Turso: avoid closing stream readers during initial replay before buffered chunks are delivered.
  - Turso: normalize hook metadata nulls to undefined to preserve expected hydration behavior.

## 0.2.1

### Patch Changes

- [#25](https://github.com/mizzle-dev/workflow-worlds/pull/25) [`e91a2b2`](https://github.com/mizzle-dev/workflow-worlds/commit/e91a2b2e3b234dcf0c8694886424d72f468a314d) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Accept client-provided runId for run_created events

  The upstream @workflow/core runtime now generates runId client-side and passes it to events.create() for run_created events. Updated all world implementations to accept the client-provided runId instead of rejecting non-null values. Falls back to server-generated runId when null is passed for backward compatibility.

## 0.2.0

### Minor Changes

- [#19](https://github.com/mizzle-dev/workflow-worlds/pull/19) [`6e68eba`](https://github.com/mizzle-dev/workflow-worlds/commit/6e68eba752b4bec485d5cc7e98a1974a2573a69f) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Migrate world implementations to the Workflow 4.1 event-sourced storage contract.

  - Route runtime writes through `storage.events.create(...)`.
  - Add guarded legacy-run compatibility behavior.
  - Add stream lookup support with `listStreamsByRunId`.
  - Add Turso migrations for `workflow_run_versions` and `stream_runs`.
  - Update test helpers for mixed legacy/current storage behavior.

## 0.1.0

### Minor Changes

- [`b49f049`](https://github.com/mizzle-dev/workflow-worlds/commit/b49f049987b88a630986983e662de52702022168) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Release all packages with minor bump
