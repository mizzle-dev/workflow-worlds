/**
 * Atomic Start Hook Tests for Redis World
 */

import { atomicStartHookTests } from '@workflow-worlds/testing';
import { createWorld } from '../dist/index.js';
import { createStorage } from './setup.js';

atomicStartHookTests({
  name: 'redis',
  createStorage,
  createSecondStorage: createStorage,
  capabilities: () => createWorld().capabilities,
});
