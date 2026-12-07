/**
 * Spec 10 Rate Limit Contract Tests for Redis World
 */

import { rateLimitTests } from '@workflow-worlds/testing';
import { createStorage } from './setup.js';

rateLimitTests({ createStorage });
