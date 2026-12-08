# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Repository for building custom World implementations for the Workflow DevKit. A "World" provides three capabilities: Storage (persistence), Queue (async execution), and Streamer (real-time output).

## Commands

```bash
pnpm install        # Install all dependencies
pnpm build          # Build all packages
pnpm test           # Run test suite (requires build first)
pnpm typecheck      # TypeScript type checking
pnpm clean          # Clean build artifacts

# Single package development
cd packages/{name} && pnpm build && pnpm test
```

## Architecture

### World Interface

```typescript
interface World extends Queue, Storage, Streamer {
  specVersion: number;      // mintedSpecVersion() from @workflow/world
  start?(): Promise<void>;  // Optional initialization
  close?(): Promise<void>;  // Optional teardown
}
```

- **Storage** - 4 namespaces: `runs`, `steps`, `events`, `hooks`
- **Queue** - `getDeploymentId()`, `queue()`, `createQueueHandler()`
- **Streamer** - `streams.write()`, `streams.close()`, `streams.get()`, `streams.list()`, `streams.getChunks()`, `streams.getInfo()` (run ID first)

### Export Pattern

```typescript
// CORRECT - export the function
export default createWorld;

// WRONG - calling it
export default createWorld();
```

The runtime imports and calls this function via `WORKFLOW_TARGET_WORLD`.

### ID Generation

Run IDs are monotonic ULIDs with a prefix:
```typescript
import { monotonicFactory } from 'ulid';
const generateUlid = monotonicFactory();

const runId = `wrun_${generateUlid()}`;
```

Event IDs are NOT ULIDs. An event's ID is its position in its run's log:
```typescript
import { slotToEventId } from '@workflow/world';
slotToEventId(1); // 'evnt_00000000000000000000000001', the run's first event
```

The position must be allocated by the same atomic write that stores the
event, and the store must settle two writers racing for one position (a
unique key on `(runId, eventId)`, a conditional write, a transaction, or a
Lua script). Never read a maximum in process and add one outside that write.
See `slot-identity.ts` in `@workflow-worlds/testing` for the contract tests.

## Critical Patterns

### Deep Cloning (In-Memory Only)

Use `structuredClone()`, NOT `JSON.parse(JSON.stringify())`. The core mutates returned objects, and JSON serialization breaks Date objects.

### Idempotency and Deduplication by Spec Version

Queue deduplication depends on the message's spec version (`dedupeMode(classifyMessage(payload))` in `src/spec9.ts`):

| Message class | Deduplication rule |
|---------------|--------------------|
| Spec <= 8, unstamped, or health check | 5-second TTL deduplication. Do NOT use inflight tracking on spec 8 messages — spec 8 orchestrators reuse keys across continuations and inflight tracking deadlocks them. |
| Spec >= 9 keyed sends (step messages and timer hops) | Deduplicate while the first message lives (waiting, delayed, in flight, or backing off). Spec 9 orchestrator wakes carry no idempotency key; step retries redeliver the same message rather than enqueuing a new one. |

### Event Ordering

Events MUST be returned in ascending order (oldest first, by position) for deterministic replay.

### Timestamp Idempotency

- `startedAt`: Set ONLY ONCE when status first becomes 'running'
- `completedAt`: Set only when reaching terminal status

### Hook Cleanup

Delete all hooks and waits when a run reaches a terminal status ('completed', 'failed', 'cancelled').

### Run Retention

A run started with `experimental_retention: 0` carries the attribute `$retention: '0'`. When it reaches a terminal status, purge its user data. Read the preference with `readRunRetention` from `@workflow/world`, which every World shares; any value but `'0'` keeps the data. Replace each payload of the run, its steps, its events and its hooks with the stub `{ expiredAt }`, delete its stream chunks, and set the run's `expiredAt` to the purge time. Keep status, timestamps, `errorCode`, attributes and the event log. The purge is idempotent, so run it again when a step settles on a run that already ended. See `packages/starter/src/retention.ts`.

### Error Handling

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
| Stale in-band write (`expectedSeqInBand` mismatch) | `new InBandSupersededError(message, snapshot)` |
| Any other failure, such as invalid input (400) or a missing step, wait or event (404) | `new WorkflowWorldError(message, { status })` |

See `packages/starter/src/storage.ts` for each case in context.

### Environment Variables

All World implementations must follow these conventions:

1. **Prefix with `WORKFLOW_`**: All env vars must start with `WORKFLOW_`
2. **Use `URI` not `URL`**: For connection strings (e.g., `WORKFLOW_MONGODB_URI`)
3. **Priority**: config > env var > default
4. **Make configurable**: All options should be settable via env vars where practical

