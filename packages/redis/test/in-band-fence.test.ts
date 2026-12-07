/**
 * Spec 9 In-Band Fence Conformance & Contract Tests for Redis World
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll } from 'vitest';
import { Redis } from 'ioredis';
import { IN_BAND_SEQ_AT_RUN_CREATION, type Storage } from '@workflow/world';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import {
  fenceFirstTests,
  snapshotOrderTests,
  spec9EventRulesTests,
  spec9QueueTests,
} from '@workflow-worlds/testing';
import { createWorld } from '../dist/index.js';
import { createStorage as createRedisStorage } from '../dist/storage.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let clientA: Redis | undefined;
let clientB: Redis | undefined;
let storageA: Storage | undefined;
let storageB: Storage | undefined;
const fencePrefix = `test-fence-${Date.now()}`;

async function waitForRedisReady(client: Redis, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await client.ping();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Redis did not become ready within ${timeoutMs}ms`);
}

function makeClient(): Redis {
  const client = new Redis(process.env.WORKFLOW_REDIS_URI!, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
  client.on('error', () => {});
  return client;
}

beforeAll(async () => {
  clientA = makeClient();
  clientB = makeClient();
  await Promise.all([waitForRedisReady(clientA), waitForRedisReady(clientB)]);
  ({ storage: storageA } = await createRedisStorage({
    redis: clientA,
    config: { keyPrefix: fencePrefix },
  }));
  ({ storage: storageB } = await createRedisStorage({
    redis: clientB,
    config: { keyPrefix: fencePrefix },
  }));
});

afterAll(async () => {
  await Promise.all([clientA?.quit(), clientB?.quit()]);
  clientA = undefined;
  clientB = undefined;
  storageA = undefined;
  storageB = undefined;
});

inBandFenceConformance({
  name: 'redis',
  events: () => storageA!.events,
  secondEvents: () => storageB!.events,
  capabilities: () => createWorld({ client: clientA }).capabilities,
  newRunId: () => null,
  atRunCreation: IN_BAND_SEQ_AT_RUN_CREATION,
});

let suiteIndex = 0;
const storageFactory = async () => {
  const { storage } = await createRedisStorage({
    redis: clientA!,
    config: { keyPrefix: `test-spec9-${Date.now()}-${suiteIndex++}` },
  });
  return { storage };
};

fenceFirstTests({ createStorage: storageFactory });
spec9EventRulesTests({ createStorage: storageFactory });
snapshotOrderTests({ createStorage: storageFactory });

spec9QueueTests({
  createQueue: async (baseUrl) => {
    const mod = await import(join(__dirname, '..', 'dist', 'queue.js'));
    const { queue, start, close } = await mod.createQueue({
      redisUrl: process.env.WORKFLOW_REDIS_URI!,
      config: {
        baseUrl,
        keyPrefix: `test-spec9-q-${Date.now()}`,
      },
    });
    return { queue, start, cleanup: close };
  },
});
