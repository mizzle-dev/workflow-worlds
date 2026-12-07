/**
 * Spec 9 Contract Test Suites
 *
 * Tests the single-orchestrator contract behaviors that complement
 * `@workflow/world`'s `inBandFenceConformance`:
 * - fence-first refusal ordering (412 beats 409/404/410)
 * - spec 9 step/wait plain-append rules vs spec 8 entity guards
 * - atomic snapshot ordering under concurrent in-band + out-of-band writes
 * - spec 9 queue deliveryCount, handoff, per-run gate, and live deduplication
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  EntityConflictError,
  InBandSupersededError,
  RunExpiredError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  IN_BAND_SEQ_AT_RUN_CREATION,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  WORKFLOW_FLOW_ROUTE,
  eventIdToSlot,
  type Event,
  type MessageId,
  type Queue,
  type Storage,
  type ValidQueueName,
} from '@workflow/world';
import { ulidNow } from './storage-compat.js';

const SPEC9 = SPEC_VERSION_SINGLE_ORCHESTRATOR;
const SPEC8 = 8;

export interface Spec9StorageTestOptions {
  createStorage: () => Promise<{ storage: Storage; cleanup?: () => Promise<void> }>;
}

export interface Spec9QueueTestOptions {
  createQueue: (baseUrl: string) => Promise<{
    queue: Queue;
    start: () => Promise<void>;
    cleanup?: () => Promise<void>;
  }>;
}

async function createSpecRun(
  storage: Storage,
  specVersion: number,
  workflowName: string
): Promise<string> {
  const result = await storage.events.create(null, {
    eventType: 'run_created',
    specVersion,
    eventData: {
      deploymentId: 'dpl_spec9_contract',
      workflowName,
      input: new Uint8Array([1]),
    },
  });
  return result.event?.runId ?? result.run!.runId;
}

async function listAll(storage: Storage, runId: string): Promise<Event[]> {
  const events: Event[] = [];
  let cursor: string | undefined;
  do {
    const page = await storage.events.list({
      runId,
      pagination: { sortOrder: 'asc', cursor, limit: 50 },
    });
    events.push(...page.data);
    cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
  } while (cursor);
  return events;
}

/**
 * Verifies that stale in-band writers always receive 412 InBandSupersededError
 * before any entity-level refusal (409/404/410) or no-op convergence, and leave
 * entity state untouched.
 */
