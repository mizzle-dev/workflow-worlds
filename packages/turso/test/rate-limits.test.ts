/**
 * Spec 10 Rate Limit Contract Tests for Turso World
 */

import { rateLimitTests } from '@workflow-worlds/testing';
import { createStorage } from './setup.js';

rateLimitTests({ createStorage });
