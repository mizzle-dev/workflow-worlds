/**
 * Spec 9 In-Band Fence Conformance & Contract Tests for Starter World
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IN_BAND_SEQ_AT_RUN_CREATION } from '@workflow/world';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import {
  fenceFirstTests,
  snapshotOrderTests,
  spec9EventRulesTests,
  spec9QueueTests,
} from '@workflow-worlds/testing';
import { createWorld } from '../dist/index.js';
import { createStorage } from '../dist/storage.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

inBandFenceConformance({
  name: 'starter',
  events: () => createStorage().events,
  capabilities: () => createWorld().capabilities,
  newRunId: () => null,
  atRunCreation: IN_BAND_SEQ_AT_RUN_CREATION,
});

const storageFactory = async () => ({ storage: createStorage() });
fenceFirstTests({ createStorage: storageFactory });
spec9EventRulesTests({ createStorage: storageFactory });
snapshotOrderTests({ createStorage: storageFactory });

spec9QueueTests({
  createQueue: async (baseUrl) => {
    const mod = await import(join(__dirname, '..', 'dist', 'queue.js'));
    const { queue, start, close } = mod.createQueue({ baseUrl });
    return { queue, start, cleanup: close };
  },
});
