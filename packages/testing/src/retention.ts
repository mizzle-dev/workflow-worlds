/**
 * Run Retention Test Suite
 *
 * `start({ experimental_retention: 0 })` seeds the reserved `$retention: '0'`
 * attribute. When such a run reaches a terminal status, the World deletes its
 * user data: the payloads of the run, its steps, its events and its hooks,
 * and its stream chunks. What describes the run stays: status, timestamps,
 * error codes and the event log's shape. The run's `expiredAt` moves to the
 * moment of the purge, and each purged payload reads back as the expired
 * stub `{ expiredAt }` that the CLI and web UI render as `<data expired>`.
 *
 * A purge rewrites payloads only. On a spec 9 run the event log's positions
 * and in-band count stay as they were, so the fence keeps refusing stale
 * writers and keeps counting current ones after the purge.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { InBandSupersededError } from '@workflow/errors';
import {
  getEventDataRefFields,
  RETENTION_ATTRIBUTE,
  RETENTION_ZERO,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type Event,
  type Storage,
  type Streamer,
  type WorkflowRun,
} from '@workflow/world';

export interface RetentionTestOptions {
  /**
   * Factory for a World's storage and streams. Both must share one backend,
   * because a run's purge also deletes its stream chunks.
   */
  createWorld: () => Promise<{ world: Storage & Streamer; cleanup?: () => Promise<void> }>;
  /** The spec version the suite's runs and events carry. Defaults to `SPEC_VERSION_CURRENT`. */
  specVersion?: number;
}

const SECRET = 'retention-secret';

function stubFor(run: WorkflowRun) {
  return { expiredAt: run.expiredAt!.toISOString() };
}

