/**
 * Unit tests for the shared pure spec 10 rate limit rules module.
 */

import { describe, expect, test } from 'vitest';
import { EntityConflictError, TooEarlyError, WorkflowWorldError } from '@workflow/errors';
import {
  RATE_MAX_LATE_WAKES,
  SPEC_VERSION_RATE_LIMITS,
  rateGraceMs,
  rateLateAdmitMaxMs,
  slotToEventId,
  type AnyEventRequest,
  type Event,
} from '@workflow/world';
import { decideRateWrite, planRateWrite, type RatePlan } from '../dist/spec10.js';

const NOW = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
const IN_BAND = { kind: 'in-band' as const, expectedSeqInBand: 1 };
const RUN = { runId: 'wrun_1', status: 'running' as const, specVersion: SPEC_VERSION_RATE_LIMITS };
const CALL = { key: 'k', limit: 1, periodMs: MINUTE, expiresAt: new Date(NOW + 10 * MINUTE) };

function created(slot: number, acquireAt: number, extra: Record<string, unknown> = {}): Event {
  return {
    runId: RUN.runId,
    eventId: slotToEventId(slot),
    eventType: 'rate_created',
    correlationId: 'rate_1',
    createdAt: new Date(NOW),
    eventData: { ...CALL, acquireAt: new Date(acquireAt), ...extra },
  } as Event;
}

function acquire(createdSlot: number): AnyEventRequest {
  return {
    eventType: 'rate_acquired',
    correlationId: 'rate_1',
    eventData: { createdSlot },
  } as AnyEventRequest;
}

const createRequest = {
  eventType: 'rate_created',
  correlationId: 'rate_1',
  eventData: { ...CALL, creatorMessageId: 'msg_1' },
} as AnyEventRequest;

describe('spec10 planRateWrite', () => {
  test('a rate_created plans a reservation of the call', () => {
    expect(planRateWrite(RUN, createRequest, IN_BAND, [], NOW)).toEqual({
      kind: 'reserve',
      call: CALL,
      lateWakes: 0,
      creatorMessageId: 'msg_1',
    });
  });

  test('refusals', () => {
    const status = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as WorkflowWorldError).status;
      }
      return undefined;
    };
    expect(status(() => planRateWrite({ ...RUN, specVersion: 9 }, createRequest, IN_BAND, [], NOW))).toBe(400);
    expect(status(() => planRateWrite(RUN, createRequest, { kind: 'out-of-band' }, [], NOW))).toBe(400);
    expect(
      status(() =>
        planRateWrite(RUN, { ...createRequest, eventType: 'rate_failed' } as unknown as AnyEventRequest, IN_BAND, [], NOW)
      )
    ).toBe(400);
    expect(() => planRateWrite({ ...RUN, status: 'cancelled' }, createRequest, IN_BAND, [], NOW)).toThrow(
      EntityConflictError
    );
    expect(() => planRateWrite(RUN, createRequest, IN_BAND, [created(2, NOW)], NOW)).toThrow(EntityConflictError);
  });

  test('a rate_acquired before its slot is TooEarlyError, rounded up to whole seconds', () => {
    const error = (() => {
      try {
        planRateWrite(RUN, acquire(2), IN_BAND, [created(2, NOW + 1_500)], NOW);
      } catch (e) {
        return e as TooEarlyError & { retryAfter?: number };
      }
    })();
    expect(TooEarlyError.is(error)).toBe(true);
    expect(error!.retryAfter).toBe(2);
  });

  test('a rate_acquired within its grace settles on the recorded slot', () => {
    const plan = planRateWrite(RUN, acquire(2), IN_BAND, [created(2, NOW - 1_000)], NOW);
    expect(plan).toEqual({
      kind: 'settle',
      event: {
        eventType: 'rate_acquired',
        eventData: { ...CALL, acquireAt: new Date(NOW - 1_000), createdSlot: 2 },
      },
    });
  });

  test('a rate_acquired naming an older rate_created of the call is a 409', () => {
    expect(() =>
      planRateWrite(RUN, acquire(2), IN_BAND, [created(2, NOW - 1_000), created(5, NOW)], NOW)
    ).toThrow(EntityConflictError);
  });

  test('woken past its grace, a call is reserved again with one more late wake', () => {
    const late = NOW - rateGraceMs(MINUTE) - 1;
    const plan = planRateWrite(RUN, acquire(2), IN_BAND, [created(2, late, { creatorMessageId: 'm' })], NOW);
    expect(plan).toEqual({ kind: 'reserve', call: CALL, lateWakes: 1, creatorMessageId: 'm' });
  });

  test('at its largest grace a late call goes ahead within the late-admit ceiling, or fails past its deadline', () => {
    const lateWakes = RATE_MAX_LATE_WAKES;
    const late = NOW - rateGraceMs(MINUTE, lateWakes) - 1;
    const ahead = planRateWrite(RUN, acquire(2), IN_BAND, [created(2, late, { lateWakes })], NOW);
    expect(ahead.kind === 'settle' && ahead.event.eventType).toBe('rate_acquired');

    const expired = planRateWrite(
      RUN,
      acquire(2),
      IN_BAND,
      [created(2, late, { lateWakes, expiresAt: new Date(NOW - 1) })],
      NOW
    );
    expect(expired).toMatchObject({
      kind: 'settle',
      event: { eventType: 'rate_failed', eventData: { reason: 'max_wait', lateWakes } },
    });

    const tooLate = NOW - rateLateAdmitMaxMs(MINUTE) - 1;
    const again = planRateWrite(RUN, acquire(2), IN_BAND, [created(2, tooLate, { lateWakes })], NOW);
    expect(again).toMatchObject({ kind: 'reserve', lateWakes });
  });
});

