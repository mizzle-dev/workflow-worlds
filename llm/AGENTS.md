# AI Agent Instructions for World Building

This document provides structured instructions for AI agents assisting with Workflow DevKit World implementations.

## Task Definition

**Goal:** Help users create custom World implementations for the Workflow DevKit framework.

**Input:** User's target infrastructure (MongoDB, Redis, PostgreSQL, DynamoDB, etc.)

**Output:** A working World implementation that passes `@workflow/world-testing` test suite.

## Agent Capabilities Required

- File reading and writing
- Code generation (TypeScript)
- Test execution
- Package management (pnpm)

## Workflow

### Phase 1: Discovery

1. Identify user's target backend:
   - Database: MongoDB, PostgreSQL, MySQL, DynamoDB, etc.
   - Queue: BullMQ, Agenda, SQS, RabbitMQ, etc.
   - Streaming: Redis Streams, Kafka, database polling, etc.

2. Reference implementations:
   - `packages/starter/` - Working in-memory implementation (in this repo)
   - `@workflow/world-postgres` - PostgreSQL production reference (npm package)

3. Determine if user has existing infrastructure or starting fresh.

### Phase 2: Setup

1. Copy starter:
   ```bash
   cp -r packages/starter packages/{backend}
   ```

2. Update `package.json`:
   - Change name to `@workflow-worlds/{backend}` (or custom name)
   - Add backend-specific dependencies

3. Verify baseline:
   ```bash
   cd packages/{backend}
   pnpm install && pnpm build && pnpm test
   ```

### Phase 3: Implementation

Implement in this order (each component should pass tests before moving on):

#### 3.1 Storage Implementation

Replace in-memory Maps with database operations:

```
src/storage.ts
├── events.create(): the only write path. Appends the event and applies
│   its entity change (run, step, hook, wait) in one atomic write
├── events: get, list, listByCorrelationId
├── runs, steps, hooks: read-only views (get, list, getByToken)
└── waits: stored so a duplicate wait_completed is refused
```

Key patterns:
- Use database transactions where needed
- Implement cursor-based pagination
- Handle `resolveData` filtering
- Clean up hooks and waits on run completion
- Event IDs are positions: `slotToEventId(n)` from `@workflow/world`, allocated by the same atomic write that stores the event
- Throw the v5 error classes from `@workflow/errors` (see Error Handling)

#### 3.2 Queue Implementation

Replace setTimeout with actual queue:

```
src/queue.ts
├── getDeploymentId(): Return deployment identifier
├── queue(): Enqueue with idempotency key
├── createQueueHandler(): HTTP handler for processing
├── start(): Begin processing messages
└── close(): Graceful shutdown
```

**For production worlds, implement a robust queue:**

1. **Persistent Message Storage**
   ```typescript
   interface QueueMessage {
     messageId: string;
     queueName: string;
     payload: Buffer;
     status: 'pending' | 'processing' | 'completed' | 'failed';
     attempt: number;
     maxRetries: number;
     scheduledFor: Date;
     lockedUntil?: Date;
     lockToken?: string;
     idempotencyKey?: string;
     lastError?: { message: string; status?: number; timestamp: Date };
   }
   ```

2. **Atomic Idempotency** - Use upsert, NOT check-then-insert:
   ```typescript
   // GOOD
   await messages.findOneAndUpdate(
     { idempotencyKey, createdAt: { $gt: cutoff } },
     { $setOnInsert: { /* message */ }, $set: { updatedAt: now } },
     { upsert: true }
   );
   // BAD - race condition
   if (!await messages.findOne({ idempotencyKey })) { await messages.insertOne(...) }
   ```

3. **Lock Management with Token Verification**
   - Generate unique lockToken when acquiring
   - Verify lockToken before marking complete
   - Prevents duplicate processing after lock expiry

4. **Exponential Backoff with Jitter**
   ```typescript
   const delay = Math.min(1000 * Math.pow(2, attempt - 1), 60000);
   const jitter = delay * 0.2 * (Math.random() * 2 - 1);
   ```

5. **503 with timeoutSeconds Handling**
   - Reschedule without incrementing attempt counter
   - Use provided delay, not backoff calculation

