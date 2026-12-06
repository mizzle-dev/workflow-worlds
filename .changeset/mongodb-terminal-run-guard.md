---
"@workflow-worlds/mongodb": patch
---

Refuse hook, step, and wait writes that race a run's terminal transition. A `hook_created` that read the run before a concurrent `run_cancelled` committed could insert its hook after the cancellation swept the run's hooks, leaving the token owned by a cancelled run so every later `createHook` with it got `hook_conflict`. The same race let `step_created`, `step_started`, and `wait_created` write to an ended run. These writes now recheck the run in their commit, with a guarded update on the run inside a transaction, or a re-read and undo on a standalone server, and are refused the way the up-front check refuses them.
