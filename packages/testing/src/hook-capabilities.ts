/**
 * Hook Capability Test Suite
 *
 * Tests the storage half of two optional World capabilities. Each group runs
 * only when the World declares its capability:
 * - `hookRetention`: a hook with `tokenRetentionUntil` outlives its run's end,
 *   stays readable, keeps its token, and refuses deliveries until it lapses
 * - `hookForceClaim`: a forced `hook_created` takes a held token over, leaves
 *   `hook_disposed{forceClaimedBy}` in a live victim's log, and redirects
 *   deliveries to the old hook with `HookForceClaimedError`
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import {
  HookSchema,
  IN_BAND_SEQ_AT_RUN_CREATION,
  RETENTION_ATTRIBUTE,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  type Event,
  type Hook,
  type Storage,
  type WorldCapabilities,
} from '@workflow/world';
import {
  EntityConflictError,
  HookForceClaimedError,
  HookNotFoundError,
  InBandSupersededError,
} from '@workflow/errors';
import { cancelRun, completeRun, failRun } from './storage-compat.js';

export interface HookCapabilityTestOptions {
  /**
   * Factory function to create a storage instance.
   */
  createStorage: () => Promise<{ storage: Storage; cleanup?: () => Promise<void> }>;
  /**
   * The capabilities the World's `createWorld()` declares. Each group of
   * tests runs only for a capability declared here.
   */
  capabilities: WorldCapabilities | undefined;
}

const DEPLOYMENT_ID = 'test-deployment';

let counter = 0;
function unique(label: string): string {
  counter += 1;
  return `${label}-${Date.now()}-${counter}`;
}

