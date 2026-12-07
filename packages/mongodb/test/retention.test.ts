/**
 * Run Retention Tests for MongoDB World
 */

import { SPEC_VERSION_SINGLE_ORCHESTRATOR } from '@workflow/world';
import { retentionTests } from '@workflow-worlds/testing';
import { declaresInBandFence } from '../dist/index.js';
import { createWorld } from './setup.js';

retentionTests({ createWorld });

// Spec 9 runs need transactions: a replica set, which the local testcontainer
// is when WORKFLOW_MONGODB_URI is unset.
if (!process.env.WORKFLOW_MONGODB_URI || declaresInBandFence({}, process.env.WORKFLOW_MONGODB_URI)) {
  retentionTests({ createWorld, specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR });
}
