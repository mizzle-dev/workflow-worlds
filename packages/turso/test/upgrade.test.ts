/**
 * A database written by an earlier schema, carried through this release's
 * migrations: its runs keep a correct in-band count and its queued messages
 * keep counting their attempts. It starts from the last release (0.3.0,
 * migrations 0000-0003) and from main before the fence (0000-0004, which adds
 * the runs' `expired_at`). A database from main before start Hooks
 * (0000-0008) keeps its runs and hooks and admits start Hooks once migrated.
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type Client } from '@libsql/client';
import { HookConflictError, InBandSupersededError } from '@workflow/errors';
import { FIRST_EVENT_SLOT, slotToEventId, startHookId } from '@workflow/world';
import { encode } from 'cbor-x';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createQueue } from '../dist/queue.js';
import { createStorage } from '../dist/storage.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = join(__dirname, '..', 'src', 'drizzle', 'migrations');
const generateUlid = monotonicFactory();

/** A copy of the migrations folder in `dir` that ends after `count` migrations. */
function migrationsUpTo(dir: string, count: number): string {
  const folder = join(dir, 'earlier-migrations');
  mkdirSync(join(folder, 'meta'), { recursive: true });
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8'));
  journal.entries = journal.entries.slice(0, count);
  for (const entry of journal.entries) {
    cpSync(join(migrationsFolder, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
  }
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
  return folder;
}

describe.each([
  ['the 0.3.0 release', 4],
  ['main before the fence', 5],
])('turso upgrade from %s', (_label, earlierMigrations) => {
  let dir: string;
  let client: Client;

  async function migrateWith(folder: string): Promise<void> {
    await migrate(drizzle(client), { migrationsFolder: folder, migrationsTable: 'workflow_migrations' });
  }

  const runId = `wrun_${generateUlid()}`;
  const messageId = `msg_${generateUlid()}`;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'turso-upgrade-'));
    client = createClient({ url: `file:${join(dir, 'workflow.db')}` });
    await migrateWith(migrationsUpTo(dir, earlierMigrations));

    const now = new Date().toISOString();
    await client.batch(
      [
        {
          sql: `INSERT INTO workflow_runs (run_id, deployment_id, workflow_name, status, input, attributes, spec_version, created_at, updated_at)
                VALUES (?, 'dpl_upgrade', 'upgrade', 'pending', ?, ?, 8, ?, ?)`,
          args: [runId, encode([]), encode({}), now, now],
        },
        {
          sql: `INSERT INTO workflow_events (run_id, event_id, type, payload, spec_version, created_at)
                VALUES (?, ?, 'run_created', ?, 8, ?)`,
          args: [
            runId,
            slotToEventId(FIRST_EVENT_SLOT),
            encode({ eventData: { deploymentId: 'dpl_upgrade', workflowName: 'upgrade', input: [] } }),
            now,
          ],
        },
        // Before the fence the queue stored only `attempt`, the number of the
        // next delivery: 2 after one failed delivery.
        {
          sql: `INSERT INTO queue_messages (message_id, queue_name, payload, status, attempt, max_attempts, not_before, created_at)
                VALUES (?, '__wkf_workflow_upgrade', ?, 'pending', 2, 3, ?, ?)`,
          args: [messageId, JSON.stringify({ runId, runSpecVersion: 8 }), now, now],
        },
      ],
      'write'
    );

    await migrateWith(migrationsFolder);
  });

  afterAll(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('a run written before the in-band count existed counts its in-band writes', async () => {
    const storage = createStorage({ client });
    expect((await storage.events.list({ runId })).snapshot).toEqual({ seq: 1, seqInBand: 1 });

    const started = await storage.events.create(
      runId,
      { eventType: 'run_started', specVersion: 8 },
      { inBand: true, expectedSeqInBand: 1 }
    );
    expect(started.allocated).toBe(1);
    expect((await storage.events.list({ runId })).snapshot).toEqual({ seq: 2, seqInBand: 2 });

    const stale = await storage.events
      .create(
        runId,
        {
          eventType: 'step_created',
          correlationId: 'step_stale',
          specVersion: 8,
          eventData: { stepName: 'upgrade/step', input: [] },
        },
        { inBand: true, expectedSeqInBand: 1 }
      )
      .catch((error) => error);
    expect(InBandSupersededError.is(stale)).toBe(true);
    expect((await storage.events.list({ runId })).data).toHaveLength(2);
  });

  test('a message that failed before the upgrade keeps counting its attempts', async () => {
    const deliveries: Array<{ messageId: string; attempt: number; deliveryCount: number }> = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      deliveries.push({
        messageId: String(req.headers['x-vqs-message-id']),
        attempt: Number(req.headers['x-vqs-message-attempt']),
        deliveryCount: Number(req.headers['x-vqs-message-delivery-count']),
      });
      req.resume();
      res.writeHead(200).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { start, close } = createQueue({
      client,
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      pollIntervalMs: 10,
    });
    try {
      await start();
      for (let poll = 0; poll < 500 && deliveries.length === 0; poll++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(deliveries).toEqual([{ messageId, attempt: 2, deliveryCount: 2 }]);
    } finally {
      await close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('turso upgrade from main before start Hooks', () => {
  let dir: string;
  let client: Client;
  const heldRunId = `wrun_${generateUlid()}`;
  const heldToken = `held-${generateUlid()}`;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'turso-upgrade-start-hook-'));
    client = createClient({ url: `file:${join(dir, 'workflow.db')}` });
    const migrateWith = (folder: string) =>
      migrate(drizzle(client), { migrationsFolder: folder, migrationsTable: 'workflow_migrations' });
    await migrateWith(migrationsUpTo(dir, 9));

    const now = new Date().toISOString();
    await client.batch(
      [
        {
          sql: `INSERT INTO workflow_runs (run_id, deployment_id, workflow_name, status, input, attributes, spec_version, created_at, updated_at)
                VALUES (?, 'dpl_upgrade', 'upgrade', 'running', ?, ?, 10, ?, ?)`,
          args: [heldRunId, encode([]), encode({}), now, now],
        },
        {
          sql: `INSERT INTO workflow_events (run_id, event_id, type, payload, spec_version, seq_in_band, created_at)
                VALUES (?, ?, 'run_created', ?, 10, 1, ?)`,
          args: [
            heldRunId,
            slotToEventId(FIRST_EVENT_SLOT),
            encode({ eventData: { deploymentId: 'dpl_upgrade', workflowName: 'upgrade', input: [] } }),
            now,
          ],
        },
        {
          sql: `INSERT INTO workflow_hooks (hook_id, run_id, token, owner_id, project_id, environment, created_at, updated_at)
                VALUES (?, ?, ?, 'turso-owner', 'turso-project', 'development', ?, ?)`,
          args: [`hook_${generateUlid()}`, heldRunId, heldToken, now, now],
        },
      ],
      'write'
    );

    await migrateWith(migrationsFolder);
  });

  afterAll(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('a run created before the upgrade reads without a start Hook, and its hook keeps its token', async () => {
    const storage = createStorage({ client });
    expect((await storage.runs.get(heldRunId)).startHook).toBeUndefined();

    const refused = await storage.events
      .create(`wrun_${generateUlid()}`, {
        eventType: 'run_created',
        specVersion: 10,
        eventData: {
          deploymentId: 'dpl_upgrade',
          workflowName: 'upgrade',
          input: [],
          startHook: { token: heldToken },
        },
      })
      .catch((error) => error);
    expect(HookConflictError.is(refused)).toBe(true);
    expect(refused.conflictingRunId).toBe(heldRunId);
  });

  test('an upgraded database admits a start Hook', async () => {
    const storage = createStorage({ client });
    const runId = `wrun_${generateUlid()}`;
    const token = `fresh-${generateUlid()}`;
    const admitted = await storage.events.create(runId, {
      eventType: 'run_created',
      specVersion: 10,
      eventData: {
        deploymentId: 'dpl_upgrade',
        workflowName: 'upgrade',
        input: [],
        startHook: { token },
      },
    });
    expect(admitted.run?.startHook).toMatchObject({ token, hookId: startHookId(runId) });
    expect((await storage.runs.get(runId)).startHook).toMatchObject({ token, hookId: startHookId(runId) });
    expect((await storage.hooks.getByToken(token)).hookId).toBe(startHookId(runId));
  });
});
