/**
 * Spec 10 Rate Limit Contract Tests
 *
 * Tests what a World that declares `capabilities.rateLimits` does with the
 * rate events of `experimental_rateLimit()`:
 * - the decision it commits in place of a `rate_created` (GCRA per key)
 * - the key's `tat`, shared by every run of the World and stored with the event
 * - the refusals (400, 409, 412, 425)
 * - racing reservations on one key never sharing a slot the limit forbids
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  EntityConflictError,
  InBandSupersededError,
  TooEarlyError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  IN_BAND_SEQ_AT_RUN_CREATION,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  eventIdToSlot,
  type CreateEventRequest,
  type Event,
  type Storage,
} from '@workflow/world';

export interface RateLimitTestOptions {
  createStorage: () => Promise<{ storage: Storage; cleanup?: () => Promise<void> }>;
}

const MINUTE = 60_000;

type RateEventData = {
  key: string;
  limit: number;
  periodMs: number;
  burst?: number;
  expiresAt: Date;
  acquireAt?: Date;
  createdSlot?: number;
  reason?: string;
  allowReservedKey?: true;
};

function rateData(event: Event): RateEventData {
  return event.eventData as unknown as RateEventData;
}

function acquireAtMs(event: Event): number {
  return new Date(rateData(event).acquireAt!).getTime();
}

function uniqueKey(label: string): string {
  return `contract:${label}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`;
}

let callCounter = 0;
function newCallId(): string {
  callCounter += 1;
  return `rate_${Date.now().toString(36)}_${callCounter}_${Math.random().toString(36).slice(2, 8)}`;
}

function rateCreated(
  key: string,
  call: { limit: number; periodMs: number; burst?: number; maxWaitMs?: number },
  extra: Record<string, unknown> = {}
): CreateEventRequest {
  return {
    eventType: 'rate_created',
    correlationId: newCallId(),
    specVersion: SPEC_VERSION_RATE_LIMITS,
    eventData: {
      key,
      limit: call.limit,
      periodMs: call.periodMs,
      ...(call.burst !== undefined && { burst: call.burst }),
      expiresAt: new Date(Date.now() + (call.maxWaitMs ?? 10 * MINUTE)),
      ...extra,
    },
  } as CreateEventRequest;
}

function rateAcquired(
  correlationId: string,
  eventData: Record<string, unknown>
): CreateEventRequest {
  return {
    eventType: 'rate_acquired',
    correlationId,
    specVersion: SPEC_VERSION_RATE_LIMITS,
    eventData,
  } as CreateEventRequest;
}

async function listAll(storage: Storage, runId: string): Promise<Event[]> {
  const events: Event[] = [];
  let cursor: string | undefined;
  do {
    const page = await storage.events.list({
      runId,
      pagination: { sortOrder: 'asc', cursor, limit: 100 },
    });
    events.push(...page.data);
    cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
  } while (cursor);
  return events;
}

/** A run and its orchestrator's in-band count. */
class Orchestrator {
  count = IN_BAND_SEQ_AT_RUN_CREATION;

  constructor(
    readonly storage: Storage,
    readonly runId: string
  ) {}

  static async start(storage: Storage, specVersion = SPEC_VERSION_RATE_LIMITS) {
    const result = await storage.events.create(null, {
      eventType: 'run_created',
      specVersion,
      eventData: {
        deploymentId: 'dpl_rate_limit_contract',
        workflowName: 'rate-limit-contract',
        input: new Uint8Array([1]),
      },
    });
    return new Orchestrator(storage, result.event?.runId ?? result.run!.runId);
  }

  async write(data: CreateEventRequest): Promise<Event> {
    const result = await this.storage.events.create(this.runId, data, {
      inBand: true,
      expectedSeqInBand: this.count,
    });
    this.count += 1;
    return result.event!;
  }
}

function expectSpaced(slots: number[], intervalMs: number) {
  const sorted = [...slots].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) {
    expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(intervalMs);
  }
}