async function listAllEvents(storage: Storage, runId: string): Promise<Event[]> {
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

function eventTypes(events: Event[]): string[] {
  return events.map((event) => event.eventType);
}

function dataOf(event: Event | undefined): Record<string, unknown> | undefined {
  return (event as { eventData?: Record<string, unknown> } | undefined)?.eventData;
}

async function startedRun(
  storage: Storage,
  workflowName: string,
  specVersion: number = SPEC_VERSION_CURRENT
): Promise<string> {
  const created = await storage.events.create(null, {
    eventType: 'run_created',
    specVersion,
    eventData: { deploymentId: DEPLOYMENT_ID, workflowName, input: [] },
  });
  const runId = created.run!.runId;
  await storage.events.create(runId, {
    eventType: 'run_started',
    specVersion: SPEC_VERSION_CURRENT,
  });
  return runId;
}

function createHook(
  storage: Storage,
  runId: string,
  hookId: string,
  token: string,
  extra: { force?: boolean; tokenRetentionUntil?: Date } = {}
) {
  return storage.events.create(runId, {
    eventType: 'hook_created',
    specVersion: SPEC_VERSION_CURRENT,
    correlationId: hookId,
    eventData: { token, ...extra },
  });
}

function receive(storage: Storage, runId: string, hookId: string, token: string, n = 0) {
  return storage.events.create(runId, {
    eventType: 'hook_received',
    specVersion: SPEC_VERSION_CURRENT,
    correlationId: hookId,
    eventData: { token, payload: { n } },
  });
}

async function expectTokenFree(storage: Storage, token: string): Promise<void> {
  await expect(storage.hooks.getByToken(token)).rejects.toSatisfy(HookNotFoundError.is);
  const reuser = await startedRun(storage, 'hook-capability-reuser');
  const reused = await createHook(storage, reuser, unique('whook_reuse'), token);
  expect(reused.event?.eventType).toBe('hook_created');
}

function expectOnlyHookFields(hook: Hook): void {
  const known = new Set(Object.keys(HookSchema.shape));
  expect(Object.keys(hook).filter((key) => !known.has(key))).toEqual([]);
}

function expectRefusedBy(
  reason: unknown,
  claimer: { runId: string; hookId: string },
  token: string
): void {
  expect(HookForceClaimedError.is(reason)).toBe(true);
  const error = reason as HookForceClaimedError;
  expect(error.token).toBe(token);
  expect(error.claimedByRunId).toBe(claimer.runId);
  expect(error.claimedByHookId).toBe(claimer.hookId);
}

export function hookCapabilityTests(options: HookCapabilityTestOptions) {
  describe('hook capabilities', () => {
    let storage: Storage;
    let cleanup: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      const result = await options.createStorage();
      storage = result.storage;
      cleanup = result.cleanup;
    });

    afterAll(async () => {
      if (cleanup) {
        await cleanup();
      }
    });

    describe.runIf(options.capabilities?.hookRetention?.active)('hookRetention', () => {
      test('R1: a retained hook stays readable after its run completes', async () => {
        const runId = await startedRun(storage, 'retention-readable');
        const hookId = unique('whook_retained');
        const token = unique('retained');
        const tokenRetentionUntil = new Date(Date.now() + 60_000);
        await createHook(storage, runId, hookId, token, { tokenRetentionUntil });
        await completeRun(storage, runId, { done: true });

        const expected = { runId, hookId, token, tokenRetentionUntil };
        const byId = await storage.hooks.get(hookId);
        const byToken = await storage.hooks.getByToken(token);
        const listed = (await storage.hooks.list({ runId })).data;
        expect(byId).toMatchObject(expected);
        expect(byToken).toMatchObject(expected);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject(expected);
        for (const hook of [byId, byToken, listed[0]]) expectOnlyHookFields(hook);
      });

      test('R2: a retained hook refuses deliveries once its run has ended', async () => {
        const runId = await startedRun(storage, 'retention-refuses');
        const hookId = unique('whook_retained');
        const token = unique('retained');
        await createHook(storage, runId, hookId, token, {
          tokenRetentionUntil: new Date(Date.now() + 60_000),
        });
        await completeRun(storage, runId, { done: true });
        const before = await listAllEvents(storage, runId);

        await expect(receive(storage, runId, hookId, token)).rejects.toSatisfy(
          HookNotFoundError.is
        );
        expect(await listAllEvents(storage, runId)).toEqual(before);
      });

      test('R3: a retained token conflicts with a plain create by another run', async () => {
        const owner = await startedRun(storage, 'retention-owner');
        const token = unique('retained');
        await createHook(storage, owner, unique('whook_retained'), token, {
          tokenRetentionUntil: new Date(Date.now() + 60_000),
        });
        await completeRun(storage, owner, { done: true });

        const other = await startedRun(storage, 'retention-other');
        const result = await createHook(storage, other, unique('whook_other'), token);
        expect(result.event?.eventType).toBe('hook_conflict');
        expect(dataOf(result.event)).toMatchObject({ token, conflictingRunId: owner });
        expect(result.hook).toBeUndefined();
        expect((await storage.hooks.getByToken(token)).runId).toBe(owner);
      });

      test('R4: a retained token is released when its retention ends', async () => {
        const runId = await startedRun(storage, 'retention-lapses');
        const hookId = unique('whook_retained');
        const token = unique('retained');
        const tokenRetentionUntil = new Date(Date.now() + 1_000);
        await createHook(storage, runId, hookId, token, { tokenRetentionUntil });
        await completeRun(storage, runId, { done: true });
        expect((await storage.hooks.getByToken(token)).hookId).toBe(hookId);

        await new Promise((resolve) =>
          setTimeout(resolve, tokenRetentionUntil.getTime() - Date.now() + 50)
        );
        await expect(storage.hooks.get(hookId)).rejects.toSatisfy(HookNotFoundError.is);
        expect((await storage.hooks.list({ runId })).data).toEqual([]);
        await expectTokenFree(storage, token);
      });

      test('R5: a hook without live retention is released by every terminal transition', async () => {
        const endings = [
          (runId: string) => completeRun(storage, runId, { done: true }),
          (runId: string) => failRun(storage, runId, { message: 'boom' }),
          (runId: string) => cancelRun(storage, runId),
        ];
        for (const end of endings) {
          const runId = await startedRun(storage, 'retention-released');
          const plain = unique('plain');
          const lapsed = unique('lapsed');
          await createHook(storage, runId, unique('whook_plain'), plain);
          await createHook(storage, runId, unique('whook_lapsed'), lapsed, {
            tokenRetentionUntil: new Date(Date.now() - 1_000),
          });
          await end(runId);

          expect((await storage.hooks.list({ runId })).data).toEqual([]);
          await expectTokenFree(storage, plain);
          await expectTokenFree(storage, lapsed);
        }
      });

      test('R6: disposing a live retained hook releases its token at once', async () => {
        const runId = await startedRun(storage, 'retention-disposed');
        const hookId = unique('whook_retained');
        const token = unique('retained');
        await createHook(storage, runId, hookId, token, {
          tokenRetentionUntil: new Date(Date.now() + 60_000),
        });
        await storage.events.create(runId, {
          eventType: 'hook_disposed',
          specVersion: SPEC_VERSION_CURRENT,
          correlationId: hookId,
        });

        await expect(storage.hooks.get(hookId)).rejects.toSatisfy(HookNotFoundError.is);
        await expectTokenFree(storage, token);
      });

      test('R7: hooks.list skips lapsed retained hooks before paginating', async () => {
        const runId = await startedRun(storage, 'retention-list-pagination');
        const shortUntil = new Date(Date.now() + 300);
        const longUntil = new Date(Date.now() + 60_000);
        const a = unique('whook_a');
        const b = unique('whook_b');
        const c = unique('whook_c');
        await createHook(storage, runId, a, unique('short-a'), { tokenRetentionUntil: shortUntil });
        await createHook(storage, runId, b, unique('short-b'), { tokenRetentionUntil: shortUntil });
        await createHook(storage, runId, c, unique('long-c'), { tokenRetentionUntil: longUntil });
        await completeRun(storage, runId, { done: true });

        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, shortUntil.getTime() - Date.now()) + 150)
        );

        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = await storage.hooks.list({
            runId,
            pagination: { limit: 2, cursor },
          });
          seen.push(...page.data.map((hook) => hook.hookId));
          pages += 1;
          if (page.hasMore) {
            expect(page.cursor).not.toBeNull();
          }
          cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
        } while (cursor && pages < 5);

        expect(seen).toEqual([c]);
      });

      test('R8: a retained hook on a zero-retention run keeps its token while purging metadata', async () => {
        const created = await storage.events.create(null, {
          eventType: 'run_created',
          specVersion: SPEC_VERSION_CURRENT,
          eventData: {
            deploymentId: DEPLOYMENT_ID,
            workflowName: 'retention-zero-with-hook-retention',
            input: [],
            attributes: { [RETENTION_ATTRIBUTE]: '0' },
            allowReservedAttributes: true,
          },
        });
        const runId = created.run!.runId;
        await storage.events.create(runId, {
          eventType: 'run_started',
          specVersion: SPEC_VERSION_CURRENT,
        });
        const hookId = unique('whook_zero');
        const token = unique('retained-zero');
        const tokenRetentionUntil = new Date(Date.now() + 60_000);
        await storage.events.create(runId, {
          eventType: 'hook_created',
          specVersion: SPEC_VERSION_CURRENT,
          correlationId: hookId,
          eventData: { token, metadata: { secret: 'hide-me' }, tokenRetentionUntil },
        });
        await completeRun(storage, runId, { done: true });

        const hook = await storage.hooks.getByToken(token);
        expect(hook.hookId).toBe(hookId);
        expect(hook.tokenRetentionUntil).toEqual(tokenRetentionUntil);
        expect(hook.metadata).toMatchObject({ expiredAt: expect.any(String) });
        expect((hook.metadata as Record<string, unknown>).secret).toBeUndefined();
      });

      test('R9: hooks.list advances past a cursor whose retained hook has since lapsed', async () => {
        const runId = await startedRun(storage, 'retention-cursor-lapsed');
        const longUntil = new Date(Date.now() + 60_000);
        const shortUntil = new Date(Date.now() + 300);
        const suffix = unique('cur');
        const a = `whook_1_${suffix}`;
        const b = `whook_2_${suffix}`;
        const c = `whook_3_${suffix}`;
        await createHook(storage, runId, a, unique('cur-a'), { tokenRetentionUntil: longUntil });
        await createHook(storage, runId, b, unique('cur-b'), { tokenRetentionUntil: shortUntil });
        await createHook(storage, runId, c, unique('cur-c'), { tokenRetentionUntil: longUntil });
        await completeRun(storage, runId, { done: true });

        const page1 = await storage.hooks.list({ runId, pagination: { limit: 1 } });
        expect(page1.data.map((h) => h.hookId)).toEqual([a]);
        expect(page1.hasMore).toBe(true);

        const page2 = await storage.hooks.list({
          runId,
          pagination: { limit: 1, cursor: page1.cursor! },
        });
        expect(page2.data.map((h) => h.hookId)).toEqual([b]);
        expect(page2.hasMore).toBe(true);

        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, shortUntil.getTime() - Date.now()) + 150)
        );

        const page3 = await storage.hooks.list({
          runId,
          pagination: { limit: 1, cursor: page2.cursor! },
        });
        expect(page3.data.map((h) => h.hookId)).toEqual([c]);
        expect(page3.hasMore).toBe(false);
        expect(page3.cursor).toBeNull();
      });
    });

    describe.runIf(options.capabilities?.hookForceClaim)('hookForceClaim', () => {
      async function heldToken(workflowName: string, specVersion?: number) {
        const runId = await startedRun(storage, workflowName, specVersion);
        const hookId = unique('whook_victim');
        const token = unique('claimed');
        await createHook(storage, runId, hookId, token);
        return { runId, hookId, token };
      }

      async function forceClaim(token: string, workflowName = 'force-claimer') {
        const runId = await startedRun(storage, workflowName);
        const hookId = unique('whook_claimer');
        const result = await createHook(storage, runId, hookId, token, { force: true });
        return { runId, hookId, result };
      }

      test('F1: takes a live victim’s token and leaves hook_disposed in its log', async () => {
        const victim = await heldToken('force-live-victim');
        const claimer = await forceClaim(victim.token);

        const claimedFrom = {
          runId: victim.runId,
          hookId: victim.hookId,
          workflowName: 'force-live-victim',
          deploymentId: DEPLOYMENT_ID,
          runSpecVersion: SPEC_VERSION_CURRENT,
        };
        expect(claimer.result.event?.eventType).toBe('hook_created');
        expect(dataOf(claimer.result.event)).toMatchObject({
          token: victim.token,
          force: true,
          forceClaimedFrom: claimedFrom,
        });
        expect(claimer.result.hook?.claimedFrom).toEqual(claimedFrom);

        const victimLog = await listAllEvents(storage, victim.runId);
        expect(eventTypes(victimLog)).toEqual([
          'run_created',
          'run_started',
          'hook_created',
          'hook_disposed',
        ]);
        expect(victimLog[3].correlationId).toBe(victim.hookId);
        expect(dataOf(victimLog[3])).toMatchObject({
          token: victim.token,
          forceClaimedBy: { runId: claimer.runId, hookId: claimer.hookId },
        });
        expect(eventTypes(await listAllEvents(storage, claimer.runId))).toEqual([
          'run_created',
          'run_started',
          'hook_created',
        ]);

        const owner = await storage.hooks.getByToken(victim.token);
        expect(owner).toMatchObject({ runId: claimer.runId, hookId: claimer.hookId, claimedFrom });
        await expect(storage.hooks.get(victim.hookId)).rejects.toSatisfy(HookNotFoundError.is);
        expect((await storage.hooks.list({ runId: victim.runId })).data).toEqual([]);
      });

      test('F2: a delivery to the taken-over hook is redirected to the claimer', async () => {
        const victim = await heldToken('force-redirect');
        const claimer = await forceClaim(victim.token);
        const before = await listAllEvents(storage, victim.runId);

        const refused = await receive(storage, victim.runId, victim.hookId, victim.token).catch(
          (error: unknown) => error
        );
        expectRefusedBy(refused, claimer, victim.token);
        expect(await listAllEvents(storage, victim.runId)).toEqual(before);

        const delivered = await receive(storage, claimer.runId, claimer.hookId, victim.token);
        expect(delivered.event?.eventType).toBe('hook_received');
      });

      test('F3: a chain of takeovers redirects to its last claimer', async () => {
        const a = await heldToken('force-chain-a');
        const b = await forceClaim(a.token, 'force-chain-b');
        const c = await forceClaim(a.token, 'force-chain-c');
        expect(c.result.hook?.claimedFrom).toMatchObject({ runId: b.runId, hookId: b.hookId });

        for (const old of [a, b]) {
          const refused = await receive(storage, old.runId, old.hookId, a.token).catch(
            (error: unknown) => error
          );
          expectRefusedBy(refused, c, a.token);
        }
      });

      test('F4: takes a finished victim’s retained token without writing to its log', async () => {
        const runId = await startedRun(storage, 'force-finished-victim');
        const hookId = unique('whook_victim');
        const token = unique('claimed');
        await createHook(storage, runId, hookId, token, {
          tokenRetentionUntil: new Date(Date.now() + 60_000),
        });
        await completeRun(storage, runId, { done: true });
        const before = await listAllEvents(storage, runId);

        const claimer = await forceClaim(token);
        expect(claimer.result.event?.eventType).toBe('hook_created');
        expect(dataOf(claimer.result.event)?.forceClaimedFrom).toEqual({ runId, hookId });
        expect(claimer.result.hook?.claimedFrom).toEqual({ runId, hookId });
        expect(await listAllEvents(storage, runId)).toEqual(before);
        expect((await storage.hooks.getByToken(token)).runId).toBe(claimer.runId);

        await expect(receive(storage, runId, hookId, token)).rejects.toSatisfy(
          HookNotFoundError.is
        );
      });

      test('F5: a run takes over its own earlier hook', async () => {
        const runId = await startedRun(storage, 'force-self');
        const first = unique('whook_first');
        const second = unique('whook_second');
        const token = unique('claimed');
        await createHook(storage, runId, first, token);

        const result = await createHook(storage, runId, second, token, { force: true });
        expect(result.event?.eventType).toBe('hook_created');
        expect(result.hook?.claimedFrom).toMatchObject({ runId, hookId: first });

        const log = await listAllEvents(storage, runId);
        expect(eventTypes(log)).toEqual([
          'run_created',
          'run_started',
          'hook_created',
          'hook_disposed',
          'hook_created',
        ]);
        expect(log.map((event) => event.correlationId).slice(2)).toEqual([first, first, second]);
        expect(dataOf(log[3])).toMatchObject({ forceClaimedBy: { runId, hookId: second } });
        expect((await storage.hooks.getByToken(token)).hookId).toBe(second);
      });

      test('F6: refuses to take a token from a live run below the force-claim spec version', async () => {
        const victim = await heldToken(
          'force-legacy-victim',
          SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM - 1
        );
        const before = await listAllEvents(storage, victim.runId);

        const claimer = await forceClaim(victim.token);
        expect(claimer.result.event?.eventType).toBe('hook_conflict');
        expect(dataOf(claimer.result.event)).toMatchObject({
          token: victim.token,
          conflictingRunId: victim.runId,
          forceRefusedReason: 'victim-spec-version',
        });
        expect(claimer.result.hook).toBeUndefined();
        expect(await listAllEvents(storage, victim.runId)).toEqual(before);
        expect(await storage.hooks.getByToken(victim.token)).toMatchObject({
          runId: victim.runId,
          hookId: victim.hookId,
        });
      });

      test('F7: a forced create on a free token makes an ordinary hook', async () => {
        const token = unique('free');
        const claimer = await forceClaim(token);
        expect(claimer.result.event?.eventType).toBe('hook_created');
        expect(dataOf(claimer.result.event)?.forceClaimedFrom).toBeUndefined();
        expect(claimer.result.hook?.claimedFrom).toBeUndefined();
        expect((await storage.hooks.getByToken(token)).claimedFrom).toBeUndefined();
      });

      test('F8: no delivery lands in the victim’s log after its hook_disposed', async () => {
        const victim = await heldToken('force-delivery-race');
        const claimerRunId = await startedRun(storage, 'force-delivery-race-claimer');
        const claimerHookId = unique('whook_claimer');
        const deliveries = 24;

        const writes = Array.from({ length: deliveries + 1 }, (_, index) =>
          index === deliveries / 2
            ? createHook(storage, claimerRunId, claimerHookId, victim.token, { force: true })
            : receive(storage, victim.runId, victim.hookId, victim.token, index)
        );
        const outcomes = await Promise.allSettled(writes);
        const takeover = outcomes.splice(deliveries / 2, 1)[0];
        expect(takeover.status).toBe('fulfilled');

        let accepted = 0;
        for (const outcome of outcomes) {
          if (outcome.status === 'fulfilled') {
            expect(outcome.value.event?.eventType).toBe('hook_received');
            accepted += 1;
          } else {
            expectRefusedBy(
              outcome.reason,
              { runId: claimerRunId, hookId: claimerHookId },
              victim.token
            );
          }
        }

        const types = eventTypes(await listAllEvents(storage, victim.runId));
        const disposedAt = types.indexOf('hook_disposed');
        expect(disposedAt).toBeGreaterThan(-1);
        expect(types.slice(disposedAt + 1)).toEqual([]);
        expect(types.filter((type) => type === 'hook_received')).toHaveLength(accepted);
      });

      test('F9: two racing claimers form a chain and neither conflicts', async () => {
        const victim = await heldToken('force-claimer-race');
        const runs = await Promise.all([
          startedRun(storage, 'force-claimer-race-1'),
          startedRun(storage, 'force-claimer-race-2'),
        ]);
        const claimers = runs.map((runId) => ({ runId, hookId: unique('whook_claimer') }));

        const results = await Promise.all(
          claimers.map(({ runId, hookId }) =>
            createHook(storage, runId, hookId, victim.token, { force: true })
          )
        );
        for (const result of results) expect(result.event?.eventType).toBe('hook_created');

        const owner = await storage.hooks.getByToken(victim.token);
        const last = claimers.find((claimer) => claimer.hookId === owner.hookId)!;
        const first = claimers.find((claimer) => claimer !== last)!;
        expect(owner.claimedFrom).toMatchObject(first);
        expect(results[claimers.indexOf(first)].hook?.claimedFrom).toMatchObject({
          runId: victim.runId,
          hookId: victim.hookId,
        });

        const victimLog = await listAllEvents(storage, victim.runId);
        expect(eventTypes(victimLog).filter((type) => type === 'hook_disposed')).toHaveLength(1);
        expect(dataOf(victimLog.at(-1))?.forceClaimedBy).toEqual(first);
        const firstLog = await listAllEvents(storage, first.runId);
        expect(firstLog.at(-1)?.eventType).toBe('hook_disposed');
        expect(dataOf(firstLog.at(-1))?.forceClaimedBy).toEqual(last);
      });

      test('F10: replaying a forced create is a conflict, not a second takeover', async () => {
        const victim = await heldToken('force-replay');
        const claimer = await forceClaim(victim.token);
        const victimBefore = await listAllEvents(storage, victim.runId);
        const claimerBefore = await listAllEvents(storage, claimer.runId);

        await expect(
          createHook(storage, claimer.runId, claimer.hookId, victim.token, { force: true })
        ).rejects.toSatisfy(EntityConflictError.is);
        expect(await listAllEvents(storage, victim.runId)).toEqual(victimBefore);
        expect(await listAllEvents(storage, claimer.runId)).toEqual(claimerBefore);
      });

      test('F11: a finished claimer cannot take a token', async () => {
        const victim = await heldToken('force-finished-claimer');
        const before = await listAllEvents(storage, victim.runId);
        const claimerRunId = await startedRun(storage, 'force-finished-claimer');
        await completeRun(storage, claimerRunId, { done: true });

        await expect(
          createHook(storage, claimerRunId, unique('whook_claimer'), victim.token, {
            force: true,
          })
        ).rejects.toSatisfy(EntityConflictError.is);
        expect(await listAllEvents(storage, victim.runId)).toEqual(before);
        expect((await storage.hooks.getByToken(victim.token)).hookId).toBe(victim.hookId);
      });

      test('F12: replaying a forced create after a later takeover is refused and keeps the later owner', async () => {
        const victim = await heldToken('force-replay-after-takeover-v');
        const first = await forceClaim(victim.token, 'force-replay-after-takeover-c');
        const second = await forceClaim(victim.token, 'force-replay-after-takeover-d');
        const firstBefore = await listAllEvents(storage, first.runId);
        const secondBefore = await listAllEvents(storage, second.runId);

        await expect(
          createHook(storage, first.runId, first.hookId, victim.token, { force: true })
        ).rejects.toSatisfy(EntityConflictError.is);

        expect((await storage.hooks.getByToken(victim.token)).hookId).toBe(second.hookId);
        expect(await listAllEvents(storage, first.runId)).toEqual(firstBefore);
        expect(await listAllEvents(storage, second.runId)).toEqual(secondBefore);
      });

      test('F13: 20 simultaneous forced claimers all succeed and form one chain', async () => {
        const victim = await heldToken('force-burst-victim');
        const count = 20;
        const runs = await Promise.all(
          Array.from({ length: count }, (_, i) => startedRun(storage, `force-burst-${i}`))
        );
        const claimers = runs.map((runId) => ({ runId, hookId: unique('whook_burst') }));

        const results = await Promise.all(
          claimers.map(({ runId, hookId }) =>
            createHook(storage, runId, hookId, victim.token, { force: true })
          )
        );
        for (const result of results) {
          expect(result.event?.eventType).toBe('hook_created');
        }

        const owner = await storage.hooks.getByToken(victim.token);
        expect(claimers.some((c) => c.hookId === owner.hookId)).toBe(true);

        let disposedCount = 0;
        for (const { runId } of claimers) {
          const log = await listAllEvents(storage, runId);
          const disposed = log.filter((event) => event.eventType === 'hook_disposed');
          if (runId === owner.runId) {
            expect(disposed).toHaveLength(0);
          } else {
            expect(disposed).toHaveLength(1);
            disposedCount += 1;
          }
        }
        expect(disposedCount).toBe(count - 1);
      }, 30_000);

      test.runIf(options.capabilities?.inBandFence)(
        'F14: in-band forced takeover respects the fence and advances only the claimer’s count',
        async () => {
          const victimRunId = await startedRun(
            storage,
            'force-fence-victim',
            SPEC_VERSION_SINGLE_ORCHESTRATOR
          );
          const victimHookId = unique('whook_fence_victim');
          const token = unique('fence-claimed');
          await storage.events.create(
            victimRunId,
            {
              eventType: 'hook_created',
              specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
              correlationId: victimHookId,
              eventData: { token },
            },
            { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
          );

          const claimerRunId = await startedRun(
            storage,
            'force-fence-claimer',
            SPEC_VERSION_SINGLE_ORCHESTRATOR
          );
          const claimerHookId = unique('whook_fence_claimer');

          // A stale in-band forced create is refused with 412 and leaves the victim untouched.
          const victimBefore = await listAllEvents(storage, victimRunId);
          await expect(
            storage.events.create(
              claimerRunId,
              {
                eventType: 'hook_created',
                specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
                correlationId: claimerHookId,
                eventData: { token, force: true },
              },
              { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 5 }
            )
          ).rejects.toSatisfy(InBandSupersededError.is);
          expect(await listAllEvents(storage, victimRunId)).toEqual(victimBefore);
          expect((await storage.hooks.getByToken(token)).hookId).toBe(victimHookId);

          // A fenced cross-run forced takeover allocates 1 in-band event on the claimer
          // (not 2) and leaves the victim's seqInBand unchanged.
          const created = await storage.events.create(
            claimerRunId,
            {
              eventType: 'hook_created',
              specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
              correlationId: claimerHookId,
              eventData: { token, force: true },
            },
            { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
          );
          expect(created.event?.eventType).toBe('hook_created');
          expect(created.allocated).toBe(1);

          const claimerList = await storage.events.list({ runId: claimerRunId });
          expect(claimerList.snapshot?.seqInBand).toBe(IN_BAND_SEQ_AT_RUN_CREATION + 1);

          const victimList = await storage.events.list({ runId: victimRunId });
          expect(victimList.snapshot?.seqInBand).toBe(IN_BAND_SEQ_AT_RUN_CREATION + 1);
          expect(victimList.snapshot?.seq).toBe(4);

          // A fenced self-takeover appends both hook_disposed and hook_created to the
          // same run, so it allocates 2 and advances seqInBand by 2.
          const selfHookId = unique('whook_fence_self');
          const selfClaim = await storage.events.create(
            claimerRunId,
            {
              eventType: 'hook_created',
              specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
              correlationId: selfHookId,
              eventData: { token, force: true },
            },
            { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 }
          );
          expect(selfClaim.event?.eventType).toBe('hook_created');
          expect(selfClaim.allocated).toBe(2);
          const afterSelf = await storage.events.list({ runId: claimerRunId });
          expect(afterSelf.snapshot?.seqInBand).toBe(IN_BAND_SEQ_AT_RUN_CREATION + 3);
        }
      );
    });
  });
}
