---
"@workflow-worlds/starter": minor
"@workflow-worlds/turso": minor
"@workflow-worlds/mongodb": minor
"@workflow-worlds/redis": minor
"@workflow-worlds/testing": minor
---

Implement the Workflow spec 9 single-orchestrator contract and in-band writer fence (`capabilities.inBandFence` and `capabilities.maxConcurrency`) across Starter, Turso, MongoDB, and Redis Worlds:

- Track per-run `seqInBand` inside each backend's existing atomic write, return atomic `snapshot: { seq, seqInBand }` on `events.list`, and refuse stale in-band writes with 412 `InBandSupersededError` without allocating or mutating state.
- Implement spec 9 plain-append step and wait rules (including inline `step_started` without synthetic `step_created`, verbatim `eventData`, and `occurredAt` timestamps) while preserving spec 8 entity guards.
- Add spec 9 queue delivery counting (`x-vqs-message-delivery-count`), handoffs (`timeoutSeconds: 0`), per-run orchestrator serialization, long-span failure backoff, and while-live deduplication for keyed spec 9 sends.
- Mint spec 9 runs by default via `mintedSpecVersion(process.env, { inBandFence })` (with `WORKFLOW_SPEC_VERSION=8` opt-out). MongoDB declares `inBandFence` when configured, via `WORKFLOW_MONGODB_IN_BAND_FENCE`, or for replica-set/SRV URIs, fails closed on standalone servers if forced on, and keeps creating spec 8 runs on standalone servers by default.
- `events.list` and `events.get` with `resolveData: 'none'` drop only the payload fields of `eventData` (`stripEventDataRefs`), and keep metadata such as a step's `stepName`, which spec 9 replay reads from that listing.
- Export shared spec 9 contract test suites (`fenceFirstTests`, `spec9EventRulesTests`, `snapshotOrderTests`, `spec9QueueTests`) from `@workflow-worlds/testing`.
