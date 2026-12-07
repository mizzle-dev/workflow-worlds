/**
 * Spec 8 Compatibility Test Suite for Turso World
 *
 * Pins WORKFLOW_SPEC_VERSION=8 so createTestSuite verifies spec 8 runs still
 * pass on a World that defaults to spec 10. Scoped to hooks so singleFork mode
 * does not leak WORKFLOW_SPEC_VERSION into spec.test.ts.
 */

import { afterAll, beforeAll, describe } from 'vitest';
import { createTestSuite } from '@workflow/world-testing';
import { worldPath } from './setup.js';

describe('spec 8 compatibility', () => {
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

  createTestSuite(worldPath);
});
