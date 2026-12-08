/**
 * Spec 10 rate limit rules (`experimental_rateLimit()`), as pure functions.
 *
 * Copied byte-identically into every World in this repository, like
 * `spec9.ts` (`pnpm check:spec9` checks both). Change it in
 * `packages/starter` and copy it over; never edit one World's copy alone.
 *
 * A rate write is decided in two steps. `planRateWrite` checks the request
 * against the run and the call's own events, and either settles it or says
 * it needs a slot. `decideRateWrite` then decides that slot from the key's
 * stored `tat` (GCRA, `decideRateLimit` from `@workflow/world`). The World
 * stores the new `tat` in the same atomic write that commits the event, only
 * if the key still holds the `tat` it read, and decides again when another
 * reservation moved it first. So no two calls ever get one slot, and a write
 * the fence or the run refuses reserves nothing.
 */

import { EntityConflictError, TooEarlyError, WorkflowWorldError } from '@workflow/errors';
import {
  MAX_RATE_WAIT_MS,
  RATE_MAX_LATE_WAKES,
  SPEC_VERSION_RATE_LIMITS,
  assertRateLimitKeyAllowed,
  decideRateLimit,
  decideRateWake,
  eventIdToSlot,
  isTerminalWorkflowRunStatus,
  rateLimitIntervalUs,
  rateLimitToleranceUs,
  validateRateLimitCall,
  type AnyEventRequest,
  type Event,
  type WorkflowRun,
} from '@workflow/world';
import type { Fence } from './spec9.js';

/** A rate limit call, as its events record it. */
export interface RateCall {
  readonly key: string;
  readonly limit: number;
  readonly periodMs: number;
  /** Absent for no burst. */
  readonly burst?: number;
  readonly expiresAt: Date;
}

/** The event a rate write commits in place of its request. */
export interface RateEvent {
  readonly eventType: 'rate_created' | 'rate_acquired' | 'rate_failed';
  readonly eventData: Record<string, unknown>;
}

export type RatePlan =
  /** Commit `event` without touching the call's key. */
  | { readonly kind: 'settle'; readonly event: RateEvent }
  /** Reserve a slot on `call.key`, then commit what that decided. */
  | {
      readonly kind: 'reserve';
      readonly call: RateCall;
      /** The World's own count of late wakes, for a call reserved again. */
      readonly lateWakes: number;
      readonly creatorMessageId?: string;
    };

export interface RateCommit {
  readonly event: RateEvent;
  /** The key's new `tat`, stored with the event. Absent when nothing was reserved. */
  readonly reserved?: { readonly key: string; readonly tatUs: number };
}

function badRequest(message: string): WorkflowWorldError {
  return new WorkflowWorldError(message, { status: 400 });
}

/**
 * Checks a `rate_created` or `rate_acquired` and plans it. `callEvents` are
 * the run's events with the write's correlation id. Check the in-band fence
 * first, so a stale writer hears 412 rather than one of these refusals:
 *
 * - 400: `rate_failed` from a client, a run below spec 10, an out-of-band
 *   write, a bad call, a `$` key without `allowReservedKey`, a bad
 *   `createdSlot`;
 * - 409: a terminal run, a second `rate_created` for one call, a
 *   `rate_acquired` naming a slot that is not the call's latest
 *   `rate_created`;
 * - 425: a `rate_acquired` before its slot by the World's clock `nowMs`.
 */
