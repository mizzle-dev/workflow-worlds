/**
 * Run Retention Tests for Turso World
 */

import { SPEC_VERSION_SINGLE_ORCHESTRATOR } from '@workflow/world';
import { retentionTests } from '@workflow-worlds/testing';
import { createRetentionWorld } from './setup.js';

retentionTests({ createWorld: createRetentionWorld });
retentionTests({ createWorld: createRetentionWorld, specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR });
