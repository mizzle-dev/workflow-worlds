/**
 * Queue auth across processes. The starter keeps its key in memory, so only
 * a configured secret reaches a worker in another process.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { queueAuthTests } from '@workflow-worlds/testing';

const __dirname = dirname(fileURLToPath(import.meta.url));

queueAuthTests({ worldPath: join(__dirname, '..', 'dist', 'index.js'), sharesStoredKey: false });