export function rateLimitTests(options: RateLimitTestOptions) {
  describe('spec 10 rate limits', () => {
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

    describe('decision', () => {
      test('an idle key commits rate_acquired in place of rate_created', async () => {
        const run = await Orchestrator.start(storage);
        const key = uniqueKey('idle');
        const request = rateCreated(key, { limit: 1, periodMs: MINUTE });
        const before = Date.now();
        const event = await run.write(request);

        expect(event.eventType).toBe('rate_acquired');
        expect(event.correlationId).toBe(request.correlationId);
        expect(rateData(event)).toMatchObject({ key, limit: 1, periodMs: MINUTE });
        expect(acquireAtMs(event)).toBeGreaterThanOrEqual(before - 1_000);
        expect(acquireAtMs(event)).toBeLessThanOrEqual(new Date(event.createdAt).getTime());

        const log = await listAll(storage, run.runId);
        expect(log.map((e) => e.eventType)).toEqual(['run_created', 'rate_acquired']);
        expect(log[1].eventId).toBe(event.eventId);
      });

      test("a key's rate is shared by every run: a busy key commits rate_created one interval later", async () => {
        const key = uniqueKey('shared');
        const first = await (await Orchestrator.start(storage)).write(
          rateCreated(key, { limit: 2, periodMs: MINUTE })
        );
        const second = await (await Orchestrator.start(storage)).write(
          rateCreated(key, { limit: 2, periodMs: MINUTE })
        );

        expect(first.eventType).toBe('rate_acquired');
        expect(second.eventType).toBe('rate_created');
        expect(acquireAtMs(second) - acquireAtMs(first)).toBeGreaterThanOrEqual(MINUTE / 2);
        expect(acquireAtMs(second) - acquireAtMs(first)).toBeLessThan(MINUTE / 2 + 10_000);
      });

      test('a burst lets an idle key admit that many calls at once', async () => {
        const run = await Orchestrator.start(storage);
        const key = uniqueKey('burst');
        const call = { limit: 1, periodMs: MINUTE, burst: 3 };
        const events: Event[] = [];
        for (let i = 0; i < 4; i++) events.push(await run.write(rateCreated(key, call)));

        expect(events.map((e) => e.eventType)).toEqual([
          'rate_acquired',
          'rate_acquired',
          'rate_acquired',
          'rate_created',
        ]);
        expect(rateData(events[0]).burst).toBe(3);
        expect(acquireAtMs(events[3]) - acquireAtMs(events[0])).toBeGreaterThanOrEqual(MINUTE);
      });

      test('a call past its deadline commits rate_failed and reserves nothing', async () => {
        const run = await Orchestrator.start(storage);
        const key = uniqueKey('max-wait');
        const call = { limit: 1, periodMs: MINUTE };
        const first = await run.write(rateCreated(key, call));
        const refused = await run.write(rateCreated(key, { ...call, maxWaitMs: 1_000 }));
        const third = await run.write(rateCreated(key, call));

        expect(first.eventType).toBe('rate_acquired');
        expect(refused.eventType).toBe('rate_failed');
        expect(rateData(refused).reason).toBe('max_wait');
        // The refused call reserved nothing: the third gets the slot it would have had.
        expect(third.eventType).toBe('rate_created');
        expect(acquireAtMs(third)).toBe(acquireAtMs(refused));
        expect(acquireAtMs(third) - acquireAtMs(first)).toBeGreaterThanOrEqual(MINUTE);
      });

      test('a deadline past 30 days is recorded capped', async () => {
        const run = await Orchestrator.start(storage);
        const event = await run.write(
          rateCreated(uniqueKey('cap'), { limit: 1, periodMs: MINUTE, maxWaitMs: 365 * 24 * 60 * MINUTE })
        );
        const expiresAt = new Date(rateData(event).expiresAt).getTime();
        expect(expiresAt).toBeLessThanOrEqual(Date.now() + 30 * 24 * 60 * MINUTE);
      });

      test('a waiting call acquires its recorded slot once it comes, whatever the request carries', async () => {
        const run = await Orchestrator.start(storage);
        const key = uniqueKey('wake');
        const call = { limit: 1, periodMs: 1_000 };
        await run.write(rateCreated(key, call));
        const waiting = await run.write(rateCreated(key, call));
        expect(waiting.eventType).toBe('rate_created');
        const createdSlot = eventIdToSlot(waiting.eventId)!;

        const early = await run
          .write(rateAcquired(waiting.correlationId!, { createdSlot }))
          .catch((error: unknown) => error);
        expect(TooEarlyError.is(early)).toBe(true);
        expect((early as { retryAfter?: number }).retryAfter).toBeGreaterThanOrEqual(1);

        await new Promise((resolve) => setTimeout(resolve, Math.max(0, acquireAtMs(waiting) - Date.now()) + 50));
        const acquired = await run.write(
          rateAcquired(waiting.correlationId!, { createdSlot, acquireAt: new Date(0) })
        );
        expect(acquired.eventType).toBe('rate_acquired');
        expect(acquireAtMs(acquired)).toBe(acquireAtMs(waiting));
        expect(rateData(acquired)).toMatchObject({ key, createdSlot });
      });
    });

    describe('refusals', () => {
      const refusal = (run: Orchestrator, data: CreateEventRequest): Promise<unknown> =>
        run.write(data).catch((e: unknown) => e);

      test('an out-of-band rate_created is a 400', async () => {
        const run = await Orchestrator.start(storage);
        const error = await storage.events
          .create(run.runId, rateCreated(uniqueKey('oob'), { limit: 1, periodMs: MINUTE }))
          .catch((e: unknown) => e);
        expect(WorkflowWorldError.is(error)).toBe(true);
        expect((error as WorkflowWorldError).status).toBe(400);
      });

      test('a rate_created on a run below spec 10 is a 400', async () => {
        const run = await Orchestrator.start(storage, SPEC_VERSION_SINGLE_ORCHESTRATOR);
        const error = await refusal(run, rateCreated(uniqueKey('spec9'), { limit: 1, periodMs: MINUTE }));
        expect((error as WorkflowWorldError).status).toBe(400);
        expect(String((error as Error).message)).toContain(`spec version ${SPEC_VERSION_RATE_LIMITS}`);
      });

      test('rate_failed is never accepted from a client', async () => {
        const run = await Orchestrator.start(storage);
        const error = await refusal(run, {
          ...rateCreated(uniqueKey('client-failed'), { limit: 1, periodMs: MINUTE }),
          eventType: 'rate_failed',
        } as unknown as CreateEventRequest);
        expect((error as WorkflowWorldError).status).toBe(400);
      });

      test('a bad call is a 400', async () => {
        const run = await Orchestrator.start(storage);
        for (const call of [
          { limit: 0, periodMs: MINUTE },
          { limit: 1.5, periodMs: MINUTE },
          { limit: 1, periodMs: 0 },
          { limit: 1, periodMs: 25 * 60 * MINUTE },
          { limit: 1, periodMs: MINUTE, burst: 0 },
        ]) {
          const error = await refusal(run, rateCreated(uniqueKey('bad'), call));
          expect((error as WorkflowWorldError).status).toBe(400);
        }
        const noDeadline = await refusal(
          run,
          rateCreated(uniqueKey('bad'), { limit: 1, periodMs: MINUTE }, { expiresAt: 'never' })
        );
        expect((noDeadline as WorkflowWorldError).status).toBe(400);
      });

      test('a $ key is a 400 unless the request opts in, and the opt-in is not kept', async () => {
        const run = await Orchestrator.start(storage);
        const key = `$${uniqueKey('reserved')}`;
        const error = await refusal(run, rateCreated(key, { limit: 1, periodMs: MINUTE }));
        expect((error as WorkflowWorldError).status).toBe(400);

        const event = await run.write(
          rateCreated(key, { limit: 1, periodMs: MINUTE }, { allowReservedKey: true })
        );
        expect(event.eventType).toBe('rate_acquired');
        expect(rateData(event).allowReservedKey).toBeUndefined();
      });

      test('a second rate_created for one call is a 409', async () => {
        const run = await Orchestrator.start(storage);
        const request = rateCreated(uniqueKey('duplicate'), { limit: 1, periodMs: MINUTE });
        await run.write(request);
        const error = await refusal(run, request);
        expect(EntityConflictError.is(error)).toBe(true);
      });

      test('a rate_acquired that names no rate_created of the call, or a settled one, is a 409', async () => {
        const run = await Orchestrator.start(storage);
        const key = uniqueKey('acquire-conflict');
        const acquired = await run.write(rateCreated(key, { limit: 1, periodMs: MINUTE }));

        const wrongSlot = await refusal(run, rateAcquired(acquired.correlationId!, { createdSlot: 1 }));
        expect(EntityConflictError.is(wrongSlot)).toBe(true);
        const settled = await refusal(
          run,
          rateAcquired(acquired.correlationId!, { createdSlot: eventIdToSlot(acquired.eventId)! })
        );
        expect(EntityConflictError.is(settled)).toBe(true);
        const badSlot = await refusal(run, rateAcquired(acquired.correlationId!, { createdSlot: 0 }));
        expect((badSlot as WorkflowWorldError).status).toBe(400);
      });

      test('a rate write on a finished run is a 409 and reserves nothing', async () => {
        const run = await Orchestrator.start(storage);
        const key = uniqueKey('terminal');
        await run.write(rateCreated(key, { limit: 1, periodMs: MINUTE }));
        const waiting = await run.write(rateCreated(key, { limit: 1, periodMs: MINUTE }));
        await storage.events.create(run.runId, {
          eventType: 'run_cancelled',
          specVersion: SPEC_VERSION_RATE_LIMITS,
        });

        const created = await refusal(run, rateCreated(key, { limit: 1, periodMs: MINUTE }));
        expect(EntityConflictError.is(created)).toBe(true);
        const acquired = await refusal(
          run,
          rateAcquired(waiting.correlationId!, { createdSlot: eventIdToSlot(waiting.eventId)! })
        );
        expect(EntityConflictError.is(acquired)).toBe(true);

        const next = await (await Orchestrator.start(storage)).write(
          rateCreated(key, { limit: 1, periodMs: MINUTE })
        );
        expect(acquireAtMs(next) - acquireAtMs(waiting)).toBeGreaterThanOrEqual(MINUTE);
        expect(acquireAtMs(next) - acquireAtMs(waiting)).toBeLessThan(2 * MINUTE);
      });

      test('a stale in-band rate_created gets 412 and reserves nothing', async () => {
        const run = await Orchestrator.start(storage);
        await run.write(rateCreated(uniqueKey('advance'), { limit: 1, periodMs: MINUTE }));
        const key = uniqueKey('stale');
        const error = await storage.events
          .create(run.runId, rateCreated(key, { limit: 1, periodMs: MINUTE }), {
            inBand: true,
            expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
          })
          .catch((e: unknown) => e);
        expect(InBandSupersededError.is(error)).toBe(true);

        const fresh = await (await Orchestrator.start(storage)).write(
          rateCreated(key, { limit: 1, periodMs: MINUTE })
        );
        expect(fresh.eventType).toBe('rate_acquired');
      });
    });

    describe('concurrency on one key', () => {
      test('racing reservations never share a slot', async () => {
        const key = uniqueKey('race');
        const runs = await Promise.all(Array.from({ length: 12 }, () => Orchestrator.start(storage)));
        const events = await Promise.all(
          runs.map((run) =>
            run.write(rateCreated(key, { limit: 1, periodMs: MINUTE, maxWaitMs: 30 * MINUTE }))
          )
        );

        expect(events.filter((e) => e.eventType === 'rate_acquired')).toHaveLength(1);
        expect(events.filter((e) => e.eventType === 'rate_created')).toHaveLength(11);
        expectSpaced(events.map(acquireAtMs), MINUTE);
      });

      test('racing reservations with a short deadline admit exactly the burst', async () => {
        const key = uniqueKey('race-burst');
        const runs = await Promise.all(Array.from({ length: 10 }, () => Orchestrator.start(storage)));
        const events = await Promise.all(
          runs.map((run) =>
            run.write(rateCreated(key, { limit: 1, periodMs: MINUTE, burst: 3, maxWaitMs: 1_000 }))
          )
        );

        expect(events.filter((e) => e.eventType === 'rate_acquired')).toHaveLength(3);
        expect(events.filter((e) => e.eventType === 'rate_failed')).toHaveLength(7);
      });
    });
  });
}
