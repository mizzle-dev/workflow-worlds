---
"@workflow-worlds/starter": minor
"@workflow-worlds/redis": minor
"@workflow-worlds/turso": minor
"@workflow-worlds/mongodb": minor
"@workflow-worlds/testing": minor
---

Support `start(workflow, args, { experimental_hook: { token } })`. Each World declares the `atomicStartHook` capability, so concurrent starts with one token converge on one run.

- `run_created`, or the queued `run_started` of the same start, admits the run in one atomic write. That write records the decision, creates the run, and creates its start Hook (`startHookId(runId)`) on the token. The Hook can be resumed as soon as `start()` returns, while the run is still pending.
- A start whose token another run holds is refused with `HookConflictError` naming that run. No run is created. Every later attempt for the same run id gets the same answer, even after the token is free.
- From then on the start Hook is an ordinary hook. Disposal, force claims, retention, and the run's end apply to it.
- A start Hook retention may not exceed 30 days. Set `WORKFLOW_<WORLD>_HOOK_RETENTION_LIMIT_DAYS` to change the limit.
- MongoDB declares `atomicStartHook` only on a replica set or sharded cluster. On a standalone server a start Hook is refused with `START_HOOK_ADMISSION_DISABLED`.
- The Turso World adds a table and a column. Run the migrations before upgrading.
- `@workflow-worlds/testing` adds `atomicStartHookTests`, which runs `@workflow/world`'s atomic start Hook conformance against a World.
