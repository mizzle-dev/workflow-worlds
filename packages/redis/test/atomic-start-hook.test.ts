/**
 * Atomic Start Hook Tests for Redis World
 *
 * Retention is left to real time: the World releases a retained hook by the
 * Redis server's clock (TIME and PEXPIREAT), which the suite's faked Date
 * does not move.
 */

import { afterAll } from 'vitest';
import { Redis } from 'ioredis';
import { atomicStartHookTests } from '@workflow-worlds/testing';
import { createWorld } from '../dist/index.js';
import { createStorage as createRedisStorage } from '../dist/storage.js';
import { createStorage } from './setup.js';

let secondClient: Redis | undefined;

afterAll(async () => {
  await secondClient?.quit();
});

/** A storage on its own connection, as the queued copy of a start would have. */
async function createSecondStorage() {
  secondClient = new Redis(process.env.WORKFLOW_REDIS_URI!, { maxRetriesPerRequest: null });
  secondClient.on('error', () => {});
  return createRedisStorage({ redis: secondClient, config: { keyPrefix: 'test-extended' } });
}

atomicStartHookTests({
  name: 'redis',
  createStorage,
  createSecondStorage,
  capabilities: () => createWorld().capabilities,
});