export function fenceFirstTests(options: Spec9StorageTestOptions) {
  describe('spec 9 fence-first refusals', () => {
    let storage: Storage;
    let cleanup: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      const created = await options.createStorage();
      storage = created.storage;
      cleanup = created.cleanup;
    });

    afterAll(async () => {
      await cleanup?.();
    });

    test('stale in-band hook_created gets 412 instead of EntityConflictError or hook_conflict', async () => {
      const runId = await createSpecRun(storage, SPEC9, 'fence-first-hook');
      const token = `tok_fence_first_${Date.now()}_${Math.random()}`;
      const hookId = `hook_${Date.now()}_1`;

      await storage.events.create(
        runId,
        {
          eventType: 'hook_created',
          correlationId: hookId,
          specVersion: SPEC9,
          eventData: { token },
        },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
      );

      // Stale writer holds the pre-hook count and tries the same hook_created.
      const error = await storage.events
        .create(
          runId,
          {
            eventType: 'hook_created',
            correlationId: hookId,
            specVersion: SPEC9,
            eventData: { token },
          },
          { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
        )
        .catch((err) => err);

      expect(InBandSupersededError.is(error)).toBe(true);
      expect(error.status).toBe(412);
    });

    test('stale in-band run_completed gets 412 and leaves run status running', async () => {
      const runId = await createSpecRun(storage, SPEC9, 'fence-first-complete');

      await storage.events.create(
        runId,
        { eventType: 'run_started', specVersion: SPEC9 },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
      );

      // Current writer advances seqInBand to 3.
      await storage.events.create(
        runId,
        {
          eventType: 'wait_created',
          correlationId: `wait_${Date.now()}`,
          specVersion: SPEC9,
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 }
      );

      // Stale writer holding count 2 attempts run_completed.
      const error = await storage.events
        .create(
          runId,
          {
            eventType: 'run_completed',
            specVersion: SPEC9,
            eventData: { output: new Uint8Array([42]) },
          },
          { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 }
        )
        .catch((err) => err);

      expect(InBandSupersededError.is(error)).toBe(true);
      expect(error.status).toBe(412);

      const run = await storage.runs.get(runId);
      expect(run.status).toBe('running');
    });

    test('stale in-band write against a run already completed by current writer gets 412, not 409/410', async () => {
      const runId = await createSpecRun(storage, SPEC9, 'fence-first-terminal');

      await storage.events.create(
        runId,
        { eventType: 'run_started', specVersion: SPEC9 },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
      );
      await storage.events.create(
        runId,
        {
          eventType: 'run_completed',
          specVersion: SPEC9,
          eventData: { output: new Uint8Array([1]) },
        },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 }
      );

      // Stale writer holding count 2 tries step_created, attr_set, and run_completed.
      for (const req of [
        {
          eventType: 'step_created' as const,
          correlationId: `step_stale_${Date.now()}`,
          specVersion: SPEC9,
          eventData: { stepName: 's', input: new Uint8Array([1]) },
        },
        {
          eventType: 'attr_set' as const,
          specVersion: SPEC9,
          eventData: {
            changes: [{ key: 'k', value: 'v' }],
            writer: { type: 'workflow' as const },
          },
        },
        {
          eventType: 'run_completed' as const,
          specVersion: SPEC9,
          eventData: { output: new Uint8Array([2]) },
        },
      ]) {
        const error = await storage.events
          .create(runId, req, {
            inBand: true,
            expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1,
          })
          .catch((err) => err);
        expect(InBandSupersededError.is(error)).toBe(true);
        expect(error.status).toBe(412);
      }
    });

    test('stale in-band run_started on an already-running run gets 412 instead of no-op', async () => {
      const runId = await createSpecRun(storage, SPEC9, 'fence-first-start');

      await storage.events.create(
        runId,
        { eventType: 'run_started', specVersion: SPEC9 },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
      );

      const error = await storage.events
        .create(
          runId,
          { eventType: 'run_started', specVersion: SPEC9 },
          { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
        )
        .catch((err) => err);

      expect(InBandSupersededError.is(error)).toBe(true);
      expect(error.status).toBe(412);
    });

    test('stale in-band resilient run_started gets 412 and creates neither the run nor an event', async () => {
      const runId = `wrun_${ulidNow()}`;
      const start = {
        eventType: 'run_started' as const,
        specVersion: SPEC9,
        eventData: {
          deploymentId: 'dpl_spec9_contract',
          workflowName: 'fence-first-resilient-start',
          input: new Uint8Array([1]),
        },
      };

      const error = await storage.events
        .create(runId, start, {
          inBand: true,
          expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1,
        })
        .catch((err) => err);
      expect(InBandSupersededError.is(error)).toBe(true);
      expect(error.status).toBe(412);
      const missing = await storage.runs.get(runId).catch((err) => err);
      expect(WorkflowRunNotFoundError.is(missing)).toBe(true);
      expect(await listAll(storage, runId)).toEqual([]);

      // The count a creation starts from still creates and starts the run.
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
      expect((await listAll(storage, runId)).map((event) => event.eventType)).toEqual([
        'run_created',
        'run_started',
      ]);
    });
  });
}

/**
 * Verifies spec 9 plain-append step/wait rules and confirms spec 8 runs keep
 * their entity-guarded rules untouched.
 */
