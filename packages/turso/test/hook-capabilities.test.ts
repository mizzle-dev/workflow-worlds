/**
 * Hook Capability Tests for Turso World
 */

import { expect, test } from 'vitest';
import { hookCapabilityTests } from '@workflow-worlds/testing';
import { createWorld } from '../dist/index.js';
import { createStorage } from './setup.js';

// An in-memory URL, so reading the declaration opens no database file.
const { capabilities } = createWorld({ databaseUrl: ':memory:' });

test('declares hookRetention and hookForceClaim', () => {
  expect(capabilities).toMatchObject({ hookRetention: { active: true }, hookForceClaim: true });
});

hookCapabilityTests({ createStorage, capabilities });
