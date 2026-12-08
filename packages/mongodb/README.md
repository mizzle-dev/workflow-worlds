# MongoDB World

[![npm version](https://img.shields.io/npm/v/@workflow-worlds/mongodb.svg)](https://www.npmjs.com/package/@workflow-worlds/mongodb)
[![license](https://img.shields.io/npm/l/@workflow-worlds/mongodb.svg)](https://github.com/mizzle-dev/workflow-worlds/blob/main/LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)

A complete MongoDB-backed World implementation for the Workflow DevKit.

## Features

- **Storage**: Uses MongoDB collections for runs, steps, events, and hooks
- **Workflow 5 Contract**: Event-sourced transitions with positional event IDs
- **Queue**: Production-ready with persistent messages, exponential backoff, graceful shutdown
- **Streaming**: Real-time output via MongoDB change streams (with fallback to polling)
- **Production-ready**: Proper indexing, error handling, connection pooling, and lock management

## Installation

```bash
npm install @workflow-worlds/mongodb mongodb
# or
pnpm add @workflow-worlds/mongodb mongodb
```

## Usage

```typescript
import { createWorld } from '@workflow-worlds/mongodb';

// The world will connect to MongoDB when first used
const world = createWorld({
  mongoUrl: 'mongodb://localhost:27017',
  databaseName: 'workflow', // optional, defaults to 'workflow'
});
```

To use this World, set `WORKFLOW_TARGET_WORLD=@workflow-worlds/mongodb`, or pass the World to `setWorld()` from `workflow/runtime` at startup. On a long-running server, also call `await world.start()` to run the queue workers.

## Deploy to a serverless platform

On Vercel, Netlify, and other platforms that run your app as functions, do both of these steps.

### Register the World in code

The runtime loads the package named by `WORKFLOW_TARGET_WORLD` with a `require()` that bundlers don't follow. The build leaves `@workflow-worlds/mongodb` out of the deployed function, and the first workflow call fails with `Cannot find module '@workflow-worlds/mongodb'`. To include the package, import it at startup and pass the World to `setWorld()`. Keep `WORKFLOW_TARGET_WORLD=@workflow-worlds/mongodb` set for the build and at run time. If it is unset, the Next.js plugin sets it to `vercel` on Vercel and `local` elsewhere.

In Next.js, add `instrumentation.ts` next to your `app` directory:

```typescript
import { setWorld } from 'workflow/runtime';
import { createWorld } from '@workflow-worlds/mongodb';

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    setWorld(createWorld());
  }
}
```

In Nitro v3, add a plugin and list it in `plugins` in `nitro.config.ts`:

```typescript
import { definePlugin } from 'nitro';
import { setWorld } from 'workflow/runtime';
import { createWorld } from '@workflow-worlds/mongodb';

export default definePlugin(() => {
  setWorld(createWorld());
});
```

### Run the queue workers in a long-running process

In a function, the World only stores messages in `queue_messages`. The workers that deliver messages to `/.well-known/workflow/v1/flow` start when you call `world.start()`, and they stop when the process exits. A function exits after its request, so with no worker running, every run stays `pending`.

Run a worker on a host that keeps a process alive, such as a container or a VM. Set `WORKFLOW_MONGODB_URI` in both the deployed app and the worker, so that both use the same database. Set `baseUrl`, or `WORKFLOW_SERVICE_URL`, to the URL of your deployed app:

```typescript
import { createWorld } from '@workflow-worlds/mongodb';

const world = createWorld({ baseUrl: 'https://your-app.example.com' });
await world.start();
```

The worker calls the flow route over the public network, and the runtime does not authenticate those calls. [Protect the route](https://github.com/mizzle-dev/workflow-worlds#workflow-5-status) at the network edge, for example by allowing only the worker's IP address.

## Configuration

All configuration options can be set via code or environment variables. Environment variables follow the `WORKFLOW_` prefix convention.

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `WORKFLOW_MONGODB_URI` | MongoDB connection string | `mongodb://localhost:27017` |
| `WORKFLOW_MONGODB_DATABASE_NAME` | Database name | `workflow` |
| `WORKFLOW_MONGODB_CHANGE_STREAMS` | Enable change streams (`true`/`false`) | `true` |
| `WORKFLOW_SERVICE_URL` | Base URL for HTTP callbacks | `http://localhost:{PORT}` |
| `WORKFLOW_CONCURRENCY` | Max concurrent message processing | `20` |
| `WORKFLOW_QUEUE_AUTH_SECRET` | Shared secret that authenticates queue deliveries (see [Queue Authentication](#queue-authentication)) | Key stored in the database |

### Programmatic Configuration

```typescript
interface MongoDBWorldConfig {
  // MongoDB connection string
  // Env: WORKFLOW_MONGODB_URI
  mongoUrl?: string;

  // Database name to use
  // Env: WORKFLOW_MONGODB_DATABASE_NAME
  databaseName?: string;

  // Base URL for HTTP callbacks (queue)
  // Env: WORKFLOW_SERVICE_URL
  baseUrl?: string;

  // Maximum concurrent message processing
  // Env: WORKFLOW_CONCURRENCY
  concurrency?: number;

  // Whether to use MongoDB Change Streams for real-time updates
  // Env: WORKFLOW_MONGODB_CHANGE_STREAMS
  // Note: Requires MongoDB replica set
  useChangeStreams?: boolean;

  // Shared secret that authenticates queue deliveries (32+ characters)
  // Env: WORKFLOW_QUEUE_AUTH_SECRET
  queueAuthSecret?: string;
}
```

### Configuration Priority

All options follow the same priority order:

1. **Programmatic config** - passed to `createWorld()`
2. **Environment variable** - `WORKFLOW_*` prefixed
3. **Default value**

```typescript
// Example: config takes priority over env var
const world = createWorld({
  databaseName: 'my-app', // This wins over WORKFLOW_MONGODB_DATABASE_NAME
});
```

## Queue Authentication

This World declares `queueAuthMode: 'loopback'`. The app's flow route (`/.well-known/workflow/v1/flow`) answers 401 to any delivery that does not carry the app's queue key in the `x-workflow-auth` header. A request from outside the app cannot start a run, fail a running one, or re-trigger a step.

Every process that sends or receives deliveries must use the same key. The World takes it from the first of these that is set:

1. `queueAuthSecret` in the `createWorld()` config.
2. The `WORKFLOW_QUEUE_AUTH_SECRET` environment variable.
3. A random key stored in the `queue_auth` collection, in the document with `_id: 'queue-auth-key'`. The first process to need it stores it, and every other process on the same database reads it.

The secret must contain at least 32 non-whitespace characters. To make one, run `openssl rand -base64 32`.

**Workers in other processes or on other machines.** With the default, there is nothing to set: each process that connects to the same database uses the same key. If you set `WORKFLOW_QUEUE_AUTH_SECRET`, set the same value on the app and on every worker. A worker with a different secret has its deliveries refused, and it marks each message failed after a short retry limit (3 attempts). Use HTTPS for `WORKFLOW_SERVICE_URL` / `baseUrl` when workers connect over a network; outgoing deliveries reject HTTP redirects so `x-workflow-auth` is never forwarded.

**Rotating the key.** To rotate a stored key, delete it. Warm processes cache the stored key for at most 60 seconds before re-reading from storage, so an old key stops being accepted within 60 seconds (or immediately after restarting replicas). A sender holding the old key reloads on a refusal and retries. To rotate a secret, change it everywhere and restart.

Anyone who can read `queue_auth`—including a read-only database principal—can read the stored key and send authenticated queue deliveries. Use `WORKFLOW_QUEUE_AUTH_SECRET` if you want to keep the key out of the database.

Queue authentication in `@workflow/utils` is process-wide: the flow route accepts any key source registered in the same process, so keep one queue trust domain per process.

To turn the check off on a trusted network, set `WORKFLOW_QUEUE_AUTH=off` on the app. The runtime refuses this setting while dynamic workflows are enabled.

## Collections

The MongoDB World creates the following collections:

- `runs` - Workflow run records
- `steps` - Step execution records
- `events` - Event log for workflow replay
- `hooks` - Hook registrations for pausing workflows
- `stream_chunks` - Stream output chunks
- `stream_runs` - Run-to-stream mapping for `listStreamsByRunId`
- `queue_messages` - Persistent message queue with status tracking
- `queue_auth` - The stored queue auth key (see [Queue Authentication](#queue-authentication))

## Indexes

Proper indexes are created automatically on first use:

### Runs Collection
- `{ runId: 1 }` (unique)
- `{ workflowName: 1 }`
- `{ status: 1 }`
- `{ createdAt: -1 }`

### Steps Collection
- `{ runId: 1, stepId: 1 }` (unique)
- `{ stepId: 1 }`
- `{ runId: 1, createdAt: 1 }`

### Events Collection
- `{ eventId: 1 }` (unique)
- `{ runId: 1, eventId: 1 }`
- `{ correlationId: 1 }`

### Hooks Collection
- `{ hookId: 1 }` (unique)
- `{ token: 1 }` (unique)
- `{ runId: 1 }`

### Stream Chunks Collection
- `{ streamName: 1, chunkId: 1 }`
- `{ chunkId: 1 }` (unique)

### Stream Runs Collection
- `{ runId: 1 }`
- `{ runId: 1, streamName: 1 }` (unique)

### Queue Messages Collection
- `{ messageId: 1 }` (unique)
- `{ status: 1, scheduledFor: 1, createdAt: 1 }` (polling)
- `{ idempotencyKey: 1 }` (unique, partial - for deduplication)
- `{ status: 1, lockedUntil: 1 }` (partial on processing - for recovery)
- `{ updatedAt: 1 }` (TTL index - auto-deletes completed/failed after 7 days)

## Development

### Prerequisites

- Node.js 22+
- pnpm
- Docker (for running tests)

### Building

```bash
pnpm install
pnpm build
```

### Running Tests

The test suite uses Docker to spin up a MongoDB container:

```bash
# Make sure Docker is running
pnpm test
```

The tests will:
1. Start a MongoDB 7 container on port 27017
2. Run the full @workflow/world-testing test suite
3. Clean up the container when done

If you already have MongoDB running locally, the tests will use the existing instance.

## Key Patterns

### Production Queue

The queue implementation is production-ready with:

**Persistent Message Storage:**
```typescript
// Messages are stored in queue_messages collection
interface QueueMessage {
  messageId: string;
  queueName: string;
  payload: Buffer;           // Binary data via BSON
  status: 'pending' | 'processing' | 'completed' | 'failed';
  attempt: number;
  maxRetries: number;
  scheduledFor: Date;        // Supports delayed processing
  lockedUntil?: Date;        // Lock expiration
  lockToken?: string;        // Ownership verification
  idempotencyKey?: string;   // Deduplication
  lastError?: { message: string; status?: number; timestamp: Date };
}
```

**Atomic Idempotency:** Uses `findOneAndUpdate` with upsert (not check-then-insert):
```typescript
await messagesCollection.findOneAndUpdate(
  { idempotencyKey, createdAt: { $gt: cutoff } },
  { $setOnInsert: { /* new message */ }, $set: { updatedAt: now } },
  { upsert: true, returnDocument: 'after' }
);
```

**Lock Management:** Prevents duplicate processing with token verification:
```typescript
// Acquire: atomically set status + lockToken + lockedUntil
// Complete: verify lockToken still valid before marking done
// Recover: periodically reset stuck messages with expired locks
```

**Exponential Backoff:** Failures retry with increasing delays (1s → 60s max, with jitter).

**Graceful Shutdown:** Waits for in-flight messages before stopping, releases locks on timeout.

### Lazy Initialization

The World initializes MongoDB connections lazily on first use. This allows the `createWorld` function to return synchronously while deferring database connections until needed:

```typescript
const world = createWorld(config);
// MongoDB connection happens on first operation
await world.getDeploymentId();
```

## Upgrade Notes (0.3.0, Workflow 5)

- No manual migration script is required. On startup the World drops the old collection-wide unique `eventId` index and creates a unique `(runId, eventId)` index.
- Runs created by 0.2.x cannot be replayed: their event IDs are ULIDs, and the v5 runtime refuses them. Drain in-flight runs on 0.2.x before you upgrade. Old runs can still be listed, read and cancelled.

## Upgrade Notes (Workflow 4.1)

- No manual migration script is required for MongoDB.
- Required collections/indexes are created automatically on initialization.
- Legacy runs are supported with guarded compatibility behavior to prevent invalid state transitions.

### Change Streams for Real-Time Updates

When available, the streamer uses MongoDB change streams for real-time notifications:

```typescript
const changeStream = chunksCollection.watch();
changeStream.on('change', (change) => {
  if (change.operationType === 'insert') {
    // Emit real-time notification
    emitter.emit(`chunk:${streamName}`, chunk);
  }
});
```

## Error Handling

The implementation throws the Workflow 5 error classes from `@workflow/errors`, which the runtime recognizes by class:

- `WorkflowRunNotFoundError` and `HookNotFoundError` - The run or hook does not exist
- `EntityConflictError` - The entity already exists, or the event would change an entity in a terminal state
- `RunExpiredError` - `run_started` or `step_started` on a run that already finished
- `TooEarlyError` - `step_started` before the step's `retryAfter`
- `WorkflowWorldError` with `status` 400 or 404 - Invalid input, or a missing step, wait or event

## Production Considerations

1. **Connection Pooling**: MongoDB client is cached per connection string to share across multiple `createWorld()` calls

2. **Replica Sets**: For production, use a MongoDB replica set to enable change streams and high availability

   A standalone server has no transactions, so a hook create that races the end of its run is written first and removed afterwards. While the hook exists, another run that creates a hook with the same token can see it and record a `hook_conflict` whose `conflictingRunId` names the ended run, although that run's hook was then removed. The token itself is not leaked. In the review of [#51](https://github.com/mizzle-dev/workflow-worlds/pull/51), 106 of 200 races produced such a conflict. A replica set closes this window.

3. **Indexes**: All required indexes are created automatically, but monitor query performance

4. **Message Cleanup**: Completed/failed messages auto-delete after 7 days via TTL index (configurable)

5. **Stuck Message Recovery**: Messages with expired locks are automatically recovered on startup and every 60 seconds

6. **Graceful Shutdown**: Call `start()` to begin processing; the queue waits up to 30 seconds for in-flight messages during shutdown

7. **Monitoring**: Monitor MongoDB metrics (connections, operations, replication lag, queue_messages collection size)

## License

MIT