export function retentionTests(options: RetentionTestOptions) {
  const specVersion = options.specVersion ?? SPEC_VERSION_CURRENT;
  describe(`run retention (spec ${specVersion})`, () => {
    let world: Storage & Streamer;
    let cleanup: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      const result = await options.createWorld();
      world = result.world;
      cleanup = result.cleanup;
    });

    afterAll(async () => {
      await cleanup?.();
    });

    async function createRun(attributes?: Record<string, string>): Promise<string> {
      const result = await world.events.create(null, {
        eventType: 'run_created',
        specVersion,
        eventData: {
          deploymentId: 'test-deployment',
          workflowName: 'retention-workflow',
          input: [SECRET, 'run-input'],
          ...(attributes ? { attributes, allowReservedAttributes: true as const } : {}),
        },
      });
      const runId = result.run!.runId;
      await world.events.create(runId, { eventType: 'run_started', specVersion });
      return runId;
    }

    async function event(
      runId: string,
      eventType: string,
      correlationId?: string,
      eventData?: unknown,
      params?: Parameters<Storage['events']['create']>[2]
    ) {
      return world.events.create(
        runId,
        {
          eventType,
          specVersion,
          ...(correlationId ? { correlationId } : {}),
          ...(eventData !== undefined ? { eventData } : {}),
        } as Parameters<Storage['events']['create']>[1],
        params
      );
    }

    /** A run with a completed step, a resumed hook and a closed stream. */
    async function populate(runId: string): Promise<{ stepId: string; streamName: string }> {
      const stepId = `step_${runId}`;
      const hookId = `hook_${runId}`;
      const streamName = `stream_${runId}`;
      await event(runId, 'step_created', stepId, { stepName: 'secretStep', input: [SECRET, 'step-input'] });
      await event(runId, 'step_started', stepId, {});
      await event(runId, 'step_completed', stepId, { result: [SECRET, 'step-output'] });
      await event(runId, 'hook_created', hookId, { token: `token_${runId}`, metadata: [SECRET, 'hook-metadata'] });
      await event(runId, 'hook_received', hookId, { payload: [SECRET, 'hook-payload'] });
      await world.streams.write(runId, streamName, new TextEncoder().encode(`${SECRET} stream-chunk`));
      await world.streams.close(runId, streamName);
      return { stepId, streamName };
    }

    async function allEvents(runId: string): Promise<Event[]> {
      const result = await world.events.list({ runId, pagination: { limit: 1000, sortOrder: 'asc' } });
      return result.data;
    }

    /** Every payload-bearing event field that still holds a value. */
    function payloads(events: Event[]): unknown[] {
      return events.flatMap((e) => {
        const eventData = (e as { eventData?: Record<string, unknown> }).eventData ?? {};
        return getEventDataRefFields(e.eventType)
          .map((field) => eventData[field])
          .filter((value) => value !== undefined);
      });
    }

    function expectNoSecret(value: unknown): void {
      expect(JSON.stringify(value) ?? '').not.toContain(SECRET);
    }

    test('zero retention purges a completed run and keeps its record', async () => {
      const runId = await createRun({ [RETENTION_ATTRIBUTE]: RETENTION_ZERO });
      const { stepId, streamName } = await populate(runId);
      const eventTypesBefore = (await allEvents(runId)).map((e) => e.eventType);
      const before = Date.now();
      await event(runId, 'run_completed', undefined, { output: [SECRET, 'run-output'] });

      const run = await world.runs.get(runId);
      expect(run.status).toBe('completed');
      expect(run.startedAt).toBeInstanceOf(Date);
      expect(run.completedAt).toBeInstanceOf(Date);
      expect(run.expiredAt).toBeInstanceOf(Date);
      expect(run.expiredAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(run.expiredAt!.getTime()).toBeLessThanOrEqual(Date.now());
      expect(run.attributes[RETENTION_ATTRIBUTE]).toBe(RETENTION_ZERO);
      const stub = stubFor(run);
      expect(run.input).toEqual(stub);
      expect(run.output).toEqual(stub);

      const step = await world.steps.get(runId, stepId);
      expect(step.status).toBe('completed');
      expect(step.stepName).toBe('secretStep');
      expect(step.input).toEqual(stub);
      expect(step.output).toEqual(stub);

      const events = await allEvents(runId);
      expect(events.map((e) => e.eventType)).toEqual([...eventTypesBefore, 'run_completed']);
      const scrubbed = payloads(events);
      expect(scrubbed.length).toBeGreaterThanOrEqual(6);
      for (const value of scrubbed) expect(value).toEqual(stub);
      expectNoSecret(events);

      const hooks = await world.hooks.list({ runId });
      expectNoSecret(hooks.data);

      const chunks = await world.streams.getChunks(runId, streamName);
      expect(chunks.data).toHaveLength(0);
      expect(chunks.done).toBe(true);
    });

    test('zero retention purges a failed run and keeps its error code', async () => {
      const runId = await createRun({ [RETENTION_ATTRIBUTE]: RETENTION_ZERO });
      await event(runId, 'run_failed', undefined, {
        error: { message: SECRET, stack: SECRET },
        errorCode: 'USER_ERROR',
      });

      const run = await world.runs.get(runId);
      expect(run.status).toBe('failed');
      expect(run.errorCode).toBe('USER_ERROR');
      expect(run.error).toEqual(stubFor(run));
      expect(run.input).toEqual(stubFor(run));
      expectNoSecret(await allEvents(runId));
    });

    test('zero retention purges a cancelled run without inventing an output', async () => {
      const runId = await createRun({ [RETENTION_ATTRIBUTE]: RETENTION_ZERO });
      await event(runId, 'run_cancelled');

      const run = await world.runs.get(runId);
      expect(run.status).toBe('cancelled');
      expect(run.input).toEqual(stubFor(run));
      expect(run.output).toBeUndefined();
    });

    test('a step that settles after the purge is purged too', async () => {
      const runId = await createRun({ [RETENTION_ATTRIBUTE]: RETENTION_ZERO });
      const stepId = `late_${runId}`;
      await event(runId, 'step_created', stepId, { stepName: 'lateStep', input: [SECRET] });
      await event(runId, 'step_started', stepId, {});
      await event(runId, 'run_completed', undefined, { output: [SECRET] });
      await event(runId, 'step_completed', stepId, { result: [SECRET, 'late-output'] });

      const run = await world.runs.get(runId);
      const step = await world.steps.get(runId, stepId);
      expect(step.status).toBe('completed');
      expect(step.output).toEqual(stubFor(run));
      expectNoSecret(await allEvents(runId));
    });

    test('a stream written after the purge keeps no data', async () => {
      const runId = await createRun({ [RETENTION_ATTRIBUTE]: RETENTION_ZERO });
      const { streamName } = await populate(runId);
      await event(runId, 'run_completed', undefined, { output: [SECRET] });

      const lateStream = `late_${runId}`;
      await world.streams.write(runId, streamName, new TextEncoder().encode(SECRET));
      await world.streams.write(runId, lateStream, new TextEncoder().encode(SECRET));
      await world.streams.writeMulti?.(runId, lateStream, [new TextEncoder().encode(SECRET)]);

      for (const name of [streamName, lateStream]) {
        const chunks = await world.streams.getChunks(runId, name);
        expect(chunks.data).toHaveLength(0);
      }
    });

    test('a reader following an open stream ends when the run is purged', async () => {
      const runId = await createRun({ [RETENTION_ATTRIBUTE]: RETENTION_ZERO });
      const streamName = `open_${runId}`;
      await world.streams.write(runId, streamName, new TextEncoder().encode('first'));
      await world.streams.write(runId, streamName, new TextEncoder().encode('second'));
      const reader = (await world.streams.get(runId, streamName)).getReader();
      let received = '';
      while (!received.endsWith('second')) {
        const { value, done } = await reader.read();
        if (done) break;
        received += new TextDecoder().decode(value);
      }
      expect(received).toBe('firstsecond');

      await event(runId, 'run_failed', undefined, { error: { message: SECRET } });

      const ended = await Promise.race([
        (async () => {
          for (;;) {
            const { done } = await reader.read();
            if (done) return true;
          }
        })(),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 5_000)),
      ]);
      await reader.cancel().catch(() => {});
      expect(ended).toBe(true);
    }, 15_000);

    test('a failed step keeps its status and loses its error', async () => {
      const runId = await createRun({ [RETENTION_ATTRIBUTE]: RETENTION_ZERO });
      const stepId = `failed_${runId}`;
      await event(runId, 'step_created', stepId, { stepName: 'failingStep', input: [SECRET] });
      await event(runId, 'step_started', stepId, {});
      await event(runId, 'step_failed', stepId, { error: { message: SECRET } });
      await event(runId, 'run_failed', undefined, { error: { message: SECRET }, errorCode: 'STEP_FAILED' });

      const run = await world.runs.get(runId);
      const step = await world.steps.get(runId, stepId);
      expect(step.status).toBe('failed');
      expect(step.error).toEqual(stubFor(run));
      expect(run.errorCode).toBe('STEP_FAILED');
    });

    test.skipIf(specVersion < SPEC_VERSION_SINGLE_ORCHESTRATOR)(
      'the in-band fence counts on after the purge',
      async () => {
        const runId = await createRun({ [RETENTION_ATTRIBUTE]: RETENTION_ZERO });
        const stepId = `fenced_${runId}`;
        await event(runId, 'step_created', stepId, { stepName: 'fencedStep', input: [SECRET] });
        await event(runId, 'step_started', stepId, {});
        const snapshot = async () => (await world.events.list({ runId })).snapshot;
        const before = (await snapshot())!;

        const completed = await event(runId, 'run_completed', undefined, { output: [SECRET] }, {
          inBand: true,
          expectedSeqInBand: before.seqInBand,
        });
        expect(completed.allocated).toBe(1);
        const purged = await world.runs.get(runId);
        expect(purged.expiredAt).toBeInstanceOf(Date);
        expect(await snapshot()).toEqual({ seq: before.seq + 1, seqInBand: before.seqInBand + 1 });

        const stale = await event(runId, 'step_completed', stepId, { result: [SECRET] }, {
          inBand: true,
          expectedSeqInBand: before.seqInBand,
        }).catch((error: unknown) => error);
        expect(InBandSupersededError.is(stale)).toBe(true);
        expect(await snapshot()).toEqual({ seq: before.seq + 1, seqInBand: before.seqInBand + 1 });

        const settled = await event(runId, 'step_completed', stepId, { result: [SECRET, 'late'] }, {
          inBand: true,
          expectedSeqInBand: before.seqInBand + 1,
        });
        expect(settled.allocated).toBe(1);
        expect(await snapshot()).toEqual({ seq: before.seq + 2, seqInBand: before.seqInBand + 2 });
        const step = await world.steps.get(runId, stepId);
        expect(step.status).toBe('completed');
        expect(step.output).toEqual(stubFor(purged));
        expectNoSecret(await allEvents(runId));
      }
    );

    test.each([
      ['no retention attribute', undefined],
      ['the default retention', { [RETENTION_ATTRIBUTE]: 'default' }],
      ['an unsupported retention value', { [RETENTION_ATTRIBUTE]: '3600' }],
    ])('keeps the data of a run with %s', async (_label, attributes) => {
      const runId = await createRun(attributes);
      const { stepId, streamName } = await populate(runId);
      await event(runId, 'run_completed', undefined, { output: [SECRET, 'run-output'] });

      const run = await world.runs.get(runId);
      expect(run.expiredAt).toBeUndefined();
      expect(run.input).toEqual([SECRET, 'run-input']);
      expect(run.output).toEqual([SECRET, 'run-output']);
      const step = await world.steps.get(runId, stepId);
      expect(step.output).toEqual([SECRET, 'step-output']);
      expect(payloads(await allEvents(runId))).toContainEqual([SECRET, 'hook-payload']);
      const chunks = await world.streams.getChunks(runId, streamName);
      expect(chunks.data).toHaveLength(1);
    });
  });
}
