/**
 * Spec 10 Rate Limit Contract Tests for MongoDB World
 *
 * Rate writes are in-band, which needs transactions: on a standalone server
 * the World declares neither the fence nor rate limits, and these skip.
 */

import { describe } from 'vitest';
import { MongoClient } from 'mongodb';
import { rateLimitTests } from '@workflow-worlds/testing';
import { declaresInBandFence } from '../dist/index.js';
import { createStorage } from '../dist/storage.js';

const declaresRateLimits =
  !process.env.WORKFLOW_MONGODB_URI || declaresInBandFence({}, process.env.WORKFLOW_MONGODB_URI);

describe.runIf(declaresRateLimits)('replica set', () => {
  rateLimitTests({
    createStorage: async () => {
      const dbName = `test-rate-limits-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
    },
  });
});
