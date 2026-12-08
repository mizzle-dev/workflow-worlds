/**
 * Run Retention Tests for Redis World
 */

import { SPEC_VERSION_SINGLE_ORCHESTRATOR } from '@workflow/world';
import { retentionTests } from '@workflow-worlds/testing';
import { createStorageWithStreams } from './setup.js';

retentionTests({ createWorld: createStorageWithStreams });
retentionTests({
  createWorld: createStorageWithStreams,
  specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
});
