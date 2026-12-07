# @workflow-worlds/redis

[![npm version](https://img.shields.io/npm/v/@workflow-worlds/redis.svg)](https://www.npmjs.com/package/@workflow-worlds/redis)
[![license](https://img.shields.io/npm/l/@workflow-worlds/redis.svg)](https://github.com/mizzle-dev/workflow-worlds/blob/main/LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)

A production-ready [World](https://github.com/vercel/workflow) implementation using Redis for storage, BullMQ for queue processing, and Redis Streams for real-time output.

## Features

- **Redis Storage** - Runs, steps, events, and hooks stored in Redis Hashes with Sorted Set indexes
- **Workflow 5 Contract** - Positional event IDs, committed atomically with the entity change by one Lua script
- **BullMQ Queues** - Production-grade job processing with native deduplication and retries
- **Redis Streams** - Real-time output streaming with Pub/Sub notifications
- **Connection Pooling** - Automatic client caching across multiple `createWorld()` calls
- **Lazy Initialization** - Components initialize on first use

## Installation

```bash
npm install @workflow-worlds/redis
# or
pnpm add @workflow-worlds/redis
```

## Requirements

- Node.js 22+
- Redis 6.2+ (for Streams and BullMQ compatibility)

**Redis Cluster and Dragonfly are not supported.** Each event is written by one Lua script that reads and writes keys it does not declare in `KEYS`. Redis Cluster cannot route such a script, and Dragonfly refuses it unless it runs with `--default_lua_flags=allow-undeclared-keys`.

## Quick Start

```typescript
import { createWorld } from '@workflow-worlds/redis';

const world = createWorld({
  redisUrl: 'redis://localhost:6379',
});

// Start queue workers (required for processing jobs)
await world.start();
```

## Configuration

```typescript
interface RedisWorldConfig {
  // Redis connection string
  // Default: process.env.WORKFLOW_REDIS_URI ?? 'redis://localhost:6379'
  redisUrl?: string;

  // Pre-existing ioredis client (if provided, redisUrl is ignored)
  client?: Redis;

  // Key prefix for all Redis keys
  // Default: 'workflow'
  keyPrefix?: string;

  // Queue settings
  concurrency?: number;        // Max concurrent jobs (default: 20)
  maxRetries?: number;         // Retry attempts (default: 3)
  idempotencyTtlMs?: number;   // Deduplication TTL (default: 60000)

  // Base URL for HTTP callbacks
  // Default: process.env.WORKFLOW_SERVICE_URL ?? http://localhost:${PORT}
  baseUrl?: string;

  // Streamer settings
  streamMaxLen?: number;       // Max entries per stream (default: 10000)
}
```

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `WORKFLOW_REDIS_URI` | Redis connection string | `redis://localhost:6379` |
| `WORKFLOW_SERVICE_URL` | Base URL for queue callbacks | `http://localhost:{PORT}` |
| `PORT` | HTTP callback port for queue workers | `3000` |

## Architecture

### Storage

Uses Redis data structures optimized for workflow patterns:

- **Runs**: Hash for document storage, Sorted Sets for indexing by status/workflow
- **Steps**: Hash with composite keys, indexed by run
- **Events**: Hash per run keyed by event ID, indexed by a Sorted Set scored by position. Each event's position is allocated by `INCR` in the same Lua script that stores it.
- **Hooks and waits**: Hashes indexed by run, deleted when the run reaches a terminal status

### Queue

Built on [BullMQ](https://docs.bullmq.io/) for reliable job processing:

- One queue, `__wkf_workflow`, delivered to `/.well-known/workflow/v1/flow`
- Native deduplication with configurable TTL
- Exponential backoff retries
- Graceful shutdown support

### Streamer

Uses Redis Streams for ordered, persistent chunk delivery:

- XADD/XREAD for chunk storage and retrieval
- Pub/Sub for real-time notifications
- Base64 encoding for binary data support

## Redis Key Structure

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

## Upgrade Notes (0.3.0, Workflow 5)

- No manual migration script is required for Redis. New keys are created on demand.
- Events move to the `ev:*` keys. Events written by 0.2.x stay readable from `{prefix}:events:{runId}`.
- Runs created by 0.2.x cannot be replayed: their event IDs are ULIDs, and the v5 runtime refuses them. Drain in-flight runs on 0.2.x before you upgrade. Old runs can still be listed, read and cancelled.

## Usage with Workflow DevKit

Set the `WORKFLOW_TARGET_WORLD` environment variable to use this World:

```bash
WORKFLOW_TARGET_WORLD=@workflow-worlds/redis pnpm dev
```

To configure the World in code, pass it to `setWorld()` at startup. [Deploy to a serverless platform](#deploy-to-a-serverless-platform) shows where to call it. On a long-running server, also call `await world.start()` to run the queue workers.

```typescript
import { setWorld } from 'workflow/runtime';
import { createWorld } from '@workflow-worlds/redis';

setWorld(
  createWorld({
    redisUrl: process.env.REDIS_URL,
    keyPrefix: 'myapp',
  })
);
```

## Deploy to a serverless platform

On Vercel, Netlify, and other platforms that run your app as functions, do both of these steps.

### Register the World in code

The runtime loads the package named by `WORKFLOW_TARGET_WORLD` with a `require()` that bundlers don't follow. The build leaves `@workflow-worlds/redis` out of the deployed function, and the first workflow call fails with `Cannot find module '@workflow-worlds/redis'`. To include the package, import it at startup and pass the World to `setWorld()`. Keep `WORKFLOW_TARGET_WORLD=@workflow-worlds/redis` set for the build and at run time. If it is unset, the Next.js plugin sets it to `vercel` on Vercel and `local` elsewhere.

In Next.js, add `instrumentation.ts` next to your `app` directory:

```typescript
import { setWorld } from 'workflow/runtime';
import { createWorld } from '@workflow-worlds/redis';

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
import { createWorld } from '@workflow-worlds/redis';

export default definePlugin(() => {
  setWorld(createWorld());
});
```

### Run the queue workers in a long-running process

In a function, the World only adds jobs to the queue. The BullMQ workers that deliver jobs to `/.well-known/workflow/v1/flow` start when you call `world.start()`, and they stop when the process exits. A function exits after its request, so with no worker running, every run stays `pending`.

Run a worker on a host that keeps a process alive, such as a container or a VM. Set `WORKFLOW_REDIS_URI` in both the deployed app and the worker, so that both use the same database. Set `baseUrl`, or `WORKFLOW_SERVICE_URL`, to the URL of your deployed app:

```typescript
import { createWorld } from '@workflow-worlds/redis';

const world = createWorld({ baseUrl: 'https://your-app.example.com' });
await world.start();
```

The worker calls the flow route over the public network, and the runtime does not authenticate those calls. [Protect the route](https://github.com/mizzle-dev/workflow-worlds#workflow-5-status) at the network edge, for example by allowing only the worker's IP address.

## Testing

The package includes a full test suite using [Testcontainers](https://testcontainers.com/):

```bash
pnpm test
```

Tests run against a real Redis instance in Docker, validating:
- Basic workflow execution
- Idempotency with 110 concurrent steps
- Hook/resume mechanism
- Error handling and retries
- Binary data (null bytes)

## License

MIT
