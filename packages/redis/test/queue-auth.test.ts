/**
 * Queue auth across processes: workers that share the app's key through the
 * database or a configured secret.
 */

import { queueAuthTests } from '@workflow-worlds/testing';
import { worldPath } from './setup.js';

const keyPrefix = `test-queue-auth-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

queueAuthTests({ worldPath, sharesStoredKey: true, worldConfig: { keyPrefix } });
