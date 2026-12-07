---
"@workflow-worlds/turso": patch
"@workflow-worlds/mongodb": patch
"@workflow-worlds/testing": patch
---

Stream readers on Turso, and on MongoDB without a replica set, now receive chunks and the close that another process writes after the reader opened. Before, such a reader stopped at the chunks that existed when it opened, which cut off streamed output and lost abort signals sent from another process. A reader polls storage every 100 ms when it reaches the end of an unclosed stream, and a write in the same process still wakes it at once. `streamerTests` takes an optional `createSecondStreamer` factory that runs the cross-instance reader tests.
