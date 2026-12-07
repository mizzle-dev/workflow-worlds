/**
 * Spec 9 In-Band Fence Conformance, Contract, Queue, and Tripwire Rollback Tests for Turso World
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type Client } from '@libsql/client';
import { InBandSupersededError } from '@workflow/errors';
import { IN_BAND_SEQ_AT_RUN_CREATION, SPEC_VERSION_SINGLE_ORCHESTRATOR } from '@workflow/world';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import {
  fenceFirstTests,
  snapshotOrderTests,
  spec9EventRulesTests,
  spec9QueueTests,
} from '@workflow-worlds/testing';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createWorld } from '../dist/index.js';
import { createQueue } from '../dist/queue.js';
import { createStorage } from '../dist/storage.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = join(__dirname, '..', 'src', 'drizzle', 'migrations');

async function openMigratedFileDb(prefix: string): Promise<{
  dbPath: string;
  client: Client;
  openSecondClient: () => Promise<Client>;
  cleanup: () => Promise<void>;
}> {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const dbPath = join(dir, 'workflow.db');
  const url = `file:${dbPath}`;
  const clients: Client[] = [];

  const client = createClient({ url });
  clients.push(client);
  await client.execute('PRAGMA journal_mode = WAL');
  await client.execute('PRAGMA busy_timeout = 5000');
  await migrate(drizzle(client), {
    migrationsFolder,
    migrationsTable: 'workflow_migrations',
  });

  const openSecondClient = async (): Promise<Client> => {
    const second = createClient({ url });
    clients.push(second);
    await second.execute('PRAGMA journal_mode = WAL');
    await second.execute('PRAGMA busy_timeout = 5000');
    return second;
  };

  const cleanup = async () => {
    for (const c of clients) {
      try {
        c.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  };

  return { dbPath, client, openSecondClient, cleanup };
}

// =============================================================================
// Conformance suite (including cross-client secondEvents over the same DB file)
// =============================================================================

let primaryStorage!: ReturnType<typeof createStorage>;
let secondaryStorage!: ReturnType<typeof createStorage>;
let cleanupConformance: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const db = await openMigratedFileDb('turso-fence-conformance');
  const secondClient = await db.openSecondClient();
  primaryStorage = createStorage({ client: db.client });
  secondaryStorage = createStorage({ client: secondClient });
  cleanupConformance = db.cleanup;
});

afterAll(async () => {
  await cleanupConformance?.();
});

inBandFenceConformance({
  name: 'turso',
  events: () => primaryStorage.events,
  secondEvents: () => secondaryStorage.events,
  capabilities: () => createWorld().capabilities,
  newRunId: () => null,
  atRunCreation: IN_BAND_SEQ_AT_RUN_CREATION,
});

// =============================================================================
// Shared spec 9 storage & queue contract suites
// =============================================================================

const freshStorageFactory = async () => {
  const db = await openMigratedFileDb('turso-spec9-storage');
  return {
    storage: createStorage({ client: db.client }),
    cleanup: db.cleanup,
  };
};

fenceFirstTests({ createStorage: freshStorageFactory });
spec9EventRulesTests({ createStorage: freshStorageFactory });
snapshotOrderTests({ createStorage: freshStorageFactory });

spec9QueueTests({
  createQueue: async (baseUrl) => {
    const db = await openMigratedFileDb('turso-spec9-queue');
    const { queue, start, close } = createQueue({
      client: db.client,
      baseUrl,
    });
    return {
      queue,
      start,
      cleanup: async () => {
        await close();
        await db.cleanup();
      },
    };
  },
});

// =============================================================================
// Turso tripwire batch rollback verification
// =============================================================================

describe('turso tripwire batch rollback', () => {
  test('mismatched tripwire rolls back an earlier UPDATE in client.batch and is distinguishable from unique violations', async () => {
    const fileDb = await openMigratedFileDb('turso-tripwire');
    const memClient = createClient({ url: ':memory:' });
    await migrate(drizzle(memClient), {
      migrationsFolder,
      migrationsTable: 'workflow_migrations',
    });

    try {
      for (const client of [memClient, fileDb.client]) {
        const nowStr = new Date().toISOString();
        const runId = `wrun_tripwire_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        await client.batch(
          [
            {
              sql: `INSERT INTO workflow_runs (run_id, deployment_id, workflow_name, status, spec_version, created_at, updated_at)
                    VALUES (?, 'dpl_test', 'wf', 'running', ?, ?, ?)`,
              args: [runId, SPEC_VERSION_SINGLE_ORCHESTRATOR, nowStr, nowStr],
            },
            {
              sql: `INSERT INTO workflow_events (run_id, event_id, type, spec_version, seq_in_band, created_at)
                    VALUES (?, 'evnt_00000000000000000000000001', 'run_created', ?, 2, ?)`,
              args: [runId, SPEC_VERSION_SINGLE_ORCHESTRATOR, nowStr],
            },
          ],
          'write'
        );

        // An UPDATE followed by a mismatched tripwire in the same write batch
        // must roll back the UPDATE and surface the CHECK constraint name.
        const tripwireError = await client
          .batch(
            [
              {
                sql: `UPDATE workflow_runs SET status = 'completed' WHERE run_id = ?`,
                args: [runId],
              },
              {
                sql: `INSERT INTO workflow_fence_tripwire (refused)
                      SELECT 1
                      WHERE COALESCE(
                        (SELECT seq_in_band FROM workflow_events WHERE run_id = ? ORDER BY event_id DESC LIMIT 1),
                        1
                      ) IS NOT ?`,
                args: [runId, 1],
              },
            ],
            'write'
          )
          .then(
            () => null,
            (err) => err as { code?: string; message?: string }
          );

        expect(tripwireError).not.toBeNull();
        expect(String(tripwireError?.message ?? '')).toContain('in_band_superseded');
        expect(String(tripwireError?.message ?? '')).not.toContain('UNIQUE constraint failed');

        const afterRollback = await client.execute({
          sql: 'SELECT status FROM workflow_runs WHERE run_id = ?',
          args: [runId],
        });
        expect(afterRollback.rows[0]?.status).toBe('running');
      }

      // Through createStorage, a stale in-band write rolls back its batch and
      // surfaces 412 even when the batch would also collide on a unique key.
      const storage = createStorage({ client: fileDb.client });
      const created = await storage.events.create(null, {
        eventType: 'run_created',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        eventData: {
          deploymentId: 'dpl_test',
          workflowName: 'tripwire-storage',
          input: new Uint8Array([1]),
        },
      });
      const runId = created.run!.runId;
      await storage.events.create(
        runId,
        { eventType: 'run_started', specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
      );
      const staleCompleteErr = await storage.events
        .create(
          runId,
          {
            eventType: 'run_completed',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            eventData: { output: new Uint8Array([9]) },
          },
          { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
        )
        .catch((err) => err);

      expect(InBandSupersededError.is(staleCompleteErr)).toBe(true);
      expect(staleCompleteErr.status).toBe(412);
      expect((await storage.runs.get(runId)).status).toBe('running');

      const hookId = `hook_tripwire_${Date.now()}`;
      const token = `tok_tripwire_${Date.now()}`;
      await storage.events.create(
        runId,
        {
          eventType: 'hook_created',
          correlationId: hookId,
          specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          eventData: { token },
        },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 }
      );
      const staleHookErr = await storage.events
        .create(
          runId,
          {
            eventType: 'hook_created',
            correlationId: hookId,
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            eventData: { token: `${token}_other` },
          },
          { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 }
        )
        .catch((err) => err);

      expect(InBandSupersededError.is(staleHookErr)).toBe(true);
      expect(staleHookErr.status).toBe(412);
    } finally {
      memClient.close();
      await fileDb.cleanup();
    }
  });
});
