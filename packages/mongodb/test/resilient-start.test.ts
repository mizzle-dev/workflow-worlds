/**
 * A resilient in-band run_started synthesizes run_created. Both have to commit
 * together: if creation landed and the start then lost the fence, the run
 * would be left pending with only run_created.
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { ClientSession, Collection, MongoClient } from 'mongodb';
import { WorkflowRunNotFoundError, WorkflowWorldError } from '@workflow/errors';
import {
  IN_BAND_SEQ_AT_RUN_CREATION,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { monotonicFactory } from 'ulid';
import { createStorage } from './setup.js';

const generateUlid = monotonicFactory();
const SPEC9 = SPEC_VERSION_SINGLE_ORCHESTRATOR;

async function supportsTransactions(uri: string): Promise<boolean> {
  const client = new MongoClient(uri);
  try {
    const hello = await client.db('admin').command({ hello: 1 });
    return Boolean(hello.setName) || hello.msg === 'isdbgrid';
  } finally {
    await client.close();
  }
}

describe('atomic resilient run_started', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('a fence move cannot leave run_created behind', async () => {
    const uri = process.env.WORKFLOW_MONGODB_URI!;
    const transactions = await supportsTransactions(uri);
    const { storage } = await createStorage();
    const start = {
      eventType: 'run_started' as const,
      specVersion: SPEC9,
      eventData: {
        deploymentId: 'dpl_resilient',
        workflowName: 'resilient-atomic',
        input: new Uint8Array([1]),
      },
    };

    if (!transactions) {
      const runId = `wrun_${generateUlid()}`;
      const err = await storage.events
        .create(runId, start, {
          inBand: true,
          expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
        })
        .catch((error) => error);
      expect(WorkflowWorldError.is(err)).toBe(true);
      expect(err.status).toBe(500);
      const missing = await storage.runs.get(runId).catch((error) => error);
      expect(WorkflowRunNotFoundError.is(missing)).toBe(true);
      return;
    }

    const createdOnly = new WeakMap<ClientSession, string>();
    const startedToo = new WeakSet<ClientSession>();
    let events: Collection | undefined;

    const insertOne = Collection.prototype.insertOne;
    vi.spyOn(Collection.prototype, 'insertOne').mockImplementation(async function (
      this: Collection,
      ...args: unknown[]
    ) {
      const result = await (insertOne as (...a: unknown[]) => Promise<unknown>).apply(this, args);
      const doc = args[0] as { eventType?: string; runId?: string } | undefined;
      const session = (args[1] as { session?: ClientSession } | undefined)?.session;
      if (this.collectionName === 'events') events = this;
      if (session && this.collectionName === 'events' && doc?.runId) {
        if (doc.eventType === 'run_created') createdOnly.set(session, doc.runId);
        if (doc.eventType === 'run_started') startedToo.add(session);
      }
      return result;
    } as typeof insertOne);

    const withTransaction = ClientSession.prototype.withTransaction;
    vi.spyOn(ClientSession.prototype, 'withTransaction').mockImplementation(async function (
      this: ClientSession,
      ...args: unknown[]
    ) {
      const result = await (
        withTransaction as (...a: unknown[]) => Promise<unknown>
      ).apply(this, args);
      const runId = createdOnly.get(this);
      // Creation committed on its own. Move the count before the caller's
      // second commit, which is what a concurrent in-band writer would do.
      if (runId && !startedToo.has(this) && events) {
        await events.updateOne(
          { runId, eventType: 'run_created' },
          { $set: { seqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 } }
        );
      }
      return result;
    } as typeof withTransaction);

    const staleId = `wrun_${generateUlid()}`;
    const staleErr = await storage.events
      .create(staleId, start, {
        inBand: true,
        expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1,
      })
      .catch((error) => error);
    expect(staleErr).toMatchObject({ status: 412 });
    const staleMissing = await storage.runs.get(staleId).catch((error) => error);
    expect(WorkflowRunNotFoundError.is(staleMissing)).toBe(true);

    const runId = `wrun_${generateUlid()}`;
    const created = await storage.events.create(runId, start, {
      inBand: true,
      expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
    });
    expect(created.allocated).toBe(1);
    expect(created.run?.status).toBe('running');

    const repeated = await storage.events.create(runId, start, {
      inBand: true,
      expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1,
    });
    expect(repeated.allocated).toBe(0);
    expect(repeated.run?.status).toBe('running');

    const page = await storage.events.list({ runId });
    expect(page.data.map((event) => event.eventType)).toEqual(['run_created', 'run_started']);
    expect(page.snapshot).toEqual({ seq: 2, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 });
  });
});
