---
"@workflow-worlds/starter": minor
"@workflow-worlds/redis": minor
"@workflow-worlds/turso": minor
"@workflow-worlds/mongodb": minor
"@workflow-worlds/testing": minor
---

Support `createHook({ experimental_force: true })` and `experimental_minRetention` on hooks. Each World now declares the `hookForceClaim` and `hookRetention` capabilities, so the runtime no longer refuses these options.

- A forced `hook_created` takes a token from the run that holds it in one atomic write. The write appends `hook_disposed{forceClaimedBy}` to the old owner's log, moves the token, records `Hook.claimedFrom`, and journals the claimer's `hook_created{force, forceClaimedFrom}`. A delivery to the old hook is refused with `HookForceClaimedError`, which `resumeHook()` follows to the new owner. A token held by a still-running run older than spec 8 is refused with `hook_conflict{forceRefusedReason: 'victim-spec-version'}`.
- A hook with `tokenRetentionUntil` stays readable after its run ends and keeps its token reserved until that time. It cannot be resumed.
- MongoDB declares `hookForceClaim` only on a replica set or sharded cluster. A standalone server cannot order a delivery against a takeover without a transaction. `hookRetention` is declared on both.
- The Turso World adds three columns to `workflow_hooks` (migration `0007_hook_capabilities.sql`). Run the migrations before upgrading.
- `@workflow-worlds/testing` adds `hookCapabilityTests`, the contract suite for both capabilities.