6. **Graceful Shutdown**
   - Track in-flight messages with AbortController
   - Wait for completion (with timeout)
   - Release locks for remaining messages

7. **Stuck Message Recovery**
   - On start(): reset messages with expired locks
   - Periodically (e.g., every 60s): recover stuck processing messages

**Reference:** See `packages/mongodb/src/queue.ts` for complete implementation.

Key patterns:
- Serialize messages as JSON with `Uint8Array` values encoded as `{ __type: 'Uint8Array', data: '<base64>' }`. Copy `stringifyQueueMessage` and `parseQueueMessage` from `packages/starter/src/utils.ts`.
- Deliver every message to the flow route, `/.well-known/workflow/v1/flow`. There is no separate step queue.
- **Deduplication by spec version**: For spec <= 8 messages, use 5-second TTL deduplication (inflight tracking deadlocks spec 8 continuations). For spec >= 9 keyed sends (step messages and timer hops), deduplicate while the first message lives (`dedupeMode` in `src/spec9.ts`).

#### 3.3 Streamer Implementation

Replace EventEmitter with distributed pub/sub:

```
src/streamer.ts
└── streams (run ID first on every method)
    ├── write(runId, name, chunk): Store chunk + notify
    ├── close(runId, name): Store EOF marker + notify
    ├── get(runId, name, startIndex?): ReadableStream with real-time updates
    ├── list(runId): Stream names for a run
    ├── getChunks(runId, name, options?): Page of stored chunks
    └── getInfo(runId, name): Index of the last chunk and whether the stream is closed
```

Key patterns:
- Use `chnk_` ULIDs for chunk ordering
- Support negative `startIndex` (counts back from the end)
- Handle deduplication between historical and real-time
- Support startIndex for resumption

### Phase 4: Testing

Run the full test suite:

```bash
pnpm build && pnpm test
```

If tests fail:
1. Check error messages for specific failures
2. Review docs/05-testing.md for common issues
3. Add logging to identify the issue
4. Fix and re-test

### Phase 5: Documentation

Create README.md with:
- Installation instructions
- Configuration options
- Environment variables
- Quick start example

## Interface Reference

The v5 World interface is `node_modules/@workflow/world/dist/interfaces.d.ts`. The guides in `docs/` describe the 4.1 contract and are out of date here.

### Storage.events

| Method | Description |
|--------|-------------|
| `create(runId, data, params?)` | The only write. Appends the event at the next position and applies its entity change atomically. `runId` is `null` for `run_created`. |
| `get(runId, eventId, params?)` | One event |
| `list(params)` | Events for a run, ascending by position by default |
| `listByCorrelationId(params)` | Events for one step, hook or wait within a run |

### Storage.runs, steps, hooks

Read-only. Every change to a run, step or hook arrives as an event through `events.create`.

| Method | Description |
|--------|-------------|
| `runs.get(id, params?)` | One run |
| `runs.list(params?)` | Runs, filtered by workflow name or one or more statuses |
| `steps.get(runId, stepId, params?)` | One step, scoped to its run |
| `steps.list(params)` | Steps for a run |
| `hooks.get(hookId, params?)` | One hook |
| `hooks.getByToken(token, params?)` | Hook by token. Throws `HookNotFoundError` when missing. |
| `hooks.list(params)` | Hooks, optionally for one run |

### Queue

| Method | Description |
|--------|-------------|
| `getDeploymentId()` | Return deployment ID string |
| `queue(name, message, opts?)` | Enqueue message, honor `opts.delaySeconds`, return messageId |
| `createQueueHandler(prefix, handler)` | Create HTTP request handler |

### Streamer

| Method | Description |
|--------|-------------|
| `streams.write(runId, name, chunk)` | Write chunk (string or Uint8Array) |
| `streams.close(runId, name)` | Signal EOF |
| `streams.get(runId, name, startIndex?)` | Return ReadableStream |
| `streams.list(runId)` | Stream names for a run |
| `streams.getChunks(runId, name, options?)` | Page of stored chunks |
| `streams.getInfo(runId, name)` | Stream metadata |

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

Error serialization for workflow failures:
```typescript
interface StructuredError {
  message: string;
  stack?: string;
  code?: string;
}
```

