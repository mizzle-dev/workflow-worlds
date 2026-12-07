/**
 * Run Retention Tests for Turso World
 */

import { retentionTests } from '@workflow-worlds/testing';
import { createRetentionWorld } from './setup.js';

retentionTests({ createWorld: createRetentionWorld });
