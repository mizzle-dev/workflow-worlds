/**
 * Queue auth across processes: workers that share the app's key through the
 * database or a configured secret.
 */

import { MongoClient } from 'mongodb';
import { afterAll } from 'vitest';
import { queueAuthTests } from '@workflow-worlds/testing';
import { worldPath } from './setup.js';

const databaseName = `test-queue-auth-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

afterAll(async () => {
  if (!process.env.WORKFLOW_MONGODB_URI) return;
  const client = new MongoClient(process.env.WORKFLOW_MONGODB_URI);
  try {
    await client.connect();
    await client.db(databaseName).dropDatabase();
  } finally {
    await client.close();
  }
});

queueAuthTests({ worldPath, sharesStoredKey: true, worldConfig: { databaseName } });
