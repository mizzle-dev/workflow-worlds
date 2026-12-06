---
"@workflow-worlds/testing": patch
---

`slotIdentityTests` accepts an optional `setRunSpecVersion` hook. With it, the suite checks that a run written before positional event IDs refuses new events, still reads, and releases its hooks when cancelled.