export function spec9EventRulesTests(options: Spec9StorageTestOptions) {
  describe('spec 9 event rules (and spec 8 preservation)', () => {
    let storage: Storage;
    let cleanup: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      const created = await options.createStorage();
      storage = created.storage;
      cleanup = created.cleanup;
    });

    afterAll(async () => {
      await cleanup?.();
    });

    test('spec 9 accepts step_completed for unknown step and duplicate step_completed', async () => {
      const runId = await createSpecRun(storage, SPEC9, 'spec9-plain-append');
      const stepId = `step_unknown_${Date.now()}`;

      const first = await storage.events.create(
        runId,
        {
          eventType: 'step_completed',
          correlationId: stepId,
          specVersion: SPEC9,
          eventData: { result: new Uint8Array([1]) },
        },
        { inBand: false }
      );
      expect(first.event?.eventType).toBe('step_completed');

      const second = await storage.events.create(
        runId,
        {
          eventType: 'step_completed',
          correlationId: stepId,
          specVersion: SPEC9,
          eventData: { result: new Uint8Array([2]) },
        },
        { inBand: false }
      );
      expect(second.event?.eventType).toBe('step_completed');
    });

    test('spec 9 projects an inline step_started with its input and no synthetic step_created', async () => {
      const runId = await createSpecRun(storage, SPEC9, 'spec9-inline-step');
      const stepId = `step_inline_${Date.now()}`;

      await storage.events.create(
        runId,
        {
          eventType: 'step_started',
          correlationId: stepId,
          specVersion: SPEC9,
          eventData: {
            stepName: 'compute',
            workflowName: 'spec9-inline-step',
            input: new Uint8Array([10, 20, 30]),
            inline: true,
            attempt: 1,
          },
        },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
      );

      const events = await listAll(storage, runId);
      expect(events.map((e) => e.eventType)).toEqual(['run_created', 'step_started']);

      const step = await storage.steps.get(runId, stepId);
      expect(step.stepId).toBe(stepId);
      expect(step.stepName).toBe('compute');
      expect(step.status).toBe('running');
      expect(step.attempt).toBe(1);
      expect([...new Uint8Array(step.input as Uint8Array)]).toEqual([10, 20, 30]);
    });

    test('spec 9 terminal run refuses scheduling appends and accepts outcome appends', async () => {
      const runId = await createSpecRun(storage, SPEC9, 'spec9-terminal');
      let seq = IN_BAND_SEQ_AT_RUN_CREATION;

      await storage.events.create(
        runId,
        { eventType: 'run_started', specVersion: SPEC9 },
        { inBand: true, expectedSeqInBand: seq++ }
      );
      await storage.events.create(
        runId,
        {
          eventType: 'run_completed',
          specVersion: SPEC9,
          eventData: { output: new Uint8Array([1]) },
        },
        { inBand: true, expectedSeqInBand: seq++ }
      );

      const stepId = `step_after_${Date.now()}`;
      const waitId = `wait_after_${Date.now()}`;

      // Scheduling events -> RunExpiredError.
      for (const req of [
        {
          eventType: 'step_created' as const,
          correlationId: stepId,
          specVersion: SPEC9,
          eventData: { stepName: 's', input: new Uint8Array([1]) },
        },
        {
          eventType: 'step_started' as const,
          correlationId: stepId,
          specVersion: SPEC9,
          eventData: { stepName: 's', attempt: 1 },
        },
        {
          eventType: 'step_retrying' as const,
          correlationId: stepId,
          specVersion: SPEC9,
          eventData: { error: new Uint8Array([1]) },
        },
        {
          eventType: 'wait_created' as const,
          correlationId: waitId,
          specVersion: SPEC9,
          eventData: { resumeAt: new Date(Date.now() + 1000) },
        },
      ]) {
        const err = await storage.events
          .create(runId, req, { inBand: false })
          .catch((e) => e);
        expect(RunExpiredError.is(err)).toBe(true);
      }

      // Outcomes remain accepted after terminal transition.
      await expect(
        storage.events.create(
          runId,
          {
            eventType: 'step_completed',
            correlationId: stepId,
            specVersion: SPEC9,
            eventData: { result: new Uint8Array([3]) },
          },
          { inBand: false }
        )
      ).resolves.toBeDefined();

      await expect(
        storage.events.create(
          runId,
          {
            eventType: 'step_failed',
            correlationId: `${stepId}_f`,
            specVersion: SPEC9,
            eventData: { error: new Uint8Array([4]) },
          },
          { inBand: false }
        )
      ).resolves.toBeDefined();

      await expect(
        storage.events.create(
          runId,
          {
            eventType: 'wait_completed',
            correlationId: waitId,
            specVersion: SPEC9,
            eventData: { resumeAt: new Date() },
          },
          { inBand: true, expectedSeqInBand: seq++ }
        )
      ).resolves.toBeDefined();
    });

    test('spec 8 runs keep entity refusals while still reporting list snapshots', async () => {
      const runId = await createSpecRun(storage, SPEC8, 'spec8-preserved');
      const stepId = `step_spec8_${Date.now()}`;

      // Unknown step -> 404.
      const notFound = await storage.events
        .create(runId, {
          eventType: 'step_completed',
          correlationId: stepId,
          specVersion: SPEC8,
          eventData: { result: new Uint8Array([1]) },
        })
        .catch((e) => e);
      expect(WorkflowWorldError.is(notFound)).toBe(true);
      expect(notFound.status).toBe(404);

      await storage.events.create(runId, {
        eventType: 'step_created',
        correlationId: stepId,
        specVersion: SPEC8,
        eventData: { stepName: 's', input: new Uint8Array([1]) },
      });
      await storage.events.create(runId, {
        eventType: 'step_completed',
        correlationId: stepId,
        specVersion: SPEC8,
        eventData: { result: new Uint8Array([1]) },
      });

      // Duplicate step_completed -> EntityConflictError.
      const dup = await storage.events
        .create(runId, {
          eventType: 'step_completed',
          correlationId: stepId,
          specVersion: SPEC8,
          eventData: { result: new Uint8Array([2]) },
        })
        .catch((e) => e);
      expect(EntityConflictError.is(dup)).toBe(true);

      const page = await storage.events.list({ runId });
      expect(page.snapshot).toEqual({ seq: 3, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION });
    });

    test("the run's spec version picks the rules, not the event's stamp", async () => {
      const runId = await createSpecRun(storage, SPEC9, 'spec9-run-decides');
      const stepCreated = {
        eventType: 'step_created' as const,
        correlationId: `step_stamped_8_${Date.now()}`,
        specVersion: SPEC8,
        eventData: { stepName: 'stamped', input: new Uint8Array([1]) },
      };

      await storage.events.create(runId, stepCreated, {
        inBand: true,
        expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
      });
      const duplicate = await storage.events.create(runId, stepCreated, {
        inBand: true,
        expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1,
      });
      expect(duplicate.allocated).toBe(1);
    });

    test('spec 9 refuses a step_started whose attempt is not a positive integer, and writes nothing', async () => {
      const runId = await createSpecRun(storage, SPEC9, 'spec9-step-attempt');
      const stepId = `step_attempt_${Date.now()}`;
      const startWith = (attempt: number) => ({
        eventType: 'step_started' as const,
        correlationId: stepId,
        specVersion: SPEC9,
        eventData: { stepName: 'attempt', input: new Uint8Array([1]), inline: true, attempt },
      });

      for (const attempt of [1.5, 0, -1, Number.NaN]) {
        const error = await storage.events
          .create(runId, startWith(attempt), {
            inBand: true,
            expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
          })
          .catch((err) => err);
        expect(WorkflowWorldError.is(error), `attempt ${attempt}`).toBe(true);
        expect(error.status).toBe(400);
      }
      expect((await listAll(storage, runId)).map((event) => event.eventType)).toEqual([
        'run_created',
      ]);

      // Nothing was consumed: the same count still takes a valid start.
      const started = await storage.events.create(runId, startWith(1), {
        inBand: true,
        expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
      });
      expect(started.allocated).toBe(1);
      const restarted = await storage.events.create(runId, startWith(2), {
        inBand: true,
        expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1,
      });
      expect(restarted.allocated).toBe(1);
      expect((await storage.steps.get(runId, stepId)).attempt).toBe(2);
    });
  });
}

