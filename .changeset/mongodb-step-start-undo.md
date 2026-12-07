---
'@workflow-worlds/mongodb': patch
---

On a standalone server, a `step_started` refused because its run had just ended no longer rolls back another delivery's start of the same step. The undo now reverses only its own attempt increment. The README also documents the remaining standalone-only window for `hook_conflict`.
