/**
 * Atomic Start Hook Tests for Turso World
 */

import { atomicStartHookTests } from '@workflow-worlds/testing';
import { createWorld } from '../dist/index.js';
import { createStorage } from './setup.js';

atomicStartHookTests({
  name: 'turso',
  createStorage,
  createSecondStorage: createStorage,
  capabilities: () => createWorld().capabilities,
});