/**
 * Hammers concurrent in-band and out-of-band writes while reading pages and
 * checks that every returned snapshot's (seq, seqInBand) came from a single
 * consistent point in the log.
 */
export function snapshotOrderTests(options: Spec9StorageTestOptions) {
  describe('spec 9 snapshot consistency', () => {
    let storage: Storage;
    let cleanup: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      const created = await options.createStorage();
      storage = created.storage;
      cleanup = created.cleanup;
    });

    afterAll(async () => {
      await cleanup?.();
    });

    test('list snapshots are atomic with respect to concurrent in-band and out-of-band writes', async () => {
      const runId = await createSpecRun(storage, SPEC9, 'snapshot-order');

      const snapshots: Array<{ seq: number; seqInBand: number }> = [];
      let done = false;

      const inBandWriter = (async () => {
        let expected = IN_BAND_SEQ_AT_RUN_CREATION;
        for (let i = 0; i < 15; i++) {
          await storage.events.create(
            runId,
            {
              eventType: 'attr_set',
              specVersion: SPEC9,
              eventData: {
                changes: [{ key: 'tag', value: `ib:${i}` }],
                writer: { type: 'workflow' },
              },
            },
            { inBand: true, expectedSeqInBand: expected }
          );
          expected += 1;
        }
      })();

      const outOfBandWriter = Promise.all(
        Array.from({ length: 15 }, (_, i) =>
          storage.events.create(
            runId,
            {
              eventType: 'attr_set',
              specVersion: SPEC9,
              eventData: {
                changes: [{ key: 'oob', value: `oob:${i}` }],
                writer: { type: 'workflow' },
              },
            },
            { inBand: false }
          )
        )
      );

      const reader = (async () => {
        while (!done) {
          const page = await storage.events.list({
            runId,
            pagination: { limit: 3, sortOrder: 'asc' },
          });
          expect(page.snapshot).toBeDefined();
          snapshots.push(page.snapshot!);
        }
      })();

      await Promise.all([inBandWriter, outOfBandWriter]);
      done = true;
      await reader;

      const all = await listAll(storage, runId);
      expect(all).toHaveLength(1 + 15 + 15);

      const inBandSlots = new Set<number>();
      for (const ev of all) {
        const slot = eventIdToSlot(ev.eventId);
        expect(slot).not.toBeNull();
        if (slot === null) continue;
        if (ev.eventType === 'run_created') {
          inBandSlots.add(slot);
        } else if (ev.eventType === 'attr_set') {
          const changes = (ev.eventData as { changes?: Array<{ key: string }> })?.changes;
          if (changes?.some((c) => c.key === 'tag')) {
            inBandSlots.add(slot);
          }
        }
      }

      expect(snapshots.length).toBeGreaterThan(0);
      for (const snap of snapshots) {
        expect(snap.seq).toBeGreaterThanOrEqual(1);
        expect(snap.seq).toBeLessThanOrEqual(all.length);
        let countedUpToSeq = 0;
        for (const s of inBandSlots) {
          if (s <= snap.seq) countedUpToSeq++;
        }
        expect(snap.seqInBand).toBe(countedUpToSeq);
      }
    });
  });
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Verifies spec 9 queue semantics against a real HTTP handler:
 * - deliveryCount and attempt on delayed redelivery vs handoff (timeoutSeconds: 0)
 * - per-run gate for spec 9 orchestrator messages (while step messages run alongside)
 * - spec 8 orchestrator messages are not gated
 * - live deduplication for spec 9 keyed sends
 */
