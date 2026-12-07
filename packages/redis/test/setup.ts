/**
 * Shared test setup for Redis World
 *
 * This file is loaded by vitest's setupFiles config.
 * It manages the Redis container lifecycle.
 *
 * If WORKFLOW_REDIS_URI is already set (e.g., by GitHub Actions services),
 * testcontainers will be skipped.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RedisContainer } from '@testcontainers/redis';
import { beforeAll, afterAll, expect } from 'vitest';
import { Redis } from 'ioredis';

const __dirname = dirname(fileURLToPath(import.meta.url));

let container: Awaited<ReturnType<RedisContainer['start']>> | null = null;
let redisClient: Redis | undefined;
let startedLocalContainer = false;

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

beforeAll(async () => {
  if (expect.getState().testPath?.endsWith('.unit.test.ts')) {
    return;
  }

  // Skip testcontainers if env var is already set (e.g., GitHub Actions services)
  if (process.env.WORKFLOW_REDIS_URI) {
    console.log('[test] Using existing Redis:', process.env.WORKFLOW_REDIS_URI);
    return;
  }

  container = await new RedisContainer('redis:7-alpine').start();
  startedLocalContainer = true;
  process.env.WORKFLOW_REDIS_URI = container.getConnectionUrl();
  console.log(`[test] Redis container started at ${process.env.WORKFLOW_REDIS_URI}`);
}, 120_000);

afterAll(async () => {
  if (redisClient) {
    await redisClient.quit();
    redisClient = undefined;
  }
  if (container) {
    await container.stop();
    console.log('[test] Redis container stopped');
    container = null;
  }
  // If this setup created the URI, clear it so the next test file starts its own container.
  if (startedLocalContainer) {
    delete process.env.WORKFLOW_REDIS_URI;
    startedLocalContainer = false;
  }
});

function getRedisClient(): Redis {
  if (!redisClient) {
    redisClient = new Redis(process.env.WORKFLOW_REDIS_URI!, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
    // Prevent ioredis from treating expected teardown reconnect errors as unhandled.
    redisClient.on('error', () => {});
  }
  return redisClient;
}

export const worldPath = join(__dirname, '..', 'dist', 'index.js');

export async function createStorage() {
  const mod = await import(join(__dirname, '..', 'dist', 'storage.js'));
  const client = getRedisClient();
  await waitForRedisReady(client);

  const { storage } = await mod.createStorage({
    redis: client,
    config: { keyPrefix: 'test-extended' },
  });
  return { storage };
}

export async function setRunSpecVersion(runId: string, specVersion: number) {
  await getRedisClient().hset(`test-extended:runs:${runId}`, 'specVersion', String(specVersion));
}

export async function createStreamer() {
  const mod = await import(join(__dirname, '..', 'dist', 'streamer.js'));
  const client = getRedisClient();
  await waitForRedisReady(client);

  const { streamer } = await mod.createStreamer({
    redis: client,
    config: { keyPrefix: 'test-extended' },
  });
  return { streamer };
}

/** Storage and streams on one backend, wired as `createWorld` wires them. */
export async function createStorageWithStreams() {
  const client = getRedisClient();
  await waitForRedisReady(client);
  const config = { keyPrefix: 'test-extended' };
  const { createStreamer } = await import(join(__dirname, '..', 'dist', 'streamer.js'));
  const { createStorage } = await import(join(__dirname, '..', 'dist', 'storage.js'));
  const streamer = await createStreamer({ redis: client, config });
  const { storage } = await createStorage({
    redis: client,
    config,
    purgeRunStreams: streamer.purgeRunStreams,
  });
  return { world: { ...storage, ...streamer.streamer }, cleanup: streamer.close };
}
