/**
 * Spec 8 Compatibility Test Suite for Starter World
 *
 * Pins WORKFLOW_SPEC_VERSION=8 so createTestSuite verifies spec 8 runs still
 * pass on a World that defaults to spec 9.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestSuite } from '@workflow/world-testing';

process.env.WORKFLOW_SPEC_VERSION = '8';

const __dirname = dirname(fileURLToPath(import.meta.url));
const worldPath = join(__dirname, '..', 'dist', 'index.js');

createTestSuite(worldPath);