export function spec9QueueTests(options: Spec9QueueTestOptions) {
  describe('spec 9 queue rules', () => {
    let queue: Queue;
    let cleanup: (() => Promise<void>) | undefined;
    let server: ReturnType<typeof createServer>;
    let activeHandler: (
      message: unknown,
      meta: {
        attempt: number;
        deliveryCount?: number;
        queueName: ValidQueueName;
        messageId: MessageId;
      }
    ) => Promise<unknown>;

    beforeAll(async () => {
      activeHandler = async () => undefined;
      let routeHandler: ((req: Request) => Promise<Response>) | undefined;

      server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        if (!routeHandler || req.url !== WORKFLOW_FLOW_ROUTE) {
          res.statusCode = 404;
          res.end('not found');
          return;
        }
        const bodyText = await readRequestBody(req);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(', '));
        }
        const request = new Request(`http://127.0.0.1${req.url}`, {
          method: req.method,
          headers,
          body: bodyText,
        });
        const response = await routeHandler(request);
        res.statusCode = response.status;
        response.headers.forEach((val, key) => res.setHeader(key, val));
        res.end(await response.text());
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;

      const created = await options.createQueue(baseUrl);
      queue = created.queue;
      cleanup = created.cleanup;
      routeHandler = queue.createQueueHandler('__wkf_workflow_', (msg, meta) =>
        activeHandler(msg, meta)
      );
      await created.start();
    });

    afterAll(async () => {
      await cleanup?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    test('delayed redelivery keeps messageId and increments attempt and deliveryCount', async () => {
      const seen: Array<{ messageId: string; attempt: number; deliveryCount?: number }> = [];
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });

      activeHandler = async (_msg, meta) => {
        seen.push({
          messageId: meta.messageId,
          attempt: meta.attempt,
          deliveryCount: meta.deliveryCount,
        });
        if (seen.length === 1) {
          return { timeoutSeconds: 0.05 };
        }
        resolveDone();
        return undefined;
      };

      const { messageId } = await queue.queue('__wkf_workflow_redeliver' as ValidQueueName, {
        runId: `wrun_redeliver_${Date.now()}`,
        runSpecVersion: SPEC9,
      } as any);

      await done;
      expect(seen).toEqual([
        { messageId, attempt: 1, deliveryCount: 1 },
        { messageId, attempt: 2, deliveryCount: 2 },
      ]);
    });

    test('spec 9 handoff (timeoutSeconds: 0) increments deliveryCount without incrementing attempt', async () => {
      const seen: Array<{ messageId: string; attempt: number; deliveryCount?: number }> = [];
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });

      activeHandler = async (_msg, meta) => {
        seen.push({
          messageId: meta.messageId,
          attempt: meta.attempt,
          deliveryCount: meta.deliveryCount,
        });
        if (seen.length === 1) {
          return { timeoutSeconds: 0 };
        }
        resolveDone();
        return undefined;
      };

      const { messageId } = await queue.queue('__wkf_workflow_handoff' as ValidQueueName, {
        runId: `wrun_handoff_${Date.now()}`,
        runSpecVersion: SPEC9,
      } as any);

      await done;
      expect(seen).toEqual([
        { messageId, attempt: 1, deliveryCount: 1 },
        { messageId, attempt: 1, deliveryCount: 2 },
      ]);
    });

    test('gates spec 9 orchestrator messages per run while step messages of the same run proceed concurrently', async () => {
      const runId = `wrun_gate_${Date.now()}`;
      let activeOrch = 0;
      let maxOrchOverlap = 0;
      let stepRanDuringOrch = false;
      let releaseFirstOrch!: () => void;
      const firstOrchEntered = new Promise<void>((r) => {
        releaseFirstOrch = r;
      });
      let finishFirstOrch!: () => void;
      const firstOrchCanLeave = new Promise<void>((r) => {
        finishFirstOrch = r;
      });

      let orchDone = 0;
      let resolveAll!: () => void;
      const allDone = new Promise<void>((r) => {
        resolveAll = r;
      });

      activeHandler = async (msg) => {
        const payload = msg as { runId?: string; stepId?: string };
        if (payload.stepId) {
          if (activeOrch > 0) stepRanDuringOrch = true;
          finishFirstOrch();
          return undefined;
        }
        activeOrch += 1;
        maxOrchOverlap = Math.max(maxOrchOverlap, activeOrch);
        if (orchDone === 0) {
          releaseFirstOrch();
          await firstOrchCanLeave;
        }
        await new Promise((r) => setTimeout(r, 30));
        activeOrch -= 1;
        orchDone += 1;
        if (orchDone === 2) resolveAll();
        return undefined;
      };

      await queue.queue('__wkf_workflow_gate' as ValidQueueName, {
        runId,
        runSpecVersion: SPEC9,
      } as any);
      await firstOrchEntered;

      // Second orchestrator message must wait; step message must run immediately.
      await queue.queue('__wkf_workflow_gate' as ValidQueueName, {
        runId,
        runSpecVersion: SPEC9,
      } as any);
      await queue.queue('__wkf_workflow_gate_step' as ValidQueueName, {
        runId,
        stepId: `step_${Date.now()}`,
        runSpecVersion: SPEC9,
      } as any);

      await allDone;
      expect(maxOrchOverlap).toBe(1);
      expect(stepRanDuringOrch).toBe(true);
    });

    test('dedupes keyed spec 9 sends while the first message is live and allows reuse after ack', async () => {
      const key = `step_live_key_${Date.now()}`;
      let deliveries = 0;
      let releaseStep!: () => void;
      const stepEntered = new Promise<void>((r) => {
        releaseStep = r;
      });
      let finishStep!: () => void;
      const stepCanLeave = new Promise<void>((r) => {
        finishStep = r;
      });
      let secondDone!: () => void;
      const secondFinished = new Promise<void>((r) => {
        secondDone = r;
      });

      activeHandler = async () => {
        deliveries += 1;
        if (deliveries === 1) {
          releaseStep();
          await stepCanLeave;
          return undefined;
        }
        secondDone();
        return undefined;
      };

      const stepPayload = {
        runId: `wrun_dedupe_${Date.now()}`,
        stepId: `step_dedupe_${Date.now()}`,
        runSpecVersion: SPEC9,
      };

      const first = await queue.queue('__wkf_workflow_dedupe' as ValidQueueName, stepPayload as any, {
        idempotencyKey: key,
      });
      await stepEntered;

      // Duplicate while first is in flight returns first messageId.
      const dup = await queue.queue('__wkf_workflow_dedupe' as ValidQueueName, stepPayload as any, {
        idempotencyKey: key,
      });
      expect(dup.messageId).toBe(first.messageId);

      finishStep();
      // Give the queue a tick to finish acking and clear the live key.
      await new Promise((r) => setTimeout(r, 80));
      expect(deliveries).toBe(1);

      // Once acked, the key is free for a new message.
      const after = await queue.queue('__wkf_workflow_dedupe' as ValidQueueName, stepPayload as any, {
        idempotencyKey: key,
      });
      expect(after.messageId).not.toBe(first.messageId);
      await secondFinished;
      expect(deliveries).toBe(2);
    });

    test('an empty idempotency key never dedupes a spec 9 send', async () => {
      const delivered = new Set<string>();
      let firstEntered!: () => void;
      const firstInFlight = new Promise<void>((r) => {
        firstEntered = r;
      });
      let releaseFirst!: () => void;
      const firstCanLeave = new Promise<void>((r) => {
        releaseFirst = r;
      });
      let allDelivered!: () => void;
      const threeDelivered = new Promise<void>((r) => {
        allDelivered = r;
      });

      activeHandler = async (_msg, meta) => {
        delivered.add(meta.messageId);
        if (delivered.size === 1) {
          firstEntered();
          await firstCanLeave;
        }
        if (delivered.size === 3) allDelivered();
        return undefined;
      };

      const stepPayload = {
        runId: `wrun_empty_key_${Date.now()}`,
        stepId: `step_empty_key_${Date.now()}`,
        runSpecVersion: SPEC9,
      };
      const send = () =>
        queue.queue('__wkf_workflow_empty_key' as ValidQueueName, stepPayload as any, {
          idempotencyKey: '',
        });

      const first = await send();
      await firstInFlight;
      const whileLive = await send().finally(releaseFirst);
      expect(whileLive.messageId).not.toBe(first.messageId);
      // Let the first delivery's ack land before sending again.
      await new Promise((r) => setTimeout(r, 80));
      const afterAck = await send();
      expect(new Set([first.messageId, whileLive.messageId, afterAck.messageId]).size).toBe(3);

      await threeDelivered;
      expect(delivered).toEqual(
        new Set([first.messageId, whileLive.messageId, afterAck.messageId])
      );
    });
  });
}
