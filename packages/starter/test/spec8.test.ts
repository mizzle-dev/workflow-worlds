/**
 * Spec 8 Compatibility Test Suite for Starter World
 *
 * Pins WORKFLOW_SPEC_VERSION=8 so createTestSuite verifies spec 8 runs still
 * pass on a World that defaults to spec 10.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll } from 'vitest';
import { createTestSuite } from '@workflow/world-testing';

let previousSpecVersion: string | undefined;

beforeAll(() => {
  previousSpecVersion = process.env.WORKFLOW_SPEC_VERSION;
  process.env.WORKFLOW_SPEC_VERSION = '8';
});

afterAll(() => {
  if (previousSpecVersion === undefined) {
    delete process.env.WORKFLOW_SPEC_VERSION;
  } else {
    process.env.WORKFLOW_SPEC_VERSION = previousSpecVersion;
  }
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const worldPath = join(__dirname, '..', 'dist', 'index.js');

createTestSuite(worldPath);
