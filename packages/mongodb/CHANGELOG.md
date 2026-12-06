# @workflow-worlds/mongodb

## 0.3.0

### Minor Changes

- [#44](https://github.com/mizzle-dev/workflow-worlds/pull/44) [`32a2563`](https://github.com/mizzle-dev/workflow-worlds/commit/32a256353b4c58f41a5dafdbdfc33afa10c9c332) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Support Workflow 5 (`workflow@5`, `@workflow/world@5`): positional event IDs, spec version 8 via `mintedSpecVersion()`, the `streams` API, lazy step starts, and waits. Runs created by an earlier version cannot be replayed; drain them before upgrading.
  
  Upgrade steps:
  
  1. Drain in-flight runs on 0.2.x before you upgrade. The v5 runtime cannot replay runs that 0.2.x created, because their event IDs are ULIDs. Those runs can still be listed, read and cancelled after the upgrade.
  2. Turso: run `pnpm exec workflow-turso-setup` to apply migration `0003`. The Turso World does not migrate on startup. Without `0003`, every event write fails with `no such column: spec_version`.
  3. Redis: Redis Cluster and Dragonfly are not supported. The Redis World commits each event with a Lua script that uses keys it does not declare in `KEYS`. Dragonfly accepts the script only with `--default_lua_flags=allow-undeclared-keys`.

### Patch Changes

- [#51](https://github.com/mizzle-dev/workflow-worlds/pull/51) [`1da8f62`](https://github.com/mizzle-dev/workflow-worlds/commit/1da8f62b83ca1eb34eb0a5985ff9d7542add62be) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Refuse hook, step, and wait writes that race a run's terminal transition. A `hook_created` that read the run before a concurrent `run_cancelled` committed could insert its hook after the cancellation swept the run's hooks, leaving the token owned by a cancelled run so every later `createHook` with it got `hook_conflict`. The same race let `step_created`, `step_started`, and `wait_created` write to an ended run. These writes now recheck the run in their commit, with a guarded update on the run inside a transaction, or a re-read and undo on a standalone server, and are refused the way the up-front check refuses them.

- [#35](https://github.com/mizzle-dev/workflow-worlds/pull/35) [`4c2fed0`](https://github.com/mizzle-dev/workflow-worlds/commit/4c2fed088d4e1002a6364c2cf5894ad4ca47a98d) Thanks [@dustintownsend](https://github.com/dustintownsend)! - chore: add release changeset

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
