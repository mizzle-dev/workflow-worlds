/**
 * Hook Capability Tests for Starter World
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { hookCapabilityTests } from '@workflow-worlds/testing';
import { createWorld } from '../dist/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const createStorage = async () => {
  const mod = await import(join(__dirname, '..', 'dist', 'storage.js'));
  return { storage: mod.createStorage() };
};

const { capabilities } = createWorld();

test('declares hookRetention and hookForceClaim', () => {
  expect(capabilities).toMatchObject({ hookRetention: { active: true }, hookForceClaim: true });
});

hookCapabilityTests({ createStorage, capabilities });