export function planRateWrite(
  run: Pick<WorkflowRun, 'runId' | 'status' | 'specVersion'>,
  data: AnyEventRequest,
  fence: Fence,
  callEvents: readonly Event[],
  nowMs: number
): RatePlan {
  const eventType = data.eventType as string;
  if (eventType === 'rate_failed') {
    throw badRequest('rate_failed is written only by the World');
  }
  if ((run.specVersion ?? 0) < SPEC_VERSION_RATE_LIMITS) {
    throw badRequest(
      `${eventType} can only be written to a run stamped at spec version ${SPEC_VERSION_RATE_LIMITS} or later`
    );
  }
  if (fence.kind !== 'in-band') {
    throw badRequest(`${eventType} is written only by the run's orchestrator (in-band)`);
  }
  if (isTerminalWorkflowRunStatus(run.status)) {
    throw new EntityConflictError(
      `Cannot write ${eventType} to run "${run.runId}" in terminal state "${run.status}"`
    );
  }
  const correlationId = data.correlationId;
  if (!correlationId) throw badRequest(`${eventType} requires a correlationId`);
  const eventData = ('eventData' in data ? data.eventData : undefined) ?? {};

  if (data.eventType === 'rate_created') {
    // One call is one rate_created request: a second for the same id (a
    // replay that drew an id already in the log) would reserve another slot
    // for a call already decided.
    if (callEvents.length > 0) {
      throw new EntityConflictError(`Rate limit call "${correlationId}" already exists`);
    }
    const request = eventData as Record<string, unknown>;
    try {
      assertRateLimitKeyAllowed(request.key as string, request.allowReservedKey as boolean | undefined);
    } catch (error) {
      throw badRequest((error as Error).message);
    }
    return {
      kind: 'reserve',
      call: parseRateCall(request),
      lateWakes: 0,
      ...(typeof request.creatorMessageId === 'string' && {
        creatorMessageId: request.creatorMessageId,
      }),
    };
  }

  const createdSlot = (eventData as { createdSlot?: unknown }).createdSlot;
  if (typeof createdSlot !== 'number' || !Number.isSafeInteger(createdSlot) || createdSlot < 1) {
    throw badRequest('rate_acquired requires eventData.createdSlot as a positive integer');
  }
  const created = callEvents.find((event) => eventIdToSlot(event.eventId) === createdSlot);
  const recorded = (created?.eventData ?? {}) as Record<string, unknown>;
  if (created?.eventType !== 'rate_created' || recorded.acquireAt === undefined) {
    throw new EntityConflictError(
      `Slot ${createdSlot} does not hold the rate_created of ${correlationId}`
    );
  }
  // Settled: acquired, failed, or reserved again past its grace (anything of
  // the call's after it in the log).
  if (callEvents.some((event) => (eventIdToSlot(event.eventId) ?? 0) > createdSlot)) {
    throw new EntityConflictError(`${correlationId} was already acquired`);
  }
  const acquireAt = new Date(recorded.acquireAt as string | Date);
  const waitMs = acquireAt.getTime() - nowMs;
  if (waitMs > 0) {
    throw new TooEarlyError(`Cannot acquire ${correlationId} before ${acquireAt.toISOString()}`, {
      retryAfter: Math.ceil(waitMs / 1000),
    });
  }
  const call = parseRateCall(recorded);
  const lateWakes = typeof recorded.lateWakes === 'number' ? recorded.lateWakes : 0;
  switch (
    decideRateWake({ acquireAt, nowMs, periodMs: call.periodMs, lateWakes, expiresAt: call.expiresAt })
  ) {
    case 'reserve_again':
      // Woken past its grace: reserved again from what the call recorded,
      // with one more late wake.
      return {
        kind: 'reserve',
        call,
        lateWakes: Math.min(lateWakes + 1, RATE_MAX_LATE_WAKES),
        ...(typeof recorded.creatorMessageId === 'string' && {
          creatorMessageId: recorded.creatorMessageId,
        }),
      };
    case 'fail':
      // Late past its largest grace and past its own deadline: it fails as a
      // call past its maxWait would, rather than going ahead after it.
      return {
        kind: 'settle',
        event: {
          eventType: 'rate_failed',
          eventData: { ...call, ...(lateWakes > 0 && { lateWakes }), reason: 'max_wait', acquireAt },
        },
      };
    default:
      // Within its grace, or late past the largest one: it goes ahead on its
      // recorded slot, never on one the request carries.
      return {
        kind: 'settle',
        event: { eventType: 'rate_acquired', eventData: { ...call, acquireAt, createdSlot } },
      };
  }
}

/**
 * A call's fields, validated. The burst is checked as sent, so a 0 or a
 * fraction is refused rather than read as no burst, and recorded only above 1.
 */
function parseRateCall(data: Record<string, unknown>): RateCall {
  const call = {
    key: data.key as string,
    limit: data.limit as number,
    periodMs: data.periodMs as number,
  };
  const burst = data.burst as number | undefined;
  try {
    validateRateLimitCall({ ...call, ...(burst !== undefined && { burst }) });
  } catch (error) {
    throw badRequest((error as Error).message);
  }
  const expiresAt = new Date(data.expiresAt as string | Date);
  if (!Number.isFinite(expiresAt.getTime())) {
    throw badRequest('rate_created requires expiresAt as a date');
  }
  return { ...call, ...(burst !== undefined && burst > 1 && { burst }), expiresAt };
}

/**
 * What a planned rate write commits. A reservation is decided from the key's
 * stored `tatUs` (`undefined` for a key with none) at the World's clock
 * `nowMs`: `rate_acquired` when the slot is now, `rate_created` with
 * `acquireAt` when it is later, `rate_failed` (`max_wait`, nothing reserved)
 * when it is past the call's `expiresAt`, capped at 30 days. `createdAt` is
 * the committed event's: a slot that is now is never recorded after it.
 */
export function decideRateWrite(
  plan: RatePlan,
  tatUs: number | undefined,
  nowMs: number,
  createdAt: Date
): RateCommit {
  if (plan.kind === 'settle') return { event: plan.event };
  const { call, lateWakes } = plan;
  const nowUs = nowMs * 1000;
  const expiresAt = new Date(Math.min(call.expiresAt.getTime(), nowMs + MAX_RATE_WAIT_MS));
  const decision = decideRateLimit({
    tatUs,
    intervalUs: rateLimitIntervalUs(call),
    toleranceUs: rateLimitToleranceUs(call),
    nowUs,
    deadlineUs: expiresAt.getTime() * 1000,
  });
  const recorded = { ...call, expiresAt, ...(lateWakes > 0 && { lateWakes }) };
  if (decision.status === 'deadline_exceeded') {
    return {
      event: {
        eventType: 'rate_failed',
        eventData: {
          ...recorded,
          reason: 'max_wait',
          acquireAt: new Date(Math.ceil(decision.wouldAcquireAtUs / 1000)),
        },
      },
    };
  }
  const reserved = { key: call.key, tatUs: decision.tatUs };
  if (decision.acquireAtUs <= nowUs) {
    const acquireAtMs = Math.min(Math.floor(decision.acquireAtUs / 1000), createdAt.getTime());
    return {
      reserved,
      event: { eventType: 'rate_acquired', eventData: { ...recorded, acquireAt: new Date(acquireAtMs) } },
    };
  }
  return {
    reserved,
    event: {
      eventType: 'rate_created',
      eventData: {
        ...recorded,
        // Rounded up, so the run never wakes before its slot.
        acquireAt: new Date(Math.ceil(decision.acquireAtUs / 1000)),
        ...(plan.creatorMessageId !== undefined && { creatorMessageId: plan.creatorMessageId }),
      },
    },
  };
}
