# @workflow-worlds/mongodb

## 0.4.0

### Minor Changes

- [#66](https://github.com/mizzle-dev/workflow-worlds/pull/66) [`c33688d`](https://github.com/mizzle-dev/workflow-worlds/commit/c33688d57e7d97a737940cda7d0d7a239ae7c4a1) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Support `start(workflow, args, { experimental_hook: { token } })`. Each World declares the `atomicStartHook` capability, so concurrent starts with one token converge on one run.
  
  - `run_created`, or the queued `run_started` of the same start, admits the run in one atomic write. That write records the decision, creates the run, and creates its start Hook (`startHookId(runId)`) on the token. The Hook can be resumed as soon as `start()` returns, while the run is still pending.
  - A start whose token another run holds is refused with `HookConflictError` naming that run. No run is created. Every later attempt for the same run id gets the same answer, even after the token is free.
  - From then on the start Hook is an ordinary hook. Disposal, force claims, retention, and the run's end apply to it.
  - A start Hook retention may not exceed 30 days. Set `WORKFLOW_<WORLD>_HOOK_RETENTION_LIMIT_DAYS` to change the limit.
  - MongoDB declares `atomicStartHook` where it declares `inBandFence`: a replica set or Atlas URI, or `WORKFLOW_MONGODB_IN_BAND_FENCE=true`. A server whose `hello` reports standalone refuses a start Hook with `START_HOOK_ADMISSION_DISABLED` and writes nothing.
  - The Turso World adds a table and a column in migration 0009. Run the migrations before upgrading.
  - `@workflow-worlds/testing` adds `atomicStartHookTests`, which runs `@workflow/world`'s atomic start Hook conformance against a World.

- [#61](https://github.com/mizzle-dev/workflow-worlds/pull/61) [`3c297de`](https://github.com/mizzle-dev/workflow-worlds/commit/3c297de738ade72128fa5bb0587fdba37747da85) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Support `createHook({ experimental_force: true })` and `experimental_minRetention` on hooks. Each World now declares the `hookForceClaim` and `hookRetention` capabilities, so the runtime no longer refuses these options.
  
  - A forced `hook_created` takes a token from the run that holds it in one atomic write. The write appends `hook_disposed{forceClaimedBy}` to the old owner's log, moves the token, records `Hook.claimedFrom`, and journals the claimer's `hook_created{force, forceClaimedFrom}`. A delivery to the old hook is refused with `HookForceClaimedError`, which `resumeHook()` follows to the new owner. A token held by a still-running run older than spec 8 is refused with `hook_conflict{forceRefusedReason: 'victim-spec-version'}`.
  - A hook with `tokenRetentionUntil` stays readable after its run ends and keeps its token reserved until that time. It cannot be resumed.
  - MongoDB declares `hookForceClaim` only on a replica set or sharded cluster. A standalone server cannot order a delivery against a takeover without a transaction. `hookRetention` is declared on both.
  - The Turso World adds three columns to `workflow_hooks` (migration `0007_hook_capabilities.sql`). Run the migrations before upgrading.
  - `@workflow-worlds/testing` adds `hookCapabilityTests`, the contract suite for both capabilities.

- [#62](https://github.com/mizzle-dev/workflow-worlds/pull/62) [`c7224fc`](https://github.com/mizzle-dev/workflow-worlds/commit/c7224fc3418fe171b66a4b8edb391961a40043cb) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Authenticate queue deliveries. Each World declares `queueAuthMode: 'loopback'`, so the app's flow route refuses a delivery that does not carry the app's queue key. The key comes from `queueAuthSecret` in the config, then from `WORKFLOW_QUEUE_AUTH_SECRET`, then from a random key stored in the World's database (Turso table `workflow_queue_auth`, MongoDB collection `queue_auth`, Redis key `{keyPrefix}:queue-auth-key`). The starter keeps its generated key in memory. `@workflow-worlds/testing` adds `queueAuthTests`.
  
  Upgrade the app and every queue worker together: the app refuses deliveries from a worker that does not send the key. During a rolling upgrade on a trusted network (when dynamic workflows are not enabled), you may temporarily set `WORKFLOW_QUEUE_AUTH=off` on the app, then remove it once every worker runs this version. The runtime refuses `WORKFLOW_QUEUE_AUTH=off` while dynamic workflows are enabled.

- [#60](https://github.com/mizzle-dev/workflow-worlds/pull/60) [`19ee405`](https://github.com/mizzle-dev/workflow-worlds/commit/19ee405b725b400acd923eedfacc665b7be4c596) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Support `start({ experimental_retention: 0 })`. When a run that carries `$retention: '0'` finishes, the World deletes its user data: the run's input, output and error, its steps' payloads, every event payload, hook metadata, and its stream chunks. Each payload reads back as the expired stub `{ expiredAt }`, which the CLI and web UI show as `<data expired>`. The run keeps its status, timestamps, error code, attributes and event log, and its `expiredAt` moves to the time of the purge, so `run.returnValue` throws `RunExpiredError`. A step that settles after its run ended is purged too. Runs without the attribute, or with a value other than `'0'`, keep their data. The preference is read with `readRunRetention` from `@workflow/world`.
  
  `@workflow-worlds/testing` adds `retentionTests`, a contract suite for this behavior.
  
  Turso: run `pnpm exec workflow-turso-setup` to apply migration `0004`, which adds the runs' `expired_at` column. The Turso World does not migrate on startup. Without `0004`, a zero-retention run fails its purge with `no such column: expired_at`.

- [#63](https://github.com/mizzle-dev/workflow-worlds/pull/63) [`c3d7e6b`](https://github.com/mizzle-dev/workflow-worlds/commit/c3d7e6b266877b9c003d0374472101b7b79ab6a6) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Reserve `experimental_rateLimit()` slots and mint spec 10 by default on Worlds that already implement the in-band fence.
  
  - Declare `capabilities.rateLimits` and pass `rateLimits: true` to `mintedSpecVersion`, so new runs are spec 10 unless `WORKFLOW_SPEC_VERSION` pins 8 or 9. MongoDB declares it only together with the fence, and keeps spec 8 on a standalone server.
  - Decide each in-band `rate_created` and `rate_acquired` inside the existing atomic write (in-memory assignment, Turso batch, MongoDB transaction, Redis Lua) and store the key's GCRA `tat` with the event that the decision commits. A stale fence or a finished run reserves nothing, and in-band rate events advance `seqInBand`.
  - Export `rateLimitTests` from `@workflow-worlds/testing`.
  
  Turso: run `pnpm exec workflow-turso-setup` to apply migration `0006`, which adds the `workflow_rate_limits` table, before restarting workers. The Turso World does not migrate on startup. Without `0006`, a database already on `0005` can still create a spec 10 run, but its first rate write fails because the rate-limit table is missing.

- [#63](https://github.com/mizzle-dev/workflow-worlds/pull/63) [`c3d7e6b`](https://github.com/mizzle-dev/workflow-worlds/commit/c3d7e6b266877b9c003d0374472101b7b79ab6a6) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Implement the Workflow spec 9 single-orchestrator contract and in-band writer fence (`capabilities.inBandFence` and `capabilities.maxConcurrency`) across Starter, Turso, MongoDB, and Redis Worlds:
  
  - Track per-run `seqInBand` inside each backend's existing atomic write, return atomic `snapshot: { seq, seqInBand }` on `events.list`, and refuse stale in-band writes with 412 `InBandSupersededError` without allocating or mutating state.
  - Implement spec 9 plain-append step and wait rules (including inline `step_started` without synthetic `step_created`, verbatim `eventData`, and `occurredAt` timestamps) while preserving spec 8 entity guards.
  - Add spec 9 queue delivery counting (`x-vqs-message-delivery-count`), handoffs (`timeoutSeconds: 0`), per-run orchestrator serialization, long-span failure backoff, and while-live deduplication for keyed spec 9 sends.
  - Mint spec 9 runs by default via `mintedSpecVersion(process.env, { inBandFence })` (with `WORKFLOW_SPEC_VERSION=8` opt-out). MongoDB declares `inBandFence` when configured, via `WORKFLOW_MONGODB_IN_BAND_FENCE`, or for replica-set/SRV URIs, fails closed on standalone servers if forced on, and keeps creating spec 8 runs on standalone servers by default.
  - `events.list` and `events.get` with `resolveData: 'none'` drop only the payload fields of `eventData` (`stripEventDataRefs`), and keep metadata such as a step's `stepName`, which spec 9 replay reads from that listing.
  - Export shared spec 9 contract test suites (`fenceFirstTests`, `spec9EventRulesTests`, `snapshotOrderTests`, `spec9QueueTests`) from `@workflow-worlds/testing`.

### Patch Changes

- [#63](https://github.com/mizzle-dev/workflow-worlds/pull/63) [`c3d7e6b`](https://github.com/mizzle-dev/workflow-worlds/commit/c3d7e6b266877b9c003d0374472101b7b79ab6a6) Thanks [@dustintownsend](https://github.com/dustintownsend)! - A resilient in-band `run_started` that synthesizes `run_created` now creates and starts the run in one atomic write, so a stale fence cannot leave `run_created` behind. MongoDB does both inside one transaction and refuses the fenced write before any mutation on a standalone server. Redis does both inside one Lua commit, and the synthesized creation does not advance the in-band count.

- [#56](https://github.com/mizzle-dev/workflow-worlds/pull/56) [`9bf5821`](https://github.com/mizzle-dev/workflow-worlds/commit/9bf582147e4d416e8583e4f152e5c4f4d0760b96) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Stream readers on Turso, and on MongoDB without a replica set, now receive chunks and the close that another process writes after the reader opened. Before, such a reader stopped at the chunks that existed when it opened, which cut off streamed output and lost abort signals sent from another process. A reader polls storage every 100 ms when it reaches the end of an unclosed stream, and a write in the same process still wakes it at once.
  
  Stream order is now the order in which chunks commit. Turso orders chunks by rowid. MongoDB stores a per-stream position on each chunk, claimed under a unique index on `(streamName, seq)`, so concurrent writers can't make a reader skip a chunk. Chunks written by earlier versions have no position and sort first, by chunk ID. A reader still receives them when an earlier version writes to the stream during a rolling deploy, and a close written by an earlier version no longer hides the chunks before it. If both versions write to one stream at once, a live reader can deliver chunks in a different order than `getChunks` lists them, and it can miss chunks the new version writes after the earlier version closes the stream.
  
  The MongoDB World builds a `{ streamName, seq, chunkId }` index on `stream_chunks` when it starts, so the first start after upgrading waits for that build on a large collection. It no longer uses the `{ streamName, chunkId }` index, which you can drop.
  
  `streamerTests` takes an optional `createSecondStreamer` factory that runs the cross-instance reader tests.

- [#55](https://github.com/mizzle-dev/workflow-worlds/pull/55) [`d7fc85a`](https://github.com/mizzle-dev/workflow-worlds/commit/d7fc85a4d1e54ab691e273358828206b832be992) Thanks [@dustintownsend](https://github.com/dustintownsend)! - On a standalone server, a `step_started` refused because its run had just ended no longer rolls back another delivery's start of the same step. The undo now reverses only its own attempt increment. The README also documents the remaining standalone-only window for `hook_conflict`.

- [#57](https://github.com/mizzle-dev/workflow-worlds/pull/57) [`0785a86`](https://github.com/mizzle-dev/workflow-worlds/commit/0785a86ad052d951eea84f6382f3a19e7fde6126) Thanks [@dustintownsend](https://github.com/dustintownsend)! - Document how to deploy to Vercel, Netlify, and other serverless platforms. Register the World with `setWorld()` at startup, so the build includes the package and the first workflow call no longer fails with `Cannot find module`. Run `world.start()` in a separate long-running worker, because a function exits before its queue workers can deliver messages.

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