```typescript
// Connection string example
const mongoUri = config.mongoUrl
  ?? process.env.WORKFLOW_MONGODB_URI
  ?? 'mongodb://localhost:27017';

// Boolean option example
const useFeature = config.useFeature
  ?? (process.env.WORKFLOW_MY_FEATURE !== undefined
    ? process.env.WORKFLOW_MY_FEATURE === 'true'
    : true);
```

### Debug Logging

All worlds must implement configurable debug logging via `WORKFLOW_DEBUG`. Logs must be written to stderr (not stdout) to avoid interfering with CLI JSON parsing.

**Usage:**
```bash
# Enable all debug output
WORKFLOW_DEBUG=1 pnpm test

# Enable specific worlds
WORKFLOW_DEBUG=redis-world pnpm test
WORKFLOW_DEBUG=mongodb-world,turso-world pnpm test
```

| Namespace | World |
|-----------|-------|
| `redis-world` | Redis |
| `mongodb-world` | MongoDB |
| `turso-world` | Turso |
| `starter-world` | Starter |
| `workbench` | Workbench plugin |

**Implementation:** Create `src/utils.ts` with a debug logger (copy from `packages/starter/src/utils.ts`):

```typescript
function createDebugLogger(namespace: string) {
  return (...args: unknown[]) => {
    const debug = process.env.WORKFLOW_DEBUG;
    if (!debug) return;

    const enabled =
      debug === '1' ||
      debug === 'true' ||
      debug === '*' ||
      debug.split(',').some((ns) => ns.trim() === namespace);

    if (!enabled) return;

    const timestamp = new Date().toISOString();
    const prefix = `[${timestamp}] [${namespace}]`;
    const message = args
      .map((arg) =>
        typeof arg === 'object' ? JSON.stringify(arg, null, 2) : String(arg)
      )
      .join(' ');

    process.stderr.write(`${prefix} ${message}\n`);
  };
}

export const debug = createDebugLogger('{your-world}-world');
```

**IMPORTANT:** Never use `console.log` or `console.warn` in world implementations - they write to stdout/stderr and can corrupt CLI JSON output. Always use the debug logger instead.

## Building a New World

1. Copy starter: `cp -r packages/starter packages/{backend}`
2. Update package.json name and add dependencies
3. Run `pnpm build && pnpm test` to verify baseline
4. Implement in order: runs → steps → events → hooks → queue → streamer
5. Run tests after each component

## Key Files

| File | Purpose |
|------|---------|
| `node_modules/@workflow/world/dist/interfaces.d.ts` | The v5 World interface |
| `docs/0*.md` | Guides written for the 4.1 contract. Where they disagree with this file or the code, the code is current. |
| `packages/starter/src/storage.ts` | Reference storage implementation |
| `packages/starter/src/queue.ts` | Reference queue with TTL idempotency |
| `llm/AGENTS.md` | Detailed agent instructions |

## Test Suites

`createTestSuite()` from `@workflow/world-testing` runs 11 end-to-end suites: `addition`, `eventIds`, `idempotency`, `inBandFence`, `hooks`, `nullByte`, `queueAuth`, `errors`, `inlineExecution`, `lineage` and `resolveData`. All four Worlds declare `inBandFence` and `maxConcurrency` (MongoDB declares `inBandFence` on replica sets / Atlas URIs or when `WORKFLOW_MONGODB_IN_BAND_FENCE=true`, and keeps creating spec 8 runs on standalone servers), so the `inBandFence` tests run and pass. Every World here declares `queueAuthMode: 'loopback'`, so 3 `queueAuth` tests run and pass; the other 7 run only against world-local. Each World runs `spec.test.ts` at its default spec version (spec 9) and `spec8.test.ts` pinned to `WORKFLOW_SPEC_VERSION=8`.

`@workflow-worlds/testing` adds contract tests that call the World directly: `eventSourcingTests`, `slotIdentityTests`, `hookCleanupTests`, `outputPreservationTests`, `serializationTests`, `queueTests`, `queueAuthTests`, `streamerTests`, `retentionTests`, `fenceFirstTests`, `spec9EventRulesTests`, `snapshotOrderTests`, `spec9QueueTests` and `atomicStartHookTests`. Each World also runs `inBandFenceConformance` from `@workflow/world/test-support/in-band-fence-conformance.js`, and `atomicStartHookTests` runs upstream's start Hook conformance from `@workflow/world/test-support/atomic-start-hook-conformance.js` (MongoDB only where it declares `inBandFence`). See `packages/starter/test/` for how each is wired.

Every test that is not skipped must pass before an implementation is complete.
