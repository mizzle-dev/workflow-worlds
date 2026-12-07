/**
 * Atomic Start Hook Tests for MongoDB World
 *
 * Admission needs a transaction, so the World declares the capability only on
 * a replica set or sharded cluster, and the conformance runs only there.
 */

import { atomicStartHookTests } from '@workflow-worlds/testing';
import { START_HOOK_ADMISSION_DISABLED, WorkflowWorldError } from '@workflow/errors';
import type { WorldCapabilities } from '@workflow/world';
import { MongoClient } from 'mongodb';
import { ulid } from 'ulid';
import { afterAll, expect, test } from 'vitest';
import { createWorld } from '../dist/index.js';
import { createStorage as createMongoStorage } from '../dist/storage.js';
import { createStorage, databaseName } from './setup.js';

async function topologySupportsTransactions(uri: string): Promise<boolean> {
  const client = new MongoClient(uri);
  try {
    const hello = await client.db('admin').command({ hello: 1 });
    return typeof hello.setName === 'string' || hello.msg === 'isdbgrid';
  } finally {
    await client.close();
  }
}

const uri = process.env.WORKFLOW_MONGODB_URI;
const supportsTransactions = uri !== undefined && (await topologySupportsTransactions(uri));

async function worldCapabilities(): Promise<WorldCapabilities | undefined> {
  const world = createWorld({ mongoUrl: uri, databaseName: 'test-extended' });
  await world.start?.();
  return world.capabilities;
}

if (supportsTransactions) {
  let capabilities: WorldCapabilities | undefined;
  // Its own MongoClient, so racing copies of a start come through separate connections.
  let closeSecond: (() => Promise<void>) | undefined;
  afterAll(() => closeSecond?.());
  atomicStartHookTests({
    name: 'mongodb',
    createStorage: async () => {
      capabilities = await worldCapabilities();
      return createStorage();
    },
    createSecondStorage: async () => {
      const second = await createMongoStorage({ mongoUrl: uri, databaseName });
      closeSecond = second.close;
      return { storage: second.storage };
    },
    capabilities: () => capabilities,
    retentionReadsAdvanceClock: true,
  });
} else {
  test('does not declare atomicStartHook without transactions', async () => {
    expect((await worldCapabilities())?.atomicStartHook).toBeUndefined();
  });

  test('refuses a start Hook without transactions', async () => {
    const { storage } = await createStorage();
    const runId = `wrun_${ulid()}`;
    const error = await storage.events
      .create(runId, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'dpl_test',
          workflowName: 'start-hook-standalone',
          input: new Uint8Array(),
          startHook: { token: `standalone-${ulid()}` },
        },
      })
      .catch((caught: unknown) => caught);
    expect(WorkflowWorldError.is(error)).toBe(true);
    expect(error).toMatchObject({ status: 503, code: START_HOOK_ADMISSION_DISABLED, reason: 'disabled' });
    await expect(storage.runs.get(runId)).rejects.toThrow();
  });
}
