# @workflow-worlds/testing

## 0.3.0

### Minor Changes

- [#44](https://github.com/mizzle-dev/workflow-worlds/pull/44) [`32a2563`](https://github.com/mizzle-dev/workflow-worlds/commit/32a256353b4c58f41a5dafdbdfc33afa10c9c332) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Support Workflow 5 (`workflow@5`, `@workflow/world@5`): positional event IDs, spec version 8 via `mintedSpecVersion()`, the `streams` API, lazy step starts, and waits. Runs created by an earlier version cannot be replayed; drain them before upgrading.
  
  Upgrade steps:
  
  1. Drain in-flight runs on 0.2.x before you upgrade. The v5 runtime cannot replay runs that 0.2.x created, because their event IDs are ULIDs. Those runs can still be listed, read and cancelled after the upgrade.
  2. Turso: run `pnpm exec workflow-turso-setup` to apply migration `0003`. The Turso World does not migrate on startup. Without `0003`, every event write fails with `no such column: spec_version`.
  3. Redis: Redis Cluster and Dragonfly are not supported. The Redis World commits each event with a Lua script that uses keys it does not declare in `KEYS`. Dragonfly accepts the script only with `--default_lua_flags=allow-undeclared-keys`.

### Patch Changes

- [#48](https://github.com/mizzle-dev/workflow-worlds/pull/48) [`122323c`](https://github.com/mizzle-dev/workflow-worlds/commit/122323c91885db142e90f774781ad46cf92aecf9) Thanks [@dustintownsend](https://github.com/dustintownsend)! - `slotIdentityTests` accepts an optional `setRunSpecVersion` hook. With it, the suite checks that a run written before positional event IDs refuses new events, still reads, and releases its hooks when cancelled.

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

## 0.0.1

### Patch Changes

- [#6](https://github.com/mizzle-dev/workflow-worlds/pull/6) [`0d9826c`](https://github.com/mizzle-dev/workflow-worlds/commit/0d9826cb90e199ec40e8b954f6667f1cb90b5431) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Updated README and Initial Release of Testing package
