/**
 * Run Retention Tests for Redis World
 */

import { retentionTests } from '@workflow-worlds/testing';
import { createStorageWithStreams } from './setup.js';

retentionTests({ createWorld: createStorageWithStreams });
