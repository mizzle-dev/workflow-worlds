/**
 * Atomic Start Hook Test Suite
 *
 * Runs `@workflow/world`'s own conformance for `capabilities.atomicStartHook`
 * (`start({ experimental_hook })`) against a World's storage, so every World
 * here is held to the contract upstream checks its own Worlds against. See
 * `start-hook.ts` in `@workflow/world` for the contract.
 *
 * Admission reads the candidate's age off `Date.now()`, so the 24h orphan
 * bound is crossed with a faked `Date`.
 *
 * Upstream's conformance creates spec 8 runs. The tests after it admit spec 9
 * and spec 10 runs, where admission meets the in-band fence and run retention.
 */

import { beforeAll, describe, expect, test, vi } from 'vitest';
import {
  HookConflictError,
  HookNotFoundError,
  InBandSupersededError,
  WorkflowRunNotFoundError,
} from '@workflow/errors';
import {
  IN_BAND_SEQ_AT_RUN_CREATION,
  RETENTION_ATTRIBUTE,
  RETENTION_ZERO,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  startHookId,
  type StartHook,
  type Storage,
  type WorldCapabilities,
} from '@workflow/world';
import {
  atomicStartHookConformance,
  type AtomicStartHookConformanceOptions,
} from '@workflow/world/test-support/atomic-start-hook-conformance.js';
import { ulid } from 'ulid';

export interface AtomicStartHookTestOptions {
  name: string;
  /** Factory for the storage under test. Called once for the suite. */
  createStorage: () => Promise<{ storage: Storage }>;
  /**
   * Another storage over the same backing data, so racing writers come from
   * different instances, as the direct and queued copies of a start do. Omit
   * for a World that cannot have two instances over one store.
   */
  createSecondStorage?: () => Promise<{ storage: Storage }>;
  capabilities: () => WorldCapabilities | undefined;
  /**
   * Whether the World compares hook retention against `Date.now()`, so the
   * faked clock crosses a retention. Omit for a World that compares it
   * against its database's clock, and give `passRetention` instead.
   */
  retentionReadsAdvanceClock?: boolean;
  passRetention?: AtomicStartHookConformanceOptions['passRetention'];
  concurrentCandidates?: number;
}

function advanceClock(ms: number): void {
  if (ms === 0) {
    vi.useRealTimers();
    return;
  }
  const target = Date.now() + ms;
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  vi.setSystemTime(target);
}

export function atomicStartHookTests(options: AtomicStartHookTestOptions): void {
  let storage: Storage;
  let second: Storage | undefined;

  beforeAll(async () => {
    storage = (await options.createStorage()).storage;
    second = options.createSecondStorage && (await options.createSecondStorage()).storage;
  });

  atomicStartHookConformance({
    name: options.name,
    storage: () => storage,
    secondEvents: () => second?.events ?? storage.events,
    capabilities: options.capabilities,
    // Not monotonic: a monotonic factory would keep a faked future time after
    // the clock is restored.
    newRunId: () => `wrun_${ulid()}`,
    concurrentCandidates: options.concurrentCandidates,
    advanceClock,
    retentionReadsAdvanceClock: options.retentionReadsAdvanceClock,
    passRetention: options.passRetention,
  });
  fencedRunTests(() => storage);
}

const newRunId = () => `wrun_${ulid()}`;
const newToken = () => `start-hook-${ulid()}`;

