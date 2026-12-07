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
  // Default: http://localhost:${PORT}
  baseUrl?: string;

  // Streamer settings
  streamMaxLen?: number;       // Max entries per stream (default: 10000)

  // Shared secret that authenticates queue deliveries (32+ characters)
  // Env: WORKFLOW_QUEUE_AUTH_SECRET
  queueAuthSecret?: string;
}
```

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `WORKFLOW_REDIS_URI` | Redis connection string | `redis://localhost:6379` |
| `WORKFLOW_QUEUE_AUTH_SECRET` | Shared secret that authenticates queue deliveries (see [Queue Authentication](#queue-authentication)) | Key stored in Redis |
| `PORT` | HTTP callback port for queue workers | `3000` |

## Queue Authentication

This World declares `queueAuthMode: 'loopback'`. The app's flow route (`/.well-known/workflow/v1/flow`) answers 401 to any delivery that does not carry the app's queue key in the `x-workflow-auth` header. A request from outside the app cannot start a run, fail a running one, or re-trigger a step.

Every process that sends or receives deliveries must use the same key. The World takes it from the first of these that is set:

1. `queueAuthSecret` in the `createWorld()` config.
2. The `WORKFLOW_QUEUE_AUTH_SECRET` environment variable.
3. A random key stored in Redis, at `{keyPrefix}:queue-auth-key`. The first process to need it stores it, and every other process on the same Redis and key prefix reads it.

The secret must be at least 32 characters. To make one, run `openssl rand -base64 32`.

**Workers in other processes or on other machines.** With the default, there is nothing to set: each process that connects to the same Redis with the same key prefix uses the same key. If you set `WORKFLOW_QUEUE_AUTH_SECRET`, set the same value on the app and on every worker. A worker with a different secret has its deliveries refused, and it marks each message failed after its retries run out.

**Rotating the key.** To rotate a stored key, delete it. The next process that needs a key stores a new one. A sender holding the old key is refused once, reloads, and retries. To rotate a secret, change it everywhere and restart.

Anyone who can read Redis can read the stored key. They can already change runs directly, so the key gives them no new access. Use `WORKFLOW_QUEUE_AUTH_SECRET` if you want the key kept out of Redis.

To turn the check off on a trusted network, set `WORKFLOW_QUEUE_AUTH=off` on the app. The runtime refuses this setting while dynamic workflows are enabled.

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

{prefix}:queue-auth-key            # String - stored queue auth key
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

Or configure programmatically:

```typescript
import { createWorld } from '@workflow-worlds/redis';

export default createWorld({
  redisUrl: process.env.REDIS_URL,
  keyPrefix: 'myapp',
});
```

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
