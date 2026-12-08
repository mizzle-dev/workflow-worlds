/**
 * Unit tests for the shared pure spec 9 rules module.
 */

import { describe, expect, test } from 'vitest';
import {
  InBandSupersededError,
  RunExpiredError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  QUEUE_MIN_STEP_REDELIVERY_SPAN_MS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import {
  NON_FINITE_TIMEOUT_SECONDS,
  attemptOf,
  classifyMessage,
  dedupeMode,
  eventTime,
  failureBackoffMs,
  fenceFor,
  interpretHandlerResult,
  normalizeHandlerTimeoutSeconds,
  parseFence,
  parseTimeoutSecondsBody,
  refuseStaleFirst,
  runModel,
  spec9AppendRefusal,
} from '../dist/spec9.js';

const SPEC9 = SPEC_VERSION_SINGLE_ORCHESTRATOR;

describe('spec9 pure rules', () => {
  test('runModel classifies spec versions cleanly', () => {
    expect(runModel(undefined)).toBe('legacy');
    expect(runModel(1)).toBe('legacy');
    expect(runModel(2)).toBe('pre-slot');
    expect(runModel(5)).toBe('pre-slot');
    expect(runModel(6)).toBe('per-entity');
    expect(runModel(8)).toBe('per-entity');
    expect(runModel(9)).toBe('single-orchestrator');
    expect(runModel(10)).toBe('single-orchestrator');
  });

  test('parseFence validates expectedSeqInBand and exempts run_created', () => {
    const runCreated = {
      eventType: 'run_created' as const,
      specVersion: SPEC9,
      eventData: { deploymentId: 'd', workflowName: 'w', input: [] },
    };
    expect(parseFence(runCreated, { inBand: true })).toEqual({ kind: 'out-of-band' });

    const waitCreated = {
      eventType: 'wait_created' as const,
      correlationId: 'w1',
      specVersion: SPEC9,
      eventData: { resumeAt: new Date() },
    };
    expect(parseFence(waitCreated)).toEqual({ kind: 'out-of-band' });
    expect(parseFence(waitCreated, { inBand: false })).toEqual({ kind: 'out-of-band' });
    expect(parseFence(waitCreated, { inBand: true, expectedSeqInBand: 3 })).toEqual({
      kind: 'in-band',
      expectedSeqInBand: 3,
    });

    for (const bad of [undefined, -1, 1.5, NaN, Infinity]) {
      expect(() =>
        parseFence(waitCreated, { inBand: true, expectedSeqInBand: bad as number })
      ).toThrow(WorkflowWorldError);
    }
  });

  test('fenceFor binds slot-numbered runs (single-orchestrator and per-entity)', () => {
    const inBand = { kind: 'in-band' as const, expectedSeqInBand: 2 };
    expect(fenceFor('single-orchestrator', inBand)).toEqual(inBand);
    expect(fenceFor('per-entity', inBand)).toEqual(inBand);
    expect(fenceFor('pre-slot', inBand)).toEqual({ kind: 'out-of-band' });
    expect(fenceFor('legacy', inBand)).toEqual({ kind: 'out-of-band' });
  });

  test('eventTime uses occurredAt only for in-band writes', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const occurredAt = new Date('2025-12-31T23:00:00.000Z');
    expect(eventTime({ kind: 'out-of-band' }, { occurredAt }, now)).toEqual(now);
    expect(
      eventTime({ kind: 'in-band', expectedSeqInBand: 1 }, { occurredAt }, now)
    ).toEqual(occurredAt);
    expect(eventTime({ kind: 'in-band', expectedSeqInBand: 1 }, undefined, now)).toEqual(now);
  });

  test('refuseStaleFirst translates to 412 when count moved and keeps original otherwise', async () => {
    const fence = { kind: 'in-band' as const, expectedSeqInBand: 2 };
    const boom = new Error('entity conflict');

    await expect(
      refuseStaleFirst('wrun_1', fence, async () => ({ seq: 5, seqInBand: 3 }), async () => {
        throw boom;
      })
    ).rejects.toSatisfy((e: unknown) => InBandSupersededError.is(e));

    await expect(
      refuseStaleFirst('wrun_1', fence, async () => ({ seq: 4, seqInBand: 2 }), async () => {
        throw boom;
      })
    ).rejects.toBe(boom);
  });

  test('spec9AppendRefusal enforces live-run and in-band wait_completed', () => {
    const completedRun = { runId: 'wrun_1', status: 'completed' as const };
    const runningRun = { runId: 'wrun_1', status: 'running' as const };

    expect(
      RunExpiredError.is(
        spec9AppendRefusal(
          completedRun,
          { eventType: 'step_started', correlationId: 's1', specVersion: SPEC9 },
          { kind: 'out-of-band' }
        )
      )
    ).toBe(true);

    expect(
      spec9AppendRefusal(
        completedRun,
        {
          eventType: 'step_completed',
          correlationId: 's1',
          specVersion: SPEC9,
          eventData: { result: 1 },
        },
        { kind: 'out-of-band' }
      )
    ).toBeUndefined();

    const waitErr = spec9AppendRefusal(
      runningRun,
      {
        eventType: 'wait_completed',
        correlationId: 'w1',
        specVersion: SPEC9,
        eventData: { resumeAt: new Date() },
      },
      { kind: 'out-of-band' }
    );
    expect(waitErr).toMatchObject({ status: 409, code: 'wait-completion-in-band-only' });
  });

  test('queue classification, handler results, attempt derivation, and retry span', () => {
    expect(classifyMessage({ runId: 'wrun_1', runSpecVersion: SPEC9 })).toEqual({
      kind: 'orchestrator9',
      runId: 'wrun_1',
    });
    expect(
      classifyMessage({ runId: 'wrun_1', stepId: 'step_1', runSpecVersion: SPEC9 })
    ).toEqual({ kind: 'step9' });
    expect(classifyMessage({ runId: 'wrun_1', runSpecVersion: 8 })).toEqual({ kind: 'legacy' });

    expect(interpretHandlerResult({ kind: 'orchestrator9', runId: 'r' }, { ok: true, timeoutSeconds: 0 })).toEqual({
      kind: 'handoff',
    });
    expect(interpretHandlerResult({ kind: 'legacy' }, { ok: true, timeoutSeconds: 0 })).toEqual({
      kind: 'redeliver',
      delayMs: 0,
    });
    expect(interpretHandlerResult({ kind: 'step9' }, { ok: true, timeoutSeconds: -1 })).toEqual({
      kind: 'ack',
    });
    expect(
      interpretHandlerResult({ kind: 'step9' }, { ok: true, timeoutSeconds: Number.POSITIVE_INFINITY })
    ).toEqual({ kind: 'redeliver', delayMs: NON_FINITE_TIMEOUT_SECONDS * 1000 });

    expect(normalizeHandlerTimeoutSeconds({ timeoutSeconds: Number.NaN })).toBe(
      NON_FINITE_TIMEOUT_SECONDS
    );
    expect(normalizeHandlerTimeoutSeconds({ timeoutSeconds: -5 })).toBeUndefined();
    expect(normalizeHandlerTimeoutSeconds({ timeoutSeconds: 0 })).toBe(0);
    expect(parseTimeoutSecondsBody('{"timeoutSeconds":0}')).toBe(0);
    expect(parseTimeoutSecondsBody('not json')).toBeUndefined();

    expect(attemptOf({ deliveryCount: 5, handoffs: 3 })).toBe(2);

    // Spec 9 retry span must exceed QUEUE_MIN_STEP_REDELIVERY_SPAN_MS.
    let totalMs = 0;
    for (let f = 1; f < 100; f++) {
      const b = failureBackoffMs({ kind: 'step9' }, f);
      if (b === 'give-up') break;
      totalMs += b;
    }
    expect(totalMs).toBeGreaterThanOrEqual(QUEUE_MIN_STEP_REDELIVERY_SPAN_MS);

    expect(dedupeMode({ kind: 'step9' }, 'k')).toBe('while-live');
    expect(dedupeMode({ kind: 'legacy' }, 'k')).toBe('ttl-5s');
    expect(dedupeMode({ kind: 'step9' }, undefined)).toBe('none');
  });
});