function fencedRunTests(storage: () => Storage): void {
  describe.each([SPEC_VERSION_SINGLE_ORCHESTRATOR, SPEC_VERSION_RATE_LIMITS])(
    'start Hook admission on spec %i runs',
    (specVersion) => {
      const runInput = { deploymentId: 'dpl_start_hook', workflowName: 'start-hook', input: [] };

      function created(runId: string, startHook: StartHook, attributes?: Record<string, string>) {
        return storage().events.create(runId, {
          eventType: 'run_created',
          specVersion,
          eventData: {
            ...runInput,
            startHook,
            ...(attributes && { attributes, allowReservedAttributes: true as const }),
          },
        });
      }

      function resilientStart(runId: string, startHook: StartHook, expectedSeqInBand: number) {
        return storage().events.create(
          runId,
          { eventType: 'run_started', specVersion, eventData: { ...runInput, startHook } },
          { inBand: true, expectedSeqInBand }
        );
      }

      async function snapshot(runId: string) {
        return (await storage().events.list({ runId })).snapshot;
      }

      test('an admitted run starts at the creation count, and only its first admission allocates', async () => {
        const runId = newRunId();
        const token = newToken();
        const admitted = await created(runId, { token });
        expect(admitted.allocated).toBe(1);
        expect(admitted.run?.startHook).toMatchObject({ token, hookId: startHookId(runId) });

        const replayed = await created(runId, { token });
        expect(replayed.allocated).toBe(0);
        expect(replayed.event?.eventId).toBe(admitted.event?.eventId);
        expect(await snapshot(runId)).toEqual({ seq: 1, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION });

        const started = await storage().events.create(
          runId,
          { eventType: 'run_started', specVersion },
          { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
        );
        expect(started.allocated).toBe(1);
        expect(await snapshot(runId)).toEqual({ seq: 2, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 });
      });

      test('an in-band resilient start admits the candidate, then starts it under the fence', async () => {
        const runId = newRunId();
        const token = newToken();
        const started = await resilientStart(runId, { token }, IN_BAND_SEQ_AT_RUN_CREATION);
        expect(started.run?.status).toBe('running');
        expect(started.allocated).toBe(1);
        expect(await snapshot(runId)).toEqual({ seq: 2, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 });
        expect((await storage().hooks.getByToken(token)).hookId).toBe(startHookId(runId));

        const direct = await created(runId, { token });
        expect(direct.run?.runId).toBe(runId);
        expect(direct.allocated).toBe(0);

        const stale = await resilientStart(runId, { token }, IN_BAND_SEQ_AT_RUN_CREATION).catch(
          (error) => error
        );
        expect(InBandSupersededError.is(stale)).toBe(true);
      });

      test('a stale in-band resilient start records no decision for its candidate', async () => {
        const runId = newRunId();
        const token = newToken();
        const stale = await resilientStart(runId, { token }, IN_BAND_SEQ_AT_RUN_CREATION + 1).catch(
          (error) => error
        );
        expect(InBandSupersededError.is(stale)).toBe(true);
        expect(WorkflowRunNotFoundError.is(await storage().runs.get(runId).catch((e) => e))).toBe(true);
        expect(HookNotFoundError.is(await storage().hooks.getByToken(token).catch((e) => e))).toBe(true);

        const admitted = await created(runId, { token });
        expect(admitted.run?.startHook).toMatchObject({ token, hookId: startHookId(runId) });
      });

      test('zero retention purges a retained start Hook, which keeps holding its token', async () => {
        const runId = newRunId();
        const token = newToken();
        await created(
          runId,
          {
            token,
            metadata: ['start-hook-secret'],
            tokenRetentionUntil: new Date(Date.now() + 60 * 60_000),
          },
          { [RETENTION_ATTRIBUTE]: RETENTION_ZERO }
        );
        await storage().events.create(runId, { eventType: 'run_started', specVersion });
        await storage().events.create(runId, {
          eventType: 'run_completed',
          specVersion,
          eventData: { output: ['run-output'] },
        });

        const run = await storage().runs.get(runId);
        expect(run.expiredAt).toBeInstanceOf(Date);
        expect(run.startHook).toMatchObject({ token, hookId: startHookId(runId) });
        const hook = await storage().hooks.getByToken(token);
        expect(hook.hookId).toBe(startHookId(runId));
        expect(hook.metadata).toEqual({ expiredAt: run.expiredAt!.toISOString() });
        const events = await storage().events.list({ runId });
        expect(JSON.stringify(events.data)).not.toContain('start-hook-secret');

        const contender = await created(newRunId(), { token }).catch((error) => error);
        expect(HookConflictError.is(contender)).toBe(true);
        expect(contender.conflictingRunId).toBe(runId);
      });
    }
  );
}
