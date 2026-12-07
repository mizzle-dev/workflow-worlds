/**
 * Queue auth across processes: workers that share the app's key through the
 * database or a configured secret.
 */

import { queueAuthTests } from '@workflow-worlds/testing';
import { worldPath } from './setup.js';

queueAuthTests({ worldPath, sharesStoredKey: true });
