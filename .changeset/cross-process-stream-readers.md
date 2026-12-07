---
"@workflow-worlds/turso": patch
"@workflow-worlds/mongodb": patch
"@workflow-worlds/testing": minor
---

Stream readers on Turso, and on MongoDB without a replica set, now receive chunks and the close that another process writes after the reader opened. Before, such a reader stopped at the chunks that existed when it opened, which cut off streamed output and lost abort signals sent from another process. A reader polls storage every 100 ms when it reaches the end of an unclosed stream, and a write in the same process still wakes it at once.

Stream order is now the order in which chunks commit. Turso orders chunks by rowid. MongoDB stores a per-stream position on each chunk, claimed under a unique index on `(streamName, seq)`, so concurrent writers can't make a reader skip a chunk. Chunks written by earlier versions have no position and sort first, by chunk ID. A reader still receives them when an earlier version writes to the stream during a rolling deploy, and a close written by an earlier version no longer hides the chunks before it. If both versions write to one stream at once, a live reader can deliver chunks in a different order than `getChunks` lists them, and it can miss chunks the new version writes after the earlier version closes the stream.

The MongoDB World builds a `{ streamName, seq, chunkId }` index on `stream_chunks` when it starts, so the first start after upgrading waits for that build on a large collection. It no longer uses the `{ streamName, chunkId }` index, which you can drop.

`streamerTests` takes an optional `createSecondStreamer` factory that runs the cross-instance reader tests.