describe('spec10 decideRateWrite', () => {
  const reserve: RatePlan = { kind: 'reserve', call: CALL, lateWakes: 0, creatorMessageId: 'msg_1' };

  test('an idle key acquires now, never after the event', () => {
    const createdAt = new Date(NOW - 5);
    expect(decideRateWrite(reserve, undefined, NOW, createdAt)).toEqual({
      reserved: { key: 'k', tatUs: (NOW + MINUTE) * 1000 },
      event: { eventType: 'rate_acquired', eventData: { ...CALL, acquireAt: createdAt } },
    });
  });

  test('a busy key waits for its slot and keeps the creator message', () => {
    const tatUs = (NOW + 10_000) * 1000 + 500;
    expect(decideRateWrite(reserve, tatUs, NOW, new Date(NOW))).toEqual({
      reserved: { key: 'k', tatUs: tatUs + MINUTE * 1000 },
      event: {
        eventType: 'rate_created',
        eventData: { ...CALL, acquireAt: new Date(NOW + 10_001), creatorMessageId: 'msg_1' },
      },
    });
  });

  test('a slot past the deadline fails and reserves nothing', () => {
    const tatUs = (NOW + 20 * MINUTE) * 1000;
    const commit = decideRateWrite({ ...reserve, lateWakes: 2 }, tatUs, NOW, new Date(NOW));
    expect(commit.reserved).toBeUndefined();
    expect(commit.event).toEqual({
      eventType: 'rate_failed',
      eventData: { ...CALL, lateWakes: 2, reason: 'max_wait', acquireAt: new Date(NOW + 20 * MINUTE) },
    });
  });

  test('a burst admits that many at once on an idle key', () => {
    const burst: RatePlan = { kind: 'reserve', call: { ...CALL, burst: 3 }, lateWakes: 0 };
    let tatUs: number | undefined;
    const types: string[] = [];
    for (let i = 0; i < 4; i++) {
      const commit = decideRateWrite(burst, tatUs, NOW, new Date(NOW));
      types.push(commit.event.eventType);
      tatUs = commit.reserved?.tatUs;
    }
    expect(types).toEqual(['rate_acquired', 'rate_acquired', 'rate_acquired', 'rate_created']);
  });

  test('a settled plan commits its event and touches no key', () => {
    const event = { eventType: 'rate_acquired' as const, eventData: { key: 'k' } };
    expect(decideRateWrite({ kind: 'settle', event }, 123, NOW, new Date(NOW))).toEqual({ event });
  });
});
