/**
 * Spec 10 Rate Limit Contract Tests for Starter World
 */

import { rateLimitTests } from '@workflow-worlds/testing';
import { createStorage } from '../dist/storage.js';

rateLimitTests({ createStorage: async () => ({ storage: createStorage() }) });
