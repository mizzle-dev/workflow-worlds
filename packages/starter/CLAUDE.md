# World Starter

This is a working in-memory World implementation that passes all tests.

## Development Workflow
1. `pnpm install` - Install dependencies
2. `pnpm build` - Compile TypeScript
3. `pnpm test` - Run test suite (must pass before any changes)

## Implementing Your Backend

Replace each file incrementally, testing after each:

### 1. storage.ts (largest)
- Replace Maps with your database (MongoDB, PostgreSQL, etc.)
- Keep deep cloning pattern for in-memory caches
- Run IDs are `wrun_` plus a monotonic ULID. Step, hook and wait IDs are the `correlationId` the runtime sends on the event.
- Event IDs are positions, not ULIDs: `slotToEventId(n)` from `@workflow/world`. Allocate the position in the same atomic write that stores the event.

### 2. queue.ts
- Replace setTimeout with your queue (BullMQ, Agenda, SQS)
- Use your queue's native idempotency features
- Keep the HTTP handler pattern

### 3. streamer.ts
- Replace EventEmitter with pub/sub (Redis, Kafka, etc.)
- Implement `world.streams.*`, which takes the run ID first
- Keep chunk ordering with `chnk_` ULIDs

## Test Suite
`test/spec.test.ts` runs `createTestSuite()` from `@workflow/world-testing` at spec 9 (with `inBandFence` enabled and `queueAuthMode: 'loopback'` declared, so 3 `queueAuth` tests run and 7 run only against world-local) and `test/spec8.test.ts` runs it pinned to `WORKFLOW_SPEC_VERSION=8`. `test/in-band-fence.test.ts` runs `inBandFenceConformance` plus the spec 9 contract suites from `@workflow-worlds/testing`, and the remaining files in `test/` run the other contract suites including `slotIdentityTests` and `queueAuthTests`. Every test that is not skipped must pass.

## Key Files

| File | Purpose |
|------|---------|
| `src/index.ts` | Entry point, exports `createWorld` |
| `src/storage.ts` | Runs, steps, events, hooks storage |
| `src/queue.ts` | Message queue with idempotency |
| `src/streamer.ts` | Real-time output streaming |
| `test/spec.test.ts` | Test suite configuration |

## Error Handling

Throw the v5 error classes from `@workflow/errors`. The runtime tells them apart with each class's `.is()` check, which matches the error's `name`, so a plain `Error` matches none of them. `WorkflowAPIError` no longer exists.

```typescript
import {
  EntityConflictError,
  HookNotFoundError,
  RunExpiredError,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
```

| Situation | Throw |
|-----------|-------|
| The run does not exist | `new WorkflowRunNotFoundError(runId)` |
| The hook does not exist | `new HookNotFoundError(tokenOrHookId)` |
| The entity already exists, or the event would change an entity in a terminal state | `new EntityConflictError(message)` |
| `run_started`, or `step_started`, on a run that already finished | `new RunExpiredError(message, runId, runStatus)` |
| `step_started` before the step's `retryAfter` | `new TooEarlyError(message, { retryAfter: seconds })` |
| Any other failure, such as invalid input (400) or a missing step, wait or event (404) | `new WorkflowWorldError(message, { status })` |

See `packages/starter/src/storage.ts` for each case in context.

## Common Issues

| Issue | Solution |
|-------|----------|
| `step.retryAfter.getTime is not a function` | Use `structuredClone()` instead of JSON.parse/stringify |
| Idempotency deadlock | Use TTL-based deduplication, not inflight tracking |
| Events out of order | Ensure events.list returns ascending sort (oldest first) |
| Hooks test hanging | Check events.create handles `hook_received` type |
| Runtime does not recognize an error | Throw the `@workflow/errors` class for the case (see Error Handling), not a plain `Error` |
