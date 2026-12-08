# Redis World

A production-ready World implementation using Redis for storage, BullMQ for queue processing, and Redis Streams for real-time output.

## Quick Start

```bash
pnpm install
pnpm build
pnpm test
```

## Configuration

```typescript
import { createWorld } from '@workflow-worlds/redis';

const world = createWorld({
  // Redis connection (defaults to WORKFLOW_REDIS_URI env var, then localhost:6379)
  redisUrl: 'redis://localhost:6379',

  // Optional: pass an existing ioredis client
  client: existingRedisClient,

  // Key prefix for all Redis keys (default: 'workflow')
  keyPrefix: 'myapp',

  // Queue settings
  concurrency: 20,        // Max concurrent job processing
  maxRetries: 3,          // Retry attempts for failed jobs
  idempotencyTtlMs: 60000, // TTL for deduplication (1 minute)

  // Streamer settings
  streamMaxLen: 10000,    // Max entries per Redis Stream
});

// Start queue workers (required for processing)
await world.start();
```

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `WORKFLOW_REDIS_URI` | Redis connection string | `redis://localhost:6379` |
| `WORKFLOW_SERVICE_URL` | Base URL for HTTP callbacks | `http://localhost:{PORT}` |
| `PORT` | HTTP callback port for queue workers | `3000` |

## Architecture

### Storage (`storage.ts`)
- **Runs**: Redis Hash + Sorted Sets for indexing
- **Steps**: Hash with composite key `{prefix}:steps:{runId}:{stepId}`
- **Events**: Hash per run keyed by event ID, plus a Sorted Set scored by position (`ev:*` keys). Event IDs are `slotToEventId(position)`, and the position comes from `INCR` on `ev:seq:{runId}`.
- **Commits**: every `events.create()` ends in one Lua script (`src/commit.ts`) that checks guards, applies the entity writes and appends the event atomically. If a guard fails, nothing is written and the caller re-reads and decides again.
- **Hooks and waits**: Hashes indexed by run, deleted when the run reaches a terminal status. A hook created with `tokenRetentionUntil` is kept instead: the terminal sweep sets `PEXPIREAT` on its hash, its token key and the run's hook index, so Redis releases the token at that time by the server's clock.
- **Force claim**: a forced `hook_created` on a held token runs `decideHookCreate` (`src/hook-claim.ts`, byte-identical to the starter's) and commits the takeover in one script: the victim's hook is deleted, a live victim gets `hook_disposed{forceClaimedBy}`, and the token key names the claimer. A guard on the token key (`key_eq`) makes racing claimers form a chain.

### Queue (`queue.ts`)
- **BullMQ** with one queue, `__wkf_workflow`. Workflow runs and step dispatches share it.
- **Native deduplication** via `deduplication: { id, ttl }`
- HTTP callbacks to `/.well-known/workflow/v1/flow` only. The flow route tells runs and steps apart by the payload.
- `delaySeconds` is honored. After `moveToDelayed` the worker throws `DelayedError`, as BullMQ requires.
- Exponential backoff retries

### Streamer (`streamer.ts`)
- **Redis Streams** (XADD/XREAD) for chunk storage
- **Pub/Sub** for real-time notifications
- Base64 encoding for binary data

## Key Patterns

### Redis Key Structure
```
{prefix}:runs:{runId}              # Hash - run document
{prefix}:runs:idx:all              # ZSet - all runs
{prefix}:runs:idx:status:{status}  # ZSet - runs by status
{prefix}:runs:idx:workflow:{name}  # ZSet - runs by workflow

{prefix}:steps:{runId}:{stepId}    # Hash - step document
{prefix}:steps:idx:run:{runId}     # ZSet - steps by run

{prefix}:ev:{runId}                # Hash - event ID to event JSON
{prefix}:ev:idx:{runId}            # ZSet - event IDs scored by position
{prefix}:ev:seq:{runId}            # String - last position used (INCR)
{prefix}:ev:corr:{runId}:{corrId}  # ZSet - event IDs for one correlation ID
{prefix}:events:{runId}            # ZSet - events written by 0.2.x (read only)

{prefix}:hooks:{hookId}            # Hash - hook document
{prefix}:hooks:token:{token}       # String - token to hookId mapping
{prefix}:hooks:idx:run:{runId}     # Set - hooks by run

{prefix}:waits:{runId}:{waitId}    # Hash - wait document
{prefix}:waits:idx:run:{runId}     # Set - waits by run

{prefix}:stream:{name}             # Stream - output chunks
{prefix}:stream:{name}:closed      # String - stream closed flag
{prefix}:stream:channel:{name}     # Pub/Sub channel
{prefix}:stream:runs:{runId}       # Set - stream names for a run
```

### BullMQ Native Deduplication
```typescript
// Uses BullMQ's built-in deduplication with TTL
jobOptions.deduplication = {
  id: opts.idempotencyKey,
  ttl: idempotencyTtlMs,
};
```

## Test Suite

`test/spec.test.ts` runs `createTestSuite()` from `@workflow/world-testing` against a Redis container at spec 9 (`inBandFence` and `maxConcurrency` are declared, so the fence tests run; `queueAuthMode: 'loopback'` is declared, so 3 `queueAuth` tests run and 7 run only against world-local). `test/spec8.test.ts` pins `WORKFLOW_SPEC_VERSION=8`. The other files in `test/` run the contract tests from `@workflow-worlds/testing`, including `slotIdentityTests`, `queueAuthTests`, `fenceFirstTests`, and `spec9QueueTests`. Every test that is not skipped must pass.

## Supported Servers

**Redis Cluster and Dragonfly are not supported.** Each event is written by one Lua script that reads and writes keys it does not declare in `KEYS`. Redis Cluster cannot route such a script, and Dragonfly refuses it unless it runs with `--default_lua_flags=allow-undeclared-keys`.

## Files

| File | Purpose |
|------|---------|
| `src/index.ts` | Entry point, lazy initialization, client caching |
| `src/storage.ts` | Runs, steps, events, hooks and waits using Redis Hash/ZSet/Set |
| `src/commit.ts` | Lua script that commits guarded entity writes and the event together |
| `src/queue.ts` | BullMQ integration with native deduplication |
| `src/streamer.ts` | Redis Streams + Pub/Sub for output |
| `src/utils.ts` | Serialization helpers, ULID scoring for run indexes |
| `test/spec.test.ts` | Test suite with Redis container |

## Common Issues

| Issue | Solution |
|-------|----------|
| Connection failures | Ensure Redis is running, check `WORKFLOW_REDIS_URI` |
| BullMQ errors | Verify `maxRetriesPerRequest: null` in connection |
| Stream race conditions | Fixed: uses last seen stream ID instead of `$` |
| Hooks test timeout | Fixed: proper stream polling with tracked IDs |
