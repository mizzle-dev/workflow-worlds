/**
 * Spec 9 In-Band Fence Conformance & Contract Tests for MongoDB World
 */

import { afterAll, beforeAll } from 'vitest';
import { MongoClient } from 'mongodb';
import { IN_BAND_SEQ_AT_RUN_CREATION, type Storage } from '@workflow/world';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import {
  fenceFirstTests,
  snapshotOrderTests,
  spec9EventRulesTests,
  spec9QueueTests,
} from '@workflow-worlds/testing';
import { createWorld, declaresInBandFence } from '../dist/index.js';
import { createQueue } from '../dist/queue.js';
import { createStorage } from '../dist/storage.js';

// Run storage fence suites when using a replica set (or local testcontainers, which
// starts a single-node replica set in setup.ts). On a standalone server, skip the
// transaction-only fence storage suites while still exercising spec 9 queue rules.
const runFenceStorageTests =
  !process.env.WORKFLOW_MONGODB_URI ||
  declaresInBandFence({}, process.env.WORKFLOW_MONGODB_URI);

if (runFenceStorageTests) {
  const conformanceDbName = `test-fence-conformance-${Date.now()}`;
  let clientA: MongoClient;
  let clientB: MongoClient;
  let storageA: Storage;
  let storageB: Storage;

  beforeAll(async () => {
    const uri = process.env.WORKFLOW_MONGODB_URI!;
    clientA = new MongoClient(uri);
    clientB = new MongoClient(uri);
    await Promise.all([clientA.connect(), clientB.connect()]);

    const [a, b] = await Promise.all([
      createStorage({ client: clientA, databaseName: conformanceDbName }),
      createStorage({ client: clientB, databaseName: conformanceDbName }),
    ]);
    storageA = a.storage;
    storageB = b.storage;
  });

  afterAll(async () => {
    await clientA?.db(conformanceDbName).dropDatabase().catch(() => {});
    await Promise.all([clientA?.close(), clientB?.close()]);
  });

  inBandFenceConformance({
    name: 'mongodb',
    events: () => storageA.events,
    secondEvents: () => storageB.events,
    capabilities: () => createWorld({ mongoUrl: process.env.WORKFLOW_MONGODB_URI }).capabilities,
    newRunId: () => null,
    atRunCreation: IN_BAND_SEQ_AT_RUN_CREATION,
  });

  const storageFactory = async () => {
    const dbName = `test-spec9-contract-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const client = new MongoClient(process.env.WORKFLOW_MONGODB_URI!);
    await client.connect();
    const { storage } = await createStorage({ client, databaseName: dbName });
    return {
      storage,
      cleanup: async () => {
        await client.db(dbName).dropDatabase().catch(() => {});
        await client.close();
      },
    };
  };

  fenceFirstTests({ createStorage: storageFactory });
  spec9EventRulesTests({ createStorage: storageFactory });
  snapshotOrderTests({ createStorage: storageFactory });
}

spec9QueueTests({
  createQueue: async (baseUrl) => {
    const dbName = `test-spec9-queue-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const client = new MongoClient(process.env.WORKFLOW_MONGODB_URI!);
    await client.connect();
    const { queue, start, close } = await createQueue({
      client,
      databaseName: dbName,
      baseUrl,
      pollIntervalMs: 25,
    });
    return {
      queue,
      start,
      cleanup: async () => {
        await close();
        await client.db(dbName).dropDatabase().catch(() => {});
        await client.close();
      },
    };
  },
});
