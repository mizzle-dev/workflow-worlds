# MongoDB World

MongoDB-backed World implementation for the Workflow DevKit.

## Commands

```bash
pnpm build          # Build TypeScript
pnpm test           # Run tests (requires Docker)
pnpm test:only      # Run tests without rebuilding
pnpm typecheck      # Type check only
```

## Environment Variables

All options are configurable via `WORKFLOW_` prefixed environment variables:

| Variable | Description | Default |
|----------|-------------|---------|
| `WORKFLOW_MONGODB_URI` | MongoDB connection string | `mongodb://localhost:27017` |
| `WORKFLOW_MONGODB_DATABASE_NAME` | Database name | `workflow` |
| `WORKFLOW_MONGODB_CHANGE_STREAMS` | Enable change streams | `true` |
| `WORKFLOW_SERVICE_URL` | Base URL for HTTP callbacks | `http://localhost:{PORT}` |
| `WORKFLOW_CONCURRENCY` | Max concurrent message processing | `20` |

## Architecture

```
src/
├── index.ts      # Main entry, createWorld factory, client caching
├── storage.ts    # Runs, steps, events, hooks collections
├── queue.ts      # Production queue with persistence, locks, backoff
└── streamer.ts   # Change streams for real-time output
```

### Queue Architecture

The queue is production-ready with these components:

```
Message Flow:
queue() → insert to queue_messages (pending)
       → watcher detects new message
       → acquireLock() sets status=processing, lockToken, lockedUntil
       → processMessage() makes HTTP callback
       → completeMessage() or failMessage() (verifies lockToken)

Recovery:
start() → recoverStuckMessages() (reset expired locks)
       → setInterval for periodic recovery (60s)

Shutdown:
close() → stop watcher
       → wait for in-flight (30s timeout)
       → release locks for remaining messages
```

**Key patterns:**
- Atomic idempotency via `findOneAndUpdate` with upsert
- Lock tokens prevent duplicate processing after lock expiry
- Exponential backoff (1s → 60s) with jitter for retries
- 503 with `timeoutSeconds` rescheduled without incrementing attempt
- Dual-mode watcher: Change Streams (replica set) or polling fallback

## Key Implementation Details

### MongoDB-Specific Patterns

1. **Null to Undefined Conversion**: MongoDB stores `undefined` as `null`. Use `cleanMongoDoc()` to convert back.

2. **Unique Indexes Settle Races**: A duplicate key error (code 11000) on `steps`, `hooks` or `waits` means the entity already exists, so throw `EntityConflictError`. On `events`, the unique `(runId, eventId)` index arbitrates positions: the loser re-reads the highest position and takes the next one.

3. **Change Streams**: Requires MongoDB replica set. Falls back gracefully to in-process events.

4. **Queue Idempotency Window**: `queue()` deduplicates an idempotency key for 60 seconds with an upsert filtered on `createdAt`. A separate TTL index deletes completed and failed messages after the retention period.

5. **Standalone Servers Undo Writes by Hand**: Without transactions, a run-scoped write commits first, and `ensureRunAlive` undoes it if the run has ended. An undo must reverse only its own write, because another delivery can write the same entity in between. One visible gap remains. When a hook create races the end of its run, another run using the same token can briefly see the losing hook and record a `hook_conflict` whose `conflictingRunId` names the ended run, although that run's hook was then removed (106 of 200 races in the review of #51). The token is not leaked. Use a replica set to close the window.

### Collections

- `runs` - Workflow run records
- `steps` - Step execution records
- `events` - Event log for replay
- `hooks` - Hook registrations
- `waits` - Wait records, so a duplicate `wait_completed` is refused
- `stream_chunks` - Stream output
- `stream_runs` - Stream names per run
- `queue_messages` - Persistent message queue (status, locks, retries)

### Testing

Tests use `@testcontainers/mongodb` to spin up MongoDB 7:

```typescript
const container = await new MongoDBContainer('mongo:7').start();
process.env.WORKFLOW_MONGODB_URI = container.getConnectionString() + '?directConnection=true';
```

## Common Issues

| Issue | Solution |
|-------|----------|
| `expected undefined, received null` | Ensure `cleanMongoDoc()` is called on all returned documents |
| Duplicate key error on steps | Expected on a race. Throw `EntityConflictError` |
| Change stream errors | Set `WORKFLOW_MONGODB_CHANGE_STREAMS=false` or use replica set |
| Connection issues in tests | Ensure Docker/OrbStack is running |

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
