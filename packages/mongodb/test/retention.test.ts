/**
 * Run Retention Tests for MongoDB World
 */

import { retentionTests } from '@workflow-worlds/testing';
import { createWorld } from './setup.js';

retentionTests({ createWorld });
