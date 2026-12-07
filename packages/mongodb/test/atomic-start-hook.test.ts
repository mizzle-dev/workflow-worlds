/**
 * Atomic Start Hook Tests for MongoDB World
 *
 * Admission needs a transaction, so the World declares the capability only on
 * a replica set or sharded cluster, and the conformance runs only there.
 */

import { atomicStartHookTests } from '@workflow-worlds/testing';
import type { WorldCapabilities } from '@workflow/world';
import { MongoClient } from 'mongodb';
import { expect, test } from 'vitest';
import { createWorld } from '../dist/index.js';
import { createStorage } from './setup.js';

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
  atomicStartHookTests({
    name: 'mongodb',
    createStorage: async () => {
      capabilities = await worldCapabilities();
      return createStorage();
    },
    createSecondStorage: createStorage,
    capabilities: () => capabilities,
  });
} else {
  test('does not declare atomicStartHook without transactions', async () => {
    expect((await worldCapabilities())?.atomicStartHook).toBeUndefined();
  });
}
