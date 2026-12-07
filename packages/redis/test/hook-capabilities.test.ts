/**
 * Hook Capability Tests for Redis World
 */

import { expect, test } from 'vitest';
import { hookCapabilityTests } from '@workflow-worlds/testing';
import { createWorld } from '../dist/index.js';
import { createStorage } from './setup.js';

const { capabilities } = createWorld();

test('declares hookRetention and hookForceClaim', () => {
  expect(capabilities).toMatchObject({ hookRetention: { active: true }, hookForceClaim: true });
});

hookCapabilityTests({ createStorage, capabilities });
