/**
 * Atomic Start Hook Tests for Turso World
 */

import { atomicStartHookTests } from '@workflow-worlds/testing';
import { createWorld } from '../dist/index.js';
import { createSecondStorage, createStorage } from './setup.js';

atomicStartHookTests({
  name: 'turso',
  createStorage,
  createSecondStorage,
  capabilities: () => createWorld({ databaseUrl: ':memory:' }).capabilities,
  retentionReadsAdvanceClock: true,
});
