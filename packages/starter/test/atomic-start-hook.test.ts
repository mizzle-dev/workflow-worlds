/**
 * Atomic Start Hook Tests for Starter World
 */

import { atomicStartHookTests } from '@workflow-worlds/testing';
import { createStorage } from '../dist/storage.js';
import { createWorld } from '../dist/index.js';

atomicStartHookTests({
  name: 'starter',
  createStorage: async () => ({ storage: createStorage() }),
  capabilities: () => createWorld().capabilities,
  retentionReadsAdvanceClock: true,
});