## Validation Checklist

Before considering implementation complete:

### Storage
- [ ] `createTestSuite()` and the `@workflow-worlds/testing` contract tests pass (skips aside)
- [ ] Run IDs are `wrun_` ULIDs; event IDs are `slotToEventId(position)`
- [ ] startedAt set only once
- [ ] completedAt set on terminal status
- [ ] Hooks cleaned up on run completion
- [ ] Events returned in ascending order
- [ ] Pagination uses cursor (not offset)
- [ ] resolveData filtering implemented
- [ ] v5 error classes from `@workflow/errors` thrown for each case

### Queue (Production)
- [ ] Messages persisted to database (survive restarts)
- [ ] Atomic idempotency (upsert, not check-then-insert)
- [ ] Lock tokens verified before completion
- [ ] Exponential backoff with jitter on failures
- [ ] 503 + timeoutSeconds handled (reschedule without attempt increment)
- [ ] Graceful shutdown waits for in-flight messages
- [ ] Stuck message recovery on start() and periodically
- [ ] Connection pooling/caching configured

### General
- [ ] Environment variables follow `WORKFLOW_` prefix convention
- [ ] Config > env var > default priority respected

## Environment Variable Conventions

All World implementations should follow these conventions for environment variables:

### Naming Convention

1. **Prefix with `WORKFLOW_`**: All environment variables should start with `WORKFLOW_`
2. **Use `URI` not `URL`**: For connection strings, use `URI` (e.g., `WORKFLOW_MONGODB_URI` not `WORKFLOW_MONGODB_URL`)
3. **Use SCREAMING_SNAKE_CASE**: Standard env var naming convention

### Required Pattern

```typescript
// Priority: config > env var > default
const mongoUri = config.mongoUrl
  ?? process.env.WORKFLOW_MONGODB_URI
  ?? process.env.MONGODB_URL  // Legacy fallback (optional)
  ?? 'mongodb://localhost:27017';
```

### Common Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `WORKFLOW_TARGET_WORLD` | Path to World module | `./dist/index.js` |
| `WORKFLOW_POSTGRES_URL` | PostgreSQL connection | `postgres://...` |
| `WORKFLOW_MONGODB_URI` | MongoDB connection | `mongodb://...` |
| `WORKFLOW_REDIS_URI` | Redis connection | `redis://...` |
| `WORKFLOW_MONGODB_CHANGE_STREAMS` | Enable/disable change streams | `true` or `false` |
| `WORKFLOW_DEBUG` | Enable debug logging to stderr | `1`, `redis-world`, `mongodb-world,turso-world` |

### Debug Logging

All worlds **must** implement configurable debug logging via `WORKFLOW_DEBUG`. Logs must be written to stderr (not stdout) to avoid interfering with CLI JSON parsing.

```bash
# Enable all debug output
WORKFLOW_DEBUG=1 pnpm test

# Enable specific worlds
WORKFLOW_DEBUG=redis-world pnpm test
WORKFLOW_DEBUG=mongodb-world,turso-world pnpm test
```

Available namespaces: `redis-world`, `mongodb-world`, `turso-world`, `starter-world`, `workbench`

**When building a new world**, create `src/utils.ts` with a debug logger:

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

export const debug = createDebugLogger('{backend}-world');
```

Then import and use in your implementation files:
```typescript
import { debug } from './utils.js';

debug('Creating world with config:', config);
debug('Queue processing started');
```

**IMPORTANT:** Never use `console.log` or `console.warn` - they corrupt CLI JSON output. Use the debug logger instead.

### Making Options Configurable

All configuration options should be settable via environment variables where practical:

```typescript
// Boolean options
const useFeature = config.useFeature
  ?? (process.env.WORKFLOW_MY_FEATURE !== undefined
    ? process.env.WORKFLOW_MY_FEATURE === 'true'
    : true);  // default value

// String options
const databaseName = config.databaseName
  ?? process.env.WORKFLOW_DATABASE_NAME
  ?? 'workflow';

// Number options
const timeout = config.timeout
  ?? (process.env.WORKFLOW_TIMEOUT
    ? parseInt(process.env.WORKFLOW_TIMEOUT, 10)
    : 5000);
```
