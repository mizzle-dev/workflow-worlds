/**
 * Starter World Implementation
 *
 * This is a complete in-memory World implementation that passes all tests.
 * Use it as a starting point for building your custom World.
 *
 * To build your own World:
 * 1. Copy this starter to your project
 * 2. Run tests to verify everything works: `pnpm test`
 * 3. Incrementally replace each component with your real backend
 * 4. Keep running tests to ensure nothing breaks
 *
 * Each file has TODO markers showing where to swap in your implementation.
 */

import { mintedSpecVersion, type World } from '@workflow/world';
import { createQueue } from './queue.js';
import type { QueueConfig } from './queue.js';
import { createStorage } from './storage.js';
import { createStreamer } from './streamer.js';
import type { StreamerConfig } from './streamer.js';
import { debug } from './utils.js';

/**
 * Configuration for the starter world.
 *
 * TODO: Add your configuration options here.
 */
export interface StarterWorldConfig extends QueueConfig, StreamerConfig {
  // Add any shared configuration options
}

/**
 * Creates a starter World instance.
 *
 * This implementation stores everything in memory and uses setTimeout
 * for queue processing. It's suitable for:
 * - Development and testing
 * - Understanding the World interface
 * - Starting point for custom implementations
 *
 * For production, replace the implementations in:
 * - storage.ts - Use a real database (MongoDB, PostgreSQL, etc.)
 * - queue.ts - Use a real queue (BullMQ, Agenda, SQS, etc.)
 * - streamer.ts - Use real-time infrastructure (Redis Streams, etc.)
 */
export function createWorld(config: StarterWorldConfig = {}): World {
  debug('Creating world with config:', {
    baseUrl: config.baseUrl,
    concurrency: config.concurrency,
    hasQueueAuthSecret: config.queueAuthSecret !== undefined,
  });

  const { streams, purgeRunStreams } = createStreamer(config);
  const storage = createStorage({ purgeRunStreams });
  const { queue, start: startQueue, close: closeQueue } = createQueue(config);
  const capabilities = {
    inBandFence: true,
    maxConcurrency: true,
    rateLimits: true,
    hookRetention: { active: true },
    hookForceClaim: true,
    atomicStartHook: { active: true },
  } as const;

  debug('Initialization complete');

  return {
    specVersion: mintedSpecVersion(process.env, {
      inBandFence: capabilities.inBandFence,
      rateLimits: capabilities.rateLimits,
    }),
    capabilities,

    // Spread all storage methods
    ...storage,

    // Spread all queue methods
    ...queue,

    streams,

    /**
     * Starts the queue processor.
     *
     * Messages queued before start() is called are buffered.
     * Once start() is called:
     * - All buffered messages are processed
     * - Future messages are processed immediately
     *
     * This matches the behavior of production worlds like Redis/BullMQ
     * where workers must be started explicitly.
     */
    async start(): Promise<void> {
      await startQueue();
    },

    async close(): Promise<void> {
      await closeQueue();
    },
  };
}

// Default export for WORKFLOW_TARGET_WORLD environment variable
// When users set WORKFLOW_TARGET_WORLD=@myorg/world-custom,
// the runtime will import and call this function.
// IMPORTANT: Export the function itself, not the result of calling it.
export default createWorld;

// Re-export types for convenience
export { type QueueConfig } from './queue.js';
export { type StreamerConfig } from './streamer.js';
