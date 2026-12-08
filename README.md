# workflow-worlds

Custom World implementations for the [Workflow DevKit](https://github.com/vercel/workflow).

## Workflow 5 Status

This repository targets the Workflow 5 world contract (`@workflow/world@5.x`, `workflow@5.x`).

- Event IDs are positions in their run's log (`evnt_` + a zero-padded, 1-based slot), allocated by the write that appends the event.
- Worlds declare their protocol version with `mintedSpecVersion()` from `@workflow/world`. They create spec 8 runs: none implements the in-band writer fence that spec 9 runs need, so `WORKFLOW_SPEC_VERSION=9` is ignored with a warning.
- Each declares `queueAuthMode: 'loopback'`, so the runtime refuses a delivery to the flow route that does not carry the app's queue key. Every process shares the key through the World's database, or through `WORKFLOW_QUEUE_AUTH_SECRET` when it is set. See each World's README.
- Streams live under `world.streams.*`, with the run ID first.
- Runs created by a 4.x World cannot be replayed by these versions. Drain in-flight runs on the old version before upgrading a World that serves every run from one deployment.
- Turso requires running migrations before use and after upgrades (`pnpm exec workflow-turso-setup`).
- The Redis World runs a Lua script that reads and writes keys it does not declare in `KEYS`. Redis Cluster and Dragonfly (unless started with `--default_lua_flags=allow-undeclared-keys`) are not supported.

See the upstream [Upgrading a World to v5](https://workflow-sdk.dev/worlds/upgrading-to-v5) guide. The guides in [docs/](./docs/) were written for Workflow 4.1; where they disagree with it, the upstream guide is current.

## What is a World?

A World provides the infrastructure layer for Workflow DevKit, handling:
- **Storage**: Persisting workflow runs, steps, events, and hooks
- **Queue**: Message passing for async execution
- **Streamer**: Real-time output streaming

## Quick Start

### Using the Starter Template

1. Copy the starter package:
   ```bash
   cp -r packages/starter my-world
   cd my-world
   ```

2. Update `package.json` with your package name

3. Install dependencies and verify tests pass:
   ```bash
   pnpm install
   pnpm build
   pnpm test
   ```

4. Replace the in-memory implementations with your backend

## Packages

| Package | Description | Status |
|---------|-------------|--------|
| [@workflow-worlds/starter](./packages/starter) | In-memory World template for building custom implementations | ✅ Ready |
| [@workflow-worlds/mongodb](./packages/mongodb) | MongoDB World using native driver | ✅ Ready |
| [@workflow-worlds/redis](./packages/redis) | Redis World using BullMQ for queues, Redis Streams for output | ✅ Ready |
| [@workflow-worlds/turso](./packages/turso) | Turso/libSQL World for embedded or remote SQLite databases | ✅ Ready |

To deploy the MongoDB, Redis, or Turso World to Vercel, Netlify, or another platform that runs your app as functions, follow the "Deploy to a serverless platform" section in that package's README. The deployed function needs the World registered in code, and the queue needs a separate long-running worker.

## Documentation

- [Introduction](./docs/01-introduction.md) - What is a World and why it exists
- [Interface Reference](./docs/02-interface-reference.md) - Complete API documentation
- [Implementation Guide](./docs/03-implementation-guide.md) - Step-by-step tutorial
- [Patterns & Practices](./docs/04-patterns-and-practices.md) - Key patterns and gotchas
- [Testing](./docs/05-testing.md) - Running the test suite
- [Production Checklist](./docs/06-production-checklist.md) - Production readiness
- [Release Guide](./docs/releases.md) - Stable and beta release workflows
- [Workflow 4.1 Migration Guide](./docs/07-workflow-4.1-migration.md) - Safe upgrade and legacy-run strategy

## AI/LLM Resources

This repository is optimized for AI-assisted development:

- [CLAUDE.md](./CLAUDE.md) - Quick reference for AI agents
- [llm/AGENTS.md](./llm/AGENTS.md) - Detailed agent instructions
- [llm/PROMPTS.md](./llm/PROMPTS.md) - Ready-to-use prompts
- [llm/world-builder-agent.md](./llm/world-builder-agent.md) - Comprehensive guide

## Development

```bash
# Install dependencies
pnpm install

# Build all packages
pnpm build

# Run tests
pnpm test
```

## License

MIT
