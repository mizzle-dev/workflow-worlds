# Turso World

[![npm version](https://img.shields.io/npm/v/@workflow-worlds/turso.svg)](https://www.npmjs.com/package/@workflow-worlds/turso)
[![license](https://img.shields.io/npm/l/@workflow-worlds/turso.svg)](https://github.com/mizzle-dev/workflow-worlds/blob/main/LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)

A complete Turso/libSQL-backed World implementation for the Workflow DevKit.

## Features

- **Storage**: Uses SQL tables for runs, steps, events, and hooks
- **Workflow 5 Contract**: Event-sourced transitions with positional event IDs
- **Queue**: Polling-based with persistent messages, exponential backoff, graceful shutdown
- **Streaming**: Real-time output via EventEmitter (single-process)
- **Embedded or Remote**: Supports local SQLite files or remote Turso databases

## Installation

```bash
npm install @workflow-worlds/turso @libsql/client
# or
pnpm add @workflow-worlds/turso @libsql/client
```

## Setup

Before using the Turso World, you must run the database setup command to create the schema:

```bash
# Set environment variables (or use .env file)
export WORKFLOW_TURSO_DATABASE_URL=libsql://your-database.turso.io
export WORKFLOW_TURSO_AUTH_TOKEN=your-auth-token

# Run setup
pnpm exec workflow-turso-setup
```

For local development with a file-based database:

```bash
# Uses file:workflow.db by default
pnpm exec workflow-turso-setup
```

The setup command uses Drizzle migrations and is safe to run multiple times - it only applies pending migrations.

If you are upgrading from a pre-4.1 release, run setup before restarting workers so new tables are present.

## Usage

```typescript
import { createWorld } from '@workflow-worlds/turso';

// Local embedded database
const world = createWorld({
  databaseUrl: 'file:workflow.db',
});

// Remote Turso database
const world = createWorld({
  databaseUrl: 'libsql://your-database.turso.io',
  authToken: 'your-auth-token',
});
```

To use this World, set `WORKFLOW_TARGET_WORLD=@workflow-worlds/turso`, or pass the World to `setWorld()` from `workflow/runtime` at startup. On a long-running server, also call `await world.start()` to run the queue workers.

## Deploy to a serverless platform

On Vercel, Netlify, and other platforms that run your app as functions, use a remote `libsql://` database and do both of these steps. A `file:` database lives on one machine, so your functions and your worker can't share it. Run `workflow-turso-setup` against the remote database before you deploy.

### Register the World in code

The runtime loads the package named by `WORKFLOW_TARGET_WORLD` with a `require()` that bundlers don't follow. The build leaves `@workflow-worlds/turso` out of the deployed function, and the first workflow call fails with `Cannot find module '@workflow-worlds/turso'`. To include the package, import it at startup and pass the World to `setWorld()`. Keep `WORKFLOW_TARGET_WORLD=@workflow-worlds/turso` set for the build and at run time. If it is unset, the Next.js plugin sets it to `vercel` on Vercel and `local` elsewhere.

In Next.js, add `instrumentation.ts` next to your `app` directory:

```typescript
import { setWorld } from 'workflow/runtime';
import { createWorld } from '@workflow-worlds/turso';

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
import { createWorld } from '@workflow-worlds/turso';

export default definePlugin(() => {
  setWorld(createWorld());
});
```

### Run the queue workers in a long-running process

In a function, the World only stores messages in `queue_messages`. The workers that deliver messages to `/.well-known/workflow/v1/flow` start when you call `world.start()`, and they stop when the process exits. A function exits after its request, so with no worker running, every run stays `pending`.

Run a worker on a host that keeps a process alive, such as a container or a VM. Set `WORKFLOW_TURSO_DATABASE_URL` and `WORKFLOW_TURSO_AUTH_TOKEN` in both the deployed app and the worker, so that both use the same database. Set `baseUrl`, or `WORKFLOW_SERVICE_URL`, to the URL of your deployed app:

```typescript
import { createWorld } from '@workflow-worlds/turso';

const world = createWorld({ baseUrl: 'https://your-app.example.com' });
await world.start();
```

The worker calls the flow route over the public network, and the runtime does not authenticate those calls. [Protect the route](https://github.com/mizzle-dev/workflow-worlds#workflow-5-status) at the network edge, for example by allowing only the worker's IP address.

## Configuration

All configuration options can be set via code or environment variables. Environment variables follow the `WORKFLOW_` prefix convention.

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `WORKFLOW_TURSO_DATABASE_URL` | Database URL (`file:...` or `libsql://...`) | `file:workflow.db` |
| `WORKFLOW_TURSO_AUTH_TOKEN` | Auth token for remote Turso databases | - |
| `WORKFLOW_SERVICE_URL` | Base URL for HTTP callbacks | `http://localhost:{PORT}` |
| `WORKFLOW_CONCURRENCY` | Max concurrent message processing | `20` |
| `WORKFLOW_QUEUE_AUTH_SECRET` | Shared secret that authenticates queue deliveries (see [Queue Authentication](#queue-authentication)) | Key stored in the database |

### Programmatic Configuration

```typescript
interface TursoWorldConfig {
  // Database URL (libsql://... for remote, file:... for local)
  // Env: WORKFLOW_TURSO_DATABASE_URL
  databaseUrl?: string;

  // Auth token for remote Turso databases
  // Env: WORKFLOW_TURSO_AUTH_TOKEN
  authToken?: string;

  // Base URL for HTTP callbacks (queue)
  // Env: WORKFLOW_SERVICE_URL
  baseUrl?: string;

  // Maximum concurrent message processing
  // Env: WORKFLOW_CONCURRENCY
  concurrency?: number;

  // Idempotency TTL in milliseconds
  // Default: 5000 (5 seconds)
  idempotencyTtlMs?: number;

  // Maximum retry attempts for queue messages
  // Default: 3
  maxRetries?: number;

  // Polling interval in milliseconds
  // Default: 100
  pollIntervalMs?: number;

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
  databaseUrl: 'file:my-app.db', // This wins over WORKFLOW_TURSO_DATABASE_URL
});
```

## Queue Authentication

This World declares `queueAuthMode: 'loopback'`. The app's flow route (`/.well-known/workflow/v1/flow`) answers 401 to any delivery that does not carry the app's queue key in the `x-workflow-auth` header. A request from outside the app cannot start a run, fail a running one, or re-trigger a step.

Every process that sends or receives deliveries must use the same key. The World takes it from the first of these that is set:

1. `queueAuthSecret` in the `createWorld()` config.
2. The `WORKFLOW_QUEUE_AUTH_SECRET` environment variable.
3. A random key stored in the `workflow_queue_auth` table. The World creates this table on first use, not the setup command, so the database user needs permission to create it. The first process to need it stores it, and every other process on the same database reads it.

The secret must contain at least 32 non-whitespace characters. To make one, run `openssl rand -base64 32`.

**Workers in other processes or on other machines.** With the default, there is nothing to set: each process that connects to the same database uses the same key. If you set `WORKFLOW_QUEUE_AUTH_SECRET`, set the same value on the app and on every worker. A worker with a different secret has its deliveries refused, and it marks each message failed after a short retry limit (3 attempts). Use HTTPS for `WORKFLOW_SERVICE_URL` / `baseUrl` when workers connect over a network; outgoing deliveries reject HTTP redirects so `x-workflow-auth` is never forwarded.

**Rotating the key.** To rotate a stored key, delete it. Warm processes cache the stored key for at most 60 seconds before re-reading from storage, so an old key stops being accepted within 60 seconds (or immediately after restarting replicas). A sender holding the old key reloads on a refusal and retries. To rotate a secret, change it everywhere and restart.

Anyone who can read `workflow_queue_auth`—including a read-only database principal—can read the stored key and send authenticated queue deliveries. Use `WORKFLOW_QUEUE_AUTH_SECRET` if you want to keep the key out of the database.

Queue authentication in `@workflow/utils` is process-wide: the flow route accepts any key source registered in the same process, so keep one queue trust domain per process.

To turn the check off on a trusted network, set `WORKFLOW_QUEUE_AUTH=off` on the app. The runtime refuses this setting while dynamic workflows are enabled.

## Database Schema

The Turso World creates the following tables:

### workflow_runs
Stores workflow run records with status, input/output, and timestamps.

### workflow_steps
Stores step execution records linked to runs.

### workflow_events
Event log for workflow replay, ordered by event ID.

### workflow_hooks
Hook registrations for pausing and resuming workflows.

### queue_messages
Persistent message queue with status tracking, retry counts, and scheduling.

### stream_chunks
Stream output chunks stored as binary blobs.

### workflow_run_versions
Per-run spec version tracking used for legacy compatibility routing.

### stream_runs
Run-to-stream mapping used by `listStreamsByRunId`.

### workflow_queue_auth
The stored queue auth key (see [Queue Authentication](#queue-authentication)). Created on first use.

## Development

### Prerequisites

- Node.js 22+
- pnpm

### Building

```bash
pnpm install
pnpm build
```

### Running Tests

```bash
pnpm test
```

The tests use a local file-based SQLite database with automatic migration setup.

## Key Patterns

### Polling-Based Queue

The queue uses database polling for message processing:

```typescript
// Messages stored immediately
await world.queue(queueName, message);

// Processing starts only when start() is called
await world.start();

// Without start(), messages are stored but not processed
```

**Key features:**
- **Persistent Storage**: Messages survive restarts
- **TTL-Based Idempotency**: 5-second window to catch network retries
- **Exponential Backoff**: Failures retry with increasing delays (1s -> 60s max)
- **Graceful Shutdown**: Waits for in-flight messages before stopping
- **Atomic Claiming**: Uses write transactions to prevent race conditions

### Lazy Initialization

The World initializes database connections lazily on first use:

```typescript
const world = createWorld(config);
// Database connection happens on first operation
await world.getDeploymentId();
```

### Connection Caching

Database clients are cached per URL to share connections across multiple `createWorld()` calls:

```typescript
// Both worlds share the same connection
const world1 = createWorld({ databaseUrl: 'file:app.db' });
const world2 = createWorld({ databaseUrl: 'file:app.db' });
```

### Real-Time Streaming

Uses EventEmitter for single-process real-time notifications:

```typescript
// Write chunk - emits event immediately
await world.streams.write(runId, 'output', chunk);

// Read stream - receives chunks via EventEmitter
const stream = await world.streams.get(runId, 'output');
```

For multi-process deployments, consider using an external pub/sub system.

## Error Handling

The implementation throws the Workflow 5 error classes from `@workflow/errors`, which the runtime recognizes by class:

- `WorkflowRunNotFoundError` and `HookNotFoundError` - The run or hook does not exist
- `EntityConflictError` - The entity already exists, or the event would change an entity in a terminal state
- `RunExpiredError` - `run_started` or `step_started` on a run that already finished
- `TooEarlyError` - `step_started` before the step's `retryAfter`
- `WorkflowWorldError` with `status` 400 or 404 - Invalid input, or a missing step, wait or event

## Production Considerations

1. **Remote Turso**: For production, use a remote Turso database for durability and replication

2. **Connection Pooling**: libSQL client is cached per database URL

3. **Single-Process Streaming**: The EventEmitter-based streamer works for single-process deployments; for multi-process, add external pub/sub

4. **Schema Migrations**: Run `pnpm exec workflow-turso-setup` before first use and after package upgrades to apply any new migrations

5. **Graceful Shutdown**: The queue waits up to 30 seconds for in-flight messages during shutdown

6. **Monitoring**: Monitor polling performance and queue_messages table growth

7. **SQLite Concurrency**: WAL (Write-Ahead Logging) mode is enabled automatically for better concurrent access. A 5-second busy timeout is configured to handle lock contention gracefully

## Upgrade Notes (spec 9 in-band fence)

- Run `pnpm exec workflow-turso-setup` before you start this version. It applies migration `0005`, which adds the events' `seq_in_band` column, the fence's tripwire table and the queue's delivery counts. Without `0005` every event write fails with `no such column: seq_in_band`. Runs and queued messages written before the upgrade carry over.

## Upgrade Notes (run retention)

- Run `pnpm exec workflow-turso-setup` before you start this version. It applies migration `0004`, which adds the runs' `expired_at` column. Without it, a run started with `experimental_retention: 0` fails its purge with `no such column: expired_at` when it finishes. Other runs are unaffected.

## Upgrade Notes (0.3.0, Workflow 5)

- Run `pnpm exec workflow-turso-setup` before you start 0.3.0. It applies migration `0003`. The World does not migrate on startup, and without `0003` every event write fails with `no such column: spec_version`.
- Runs created by 0.2.x cannot be replayed: their event IDs are ULIDs, and the v5 runtime refuses them. Drain in-flight runs on 0.2.x before you upgrade. Old runs can still be listed, read and cancelled.

## Upgrade Notes (Workflow 4.1)

- Turso now relies on schema migrations for new compatibility tables.
- Ensure `workflow-turso-setup` runs as part of deployment before traffic is shifted.

## License

MIT
