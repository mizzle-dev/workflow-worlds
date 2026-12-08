# @workflow-worlds/starter

[![npm version](https://img.shields.io/npm/v/@workflow-worlds/starter.svg)](https://www.npmjs.com/package/@workflow-worlds/starter)
[![license](https://img.shields.io/npm/l/@workflow-worlds/starter.svg)](https://github.com/mizzle-dev/workflow-worlds/blob/main/LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)

A complete in-memory [World](https://github.com/vercel/workflow) implementation that serves as a starting point for building custom Worlds.

## Features

- **In-Memory Storage** - Runs, steps, events, and hooks stored in Maps
- **Workflow 5 Contract** - Event-sourced transitions via `storage.events.create(...)`
- **Legacy Run Compatibility** - Safe handling for pre-event-sourced runs
- **setTimeout Queue** - Simple queue processing via HTTP callbacks
- **In-Memory Streamer** - Real-time output streaming with event emitters
- **Full Test Coverage** - Passes all `@workflow/world-testing` suites
- **Well-Documented** - TODO markers show where to add your implementation

## Installation

```bash
npm install @workflow-worlds/starter
# or
pnpm add @workflow-worlds/starter
```

## Workflow 5 Notes

- New writes should be implemented in `storage.events.create(...)`.
- `storage.runs`, `storage.steps`, and `storage.hooks` should primarily provide read/list access for runtime use.
- Event IDs are positions: `slotToEventId(n)` from `@workflow/world`. Allocate the position in the same atomic write that stores the event.
- Streams live under `world.streams.*`, with the run ID first. Implement `streams.list(runId)` in your backend adaptation.
- Keep legacy-run behavior explicitly tested if you support upgrades from older data.

## Quick Start

```typescript
import { createWorld } from '@workflow-worlds/starter';

const world = createWorld();

// Start queue processing
await world.start();
```

## Building Your Own World

The starter is designed to be copied and modified:

### 1. Copy the starter

```bash
cp -r packages/starter my-world
cd my-world
```

### 2. Update package.json

```json
{
  "name": "@myorg/world-custom",
  "description": "My custom World implementation"
}
```

### 3. Verify tests pass

```bash
pnpm install
pnpm build
pnpm test
```

### 4. Replace implementations

Each component has TODO markers showing where to add your backend:

| File | Replace With |
|------|--------------|
| `src/storage.ts` | Database (MongoDB, PostgreSQL, etc.) |
| `src/queue.ts` | Job queue (BullMQ, SQS, etc.) |
| `src/streamer.ts` | Streaming (Redis Streams, WebSockets, etc.) |

### 5. Test incrementally

Run tests after each change to catch issues early:

```bash
pnpm test
```

## Project Structure

```
src/
├── index.ts      # World factory and exports
├── storage.ts    # Storage implementation (runs, steps, events, hooks)
├── queue.ts      # Queue implementation with HTTP callbacks
├── streamer.ts   # Output streaming implementation
└── utils.ts      # Shared utilities (ID generation, cloning)
```

## Configuration

```typescript
interface StarterWorldConfig {
  // Base URL for HTTP callbacks
  // Default: http://localhost:${PORT}
  baseUrl?: string;

  // Port for HTTP callbacks
  // Default: process.env.PORT ?? 3000
  port?: number;

  // Shared secret that authenticates queue deliveries (32+ characters)
  // Env: WORKFLOW_QUEUE_AUTH_SECRET
  queueAuthSecret?: string;
}
```

## Queue Authentication

The starter declares `queueAuthMode: 'loopback'`. The app's flow route (`/.well-known/workflow/v1/flow`) answers 401 to any delivery that does not carry the app's queue key in the `x-workflow-auth` header.

The key comes from `queueAuthSecret` in the config, then from the `WORKFLOW_QUEUE_AUTH_SECRET` environment variable (at least 32 non-whitespace characters). If neither is set, the starter generates a key and keeps it in memory. That works because its queue delivers only from the app's own process.

Queue authentication in `@workflow/utils` is process-wide: the flow route accepts any queue auth key source registered in the process, so keep one queue trust domain per process. Outgoing deliveries reject HTTP redirects (`redirect: 'error'`) so `x-workflow-auth` is never forwarded; use HTTPS when workers connect over a network.

When you replace the queue with a backend that workers in other processes use, store the generated key in that backend. Change the `store` callback passed to `createQueueAuth()` in `src/queue.ts`. The callback must return the key already stored, or store its candidate when there is none, so every process gets the same key. The Turso, MongoDB and Redis Worlds show this for a table, a collection and a key.

## Usage with Workflow DevKit

Set the `WORKFLOW_TARGET_WORLD` environment variable:

```bash
WORKFLOW_TARGET_WORLD=@workflow-worlds/starter pnpm dev
```

Or export the factory function:

```typescript
// world.ts
import { createWorld } from '@workflow-worlds/starter';

export default createWorld;
```

## Test Suites

The starter passes all five test suites from `@workflow/world-testing`:

| Suite | Description | Duration |
|-------|-------------|----------|
| addition | Basic workflow execution | ~12s |
| idempotency | State reconstruction with 110 steps | ~30s |
| hooks | Hook/resume mechanism | ~15s |
| errors | Retry semantics | ~30s |
| nullByte | Binary data handling | ~5s |

Run tests:

```bash
pnpm test
```

## Important Patterns

### Deep Cloning

The starter uses `structuredClone()` for all returned objects to prevent mutation issues:

```typescript
// storage.ts
return deepClone(run);  // Not the original object
```

### Queue Buffering

Messages queued before `start()` are buffered and processed once started:

```typescript
const world = createWorld();
await world.queue(...);  // Buffered
await world.start();     // Now processed
```

### ID Generation

Run IDs are monotonic ULIDs with a prefix. Step, hook and wait IDs are the `correlationId` the runtime sends on the event. Event IDs are positions in the run's log, not ULIDs:

```typescript
import { slotToEventId } from '@workflow/world';

const runId = `wrun_${generateUlid()}`;
const eventId = slotToEventId(1); // the run's first event
```

## License

MIT
