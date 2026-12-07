/**
 * Atomic Start Hook Tests for MongoDB World
 *
 * Admission needs a transaction, so the World declares the capability only
 * where it declares the in-band fence (a replica set or sharded cluster), and
 * the conformance runs only there.
 */

import { atomicStartHookTests } from '@workflow-worlds/testing';
import { expect, test } from 'vitest';
import { createWorld, declaresInBandFence } from '../dist/index.js';
import { createStorage } from './setup.js';

const transactional =
  !process.env.WORKFLOW_MONGODB_URI || declaresInBandFence({}, process.env.WORKFLOW_MONGODB_URI);

if (transactional) {
  atomicStartHookTests({
    name: 'mongodb',
    createStorage,
    createSecondStorage: createStorage,
    capabilities: () => createWorld().capabilities,
  });
} else {
  test('does not declare atomicStartHook without transactions', () => {
    expect(createWorld().capabilities?.atomicStartHook).toBeUndefined();
  });
}
