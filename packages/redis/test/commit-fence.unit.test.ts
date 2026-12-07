/**
 * Unit tests for Redis commit fence script, reply parsing, storage spec 9 rules,
 * world capabilities, and queue handler headers (runs without redis-server).
 */

import { describe, expect, test, vi } from 'vitest';
import type { Redis } from 'ioredis';
import {
  EntityConflictError,
  InBandSupersededError,
  RunExpiredError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  IN_BAND_SEQ_AT_RUN_CREATION,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type ValidQueueName,
} from '@workflow/world';
import { COMMIT_SCRIPT, commit, type CommitPlan, type Guard, type Op } from '../src/commit.js';
import { createWorld } from '../src/index.js';
import { createStorage } from '../src/storage.js';
import { fromCbor, generateUlid } from '../src/utils.js';

const SPEC9 = SPEC_VERSION_SINGLE_ORCHESTRATOR;
const SPEC8 = 8;

interface EncodedPlan {
  guards: Guard[];
  ops: Op[];
  events: Array<{
    seq: string;
    hash: string;
    idx: string;
    corr?: string;
    prefix: string;
    width: number;
    body: string;
    band?: boolean;
  }>;
  fence?: { k: string; seqK: string; expected: number };
}

/**
 * Lightweight in-memory Redis simulator executing COMMIT_SCRIPT semantics and
 * the storage read commands so commit/storage fence paths can be verified
 * deterministically without a live redis-server.
 */
function createFakeRedis() {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const zsets = new Map<string, Map<string, number>>();
  const sets = new Map<string, Set<string>>();
  const callLog: string[] = [];

  const existsKey = (k: string) =>
    strings.has(k) || hashes.has(k) || zsets.has(k) || sets.has(k);

  const deleteKey = (k: string) => {
    strings.delete(k);
    hashes.delete(k);
    zsets.delete(k);
    sets.delete(k);
  };

  const checkGuard = (g: Guard): boolean => {
    switch (g.t) {
      case 'status_in': {
        const s = hashes.get(g.k)?.get('status');
        return s !== undefined && g.v.includes(s);
      }
      case 'status_not_in': {
        const s = hashes.get(g.k)?.get('status');
        return s !== undefined && !g.v.includes(s);
      }
      case 'exists':
        return existsKey(g.k);
      case 'absent':
        return !existsKey(g.k);
      case 'field_eq': {
        const v = hashes.get(g.k)?.get(g.f);
        return g.v === null ? v === undefined : v === g.v;
      }
      case 'field_le': {
        const v = hashes.get(g.k)?.get(g.f);
        return v === undefined || v === '' || v <= g.v;
      }
    }
  };

  const runOps = (ops: Op[]) => {
    for (const op of ops) {
      switch (op.o) {
        case 'hset': {
          if (op.fields.length === 0) break;
          let h = hashes.get(op.k);
          if (!h) {
            h = new Map();
            hashes.set(op.k, h);
          }
          for (let i = 0; i < op.fields.length; i += 2) {
            h.set(op.fields[i], op.fields[i + 1]);
          }
          break;
        }
        case 'hdel': {
          const h = hashes.get(op.k);
          if (!h) break;
          for (const f of op.fields) h.delete(f);
          break;
        }
        case 'hsetnx': {
          let h = hashes.get(op.k);
          if (!h) {
            h = new Map();
            hashes.set(op.k, h);
          }
          if (!h.has(op.f)) h.set(op.f, op.v);
          break;
        }
        case 'hincrby': {
          let h = hashes.get(op.k);
          if (!h) {
            h = new Map();
            hashes.set(op.k, h);
          }
          const cur = Number(h.get(op.f) ?? '0');
          h.set(op.f, String(cur + op.by));
          break;
        }
        case 'del':
          deleteKey(op.k);
          break;
        case 'set':
          strings.set(op.k, op.v);
          break;
        case 'zadd': {
          let z = zsets.get(op.k);
          if (!z) {
            z = new Map();
            zsets.set(op.k, z);
          }
          z.set(op.m, op.s);
          break;
        }
        case 'zrem':
          zsets.get(op.k)?.delete(op.m);
          break;
        case 'sadd': {
          let s = sets.get(op.k);
          if (!s) {
            s = new Set();
            sets.set(op.k, s);
          }
          s.add(op.m);
          break;
        }
        case 'srem':
          sets.get(op.k)?.delete(op.m);
          break;
        case 'drop_hooks': {
          for (const hookId of sets.get(op.idx) ?? []) {
            const token = hashes.get(op.hookPrefix + hookId)?.get('token');
            if (token && strings.get(op.tokenPrefix + token) === hookId) {
              strings.delete(op.tokenPrefix + token);
            }
            deleteKey(op.hookPrefix + hookId);
          }
          deleteKey(op.idx);
          break;
        }
        case 'drop_set': {
          for (const member of sets.get(op.idx) ?? []) {
            deleteKey(op.prefix + member);
          }
          deleteKey(op.idx);
          break;
        }
        case 'if':
          if (checkGuard(op.guard)) runOps(op.ops);
          break;
      }
    }
  };

  const parseBound = (bound: string): { value: number; exclusive: boolean } => {
    if (bound === '-inf') return { value: -Infinity, exclusive: false };
    if (bound === '+inf') return { value: Infinity, exclusive: false };
    if (bound.startsWith('(')) return { value: Number(bound.slice(1)), exclusive: true };
    return { value: Number(bound), exclusive: false };
  };

  const zrangeEntries = (key: string, minStr: string, maxStr: string, rev: boolean, limit?: number) => {
    const z = zsets.get(key);
    if (!z) return [];
    const min = parseBound(minStr);
    const max = parseBound(maxStr);
    const entries = [...z.entries()].filter(([, score]) => {
      const okMin = min.exclusive ? score > min.value : score >= min.value;
      const okMax = max.exclusive ? score < max.value : score <= max.value;
      return okMin && okMax;
    });
    entries.sort((a, b) => (rev ? b[1] - a[1] || b[0].localeCompare(a[0]) : a[1] - b[1] || a[0].localeCompare(b[0])));
    const sliced = limit !== undefined ? entries.slice(0, limit) : entries;
    return sliced.map(([member]) => member);
  };

  let evalCalls = 0;

  const redis = {
    eval: vi.fn(async (script: string, _numKeys: number, arg: string) => {
      evalCalls += 1;
      callLog.push('eval');
      expect(script).toBe(COMMIT_SCRIPT);
      const plan = JSON.parse(arg) as EncodedPlan;

      let rawFence: string | undefined;
      if (plan.fence) {
        rawFence = strings.get(plan.fence.k);
        const cur = Number(rawFence ?? '1');
        if (cur !== plan.fence.expected) {
          return [2, Number(strings.get(plan.fence.seqK) ?? '0'), cur];
        }
      }

      for (let i = 0; i < plan.guards.length; i++) {
        if (!checkGuard(plan.guards[i])) {
          return [0, i + 1];
        }
      }

      runOps(plan.ops);

      const reply: Array<number | string> = [1];
      let band = 0;
      for (const ev of plan.events) {
        const slot = Number(strings.get(ev.seq) ?? '0') + 1;
        strings.set(ev.seq, String(slot));
        const eventId = ev.prefix + String(slot).padStart(ev.width, '0');
        let h = hashes.get(ev.hash);
        if (!h) {
          h = new Map();
          hashes.set(ev.hash, h);
        }
        h.set(eventId, ev.body);
        let z = zsets.get(ev.idx);
        if (!z) {
          z = new Map();
          zsets.set(ev.idx, z);
        }
        z.set(eventId, slot);
        if (ev.corr) {
          let cz = zsets.get(ev.corr);
          if (!cz) {
            cz = new Map();
            zsets.set(ev.corr, cz);
          }
          cz.set(eventId, slot);
        }
        if (ev.band !== false) band += 1;
        reply.push(eventId);
      }

      if (plan.fence && band > 0) {
        if (rawFence === undefined) {
          strings.set(plan.fence.k, '1');
        }
        const cur = Number(strings.get(plan.fence.k) ?? '0');
        strings.set(plan.fence.k, String(cur + band));
      }

      return reply;
    }),
    mget: vi.fn(async (...keys: string[]) => {
      callLog.push('mget');
      return keys.map((k) => strings.get(k) ?? null);
    }),
    get: vi.fn(async (k: string) => {
      callLog.push('get');
      return strings.get(k) ?? null;
    }),
    exists: vi.fn(async (k: string) => {
      callLog.push('exists');
      return existsKey(k) ? 1 : 0;
    }),
    hget: vi.fn(async (k: string, f: string) => {
      callLog.push('hget');
      return hashes.get(k)?.get(f) ?? null;
    }),
    hgetall: vi.fn(async (k: string) => {
      callLog.push('hgetall');
      const h = hashes.get(k);
      if (!h) return {};
      return Object.fromEntries(h.entries());
    }),
    hmget: vi.fn(async (k: string, ...fields: string[]) => {
      callLog.push('hmget');
      const h = hashes.get(k);
      return fields.map((f) => h?.get(f) ?? null);
    }),
    zrange: vi.fn(async (k: string, start: number, stop: number) => {
      callLog.push('zrange');
      const entries = [...(zsets.get(k)?.entries() ?? [])].sort(
        (a, b) => a[1] - b[1] || a[0].localeCompare(b[0])
      );
      const end = stop < 0 ? entries.length + stop + 1 : stop + 1;
      return entries.slice(start, end).map(([m]) => m);
    }),
    zrangebyscore: vi.fn(async (k: string, min: string, max: string, _lim?: string, _off?: number, count?: number) => {
      callLog.push('zrangebyscore');
      return zrangeEntries(k, min, max, false, count);
    }),
    zrevrangebyscore: vi.fn(async (k: string, max: string, min: string, _lim?: string, _off?: number, count?: number) => {
      callLog.push('zrevrangebyscore');
      return zrangeEntries(k, min, max, true, count);
    }),
    smembers: vi.fn(async (k: string) => [...(sets.get(k) ?? [])]),
  };

  return {
    redis: redis as unknown as Redis,
    strings,
    hashes,
    callLog,
    getEvalCalls: () => evalCalls,
    resetEvalCalls: () => {
      evalCalls = 0;
    },
  };
}

describe('commit.ts Lua fence and reply parsing', () => {
  test('COMMIT_SCRIPT checks fence before guards and increments fence after event appends', () => {
    const fenceCheckIdx = COMMIT_SCRIPT.indexOf('if plan.fence and plan.fence ~= cjson.null then');
    const guardsLoopIdx = COMMIT_SCRIPT.indexOf('for i, g in ipairs(plan.guards) do');
    const eventsLoopIdx = COMMIT_SCRIPT.indexOf('for _, ev in ipairs(plan.events) do');
    const fenceIncrIdx = COMMIT_SCRIPT.indexOf('redis.call(\'INCRBY\', plan.fence.k, band)');

    expect(fenceCheckIdx).toBeGreaterThan(-1);
    expect(guardsLoopIdx).toBeGreaterThan(fenceCheckIdx);
    expect(eventsLoopIdx).toBeGreaterThan(guardsLoopIdx);
    expect(fenceIncrIdx).toBeGreaterThan(eventsLoopIdx);
    expect(COMMIT_SCRIPT).toContain("return {2, tonumber(redis.call('GET', plan.fence.seqK) or '0'), cur}");
    expect(COMMIT_SCRIPT).toContain("elseif op.o == 'if' then");
  });

  test('commit parses reply code 1, 0, and 2 (superseded) and passes fence in plan JSON', async () => {
    let lastEncoded = '';
    let nextReply: (number | string)[] = [1, 'evnt_00000000000000000000000001'];
    const mockRedis = {
      eval: vi.fn(async (_script: string, _n: number, arg: string) => {
        lastEncoded = arg;
        return nextReply;
      }),
    } as unknown as Redis;

    const basePlan: CommitPlan = {
      guards: [],
      ops: [],
      fence: { k: 'p:ev:ib:r1', seqK: 'p:ev:seq:r1', expected: 2 },
    };

    const okRes = await commit(mockRedis, basePlan);
    expect(okRes).toEqual({
      ok: true,
      eventIds: ['evnt_00000000000000000000000001'],
      eventId: 'evnt_00000000000000000000000001',
    });
    expect(JSON.parse(lastEncoded).fence).toEqual(basePlan.fence);

    nextReply = [1];
    expect(await commit(mockRedis, { guards: [], ops: [] })).toEqual({
      ok: true,
      eventIds: [],
      eventId: undefined,
    });
    expect(JSON.parse(lastEncoded).fence).toBeUndefined();

    nextReply = [0, 3];
    expect(await commit(mockRedis, basePlan)).toEqual({
      ok: false,
      failedGuard: 3,
    });

    nextReply = [2, 7, 4];
    expect(await commit(mockRedis, basePlan)).toEqual({
      ok: false,
      superseded: { seq: 7, seqInBand: 4 },
    });
  });
});

describe('storage.ts spec 9 fence and single-orchestrator rules (simulated Redis)', () => {
  test('400 on inBand write without expectedSeqInBand before touching Redis', async () => {
    const fake = createFakeRedis();
    const { storage } = await createStorage({ redis: fake.redis, config: { keyPrefix: 'u' } });

    const err = await storage.events
      .create(
        'wrun_01J00000000000000000000001',
        { eventType: 'run_started', specVersion: SPEC9 },
        { inBand: true }
      )
      .catch((e) => e);

    expect(WorkflowWorldError.is(err)).toBe(true);
    expect(err.status).toBe(400);
    expect(fake.callLog).toHaveLength(0);
  });

  test('run_created initializes ev:ib for spec 9 and spec 8; list reads MGET before ZRANGEBYSCORE', async () => {
    const fake = createFakeRedis();
    const { storage } = await createStorage({ redis: fake.redis, config: { keyPrefix: 'u' } });

    for (const spec of [SPEC9, SPEC8]) {
      const created = await storage.events.create(null, {
        eventType: 'run_created',
        specVersion: spec,
        eventData: {
          deploymentId: 'dpl_u',
          workflowName: `wf_${spec}`,
          input: new Uint8Array([1]),
        },
      });
      const runId = created.run.runId;
      expect(created.allocated).toBe(1);
      expect(fake.strings.get(`u:ev:ib:${runId}`)).toBe(String(IN_BAND_SEQ_AT_RUN_CREATION));

      fake.callLog.length = 0;
      const listed = await storage.events.list({ runId });
      expect(listed.snapshot).toEqual({ seq: 1, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION });
      expect(fake.callLog.indexOf('mget')).toBe(0);
      expect(fake.callLog.indexOf('zrangebyscore')).toBeGreaterThan(0);
    }
  });

  test('stale in-band write throws InBandSupersededError without retrying and leaves log unchanged', async () => {
    const fake = createFakeRedis();
    const { storage } = await createStorage({ redis: fake.redis, config: { keyPrefix: 'u' } });

    const created = await storage.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC9,
      eventData: { deploymentId: 'dpl_u', workflowName: 'wf', input: new Uint8Array([1]) },
    });
    const runId = created.run.runId;

    await storage.events.create(
      runId,
      { eventType: 'run_started', specVersion: SPEC9 },
      { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
    );

    fake.resetEvalCalls();
    const err = await storage.events
      .create(
        runId,
        {
          eventType: 'wait_created',
          correlationId: 'wait_stale',
          specVersion: SPEC9,
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
      )
      .catch((e) => e);

    expect(InBandSupersededError.is(err)).toBe(true);
    expect(err.status).toBe(412);
    expect(err.seq).toBe(2);
    expect(err.seqInBand).toBe(IN_BAND_SEQ_AT_RUN_CREATION + 1);
    expect(fake.getEvalCalls()).toBe(1);

    const listed = await storage.events.list({ runId });
    expect(listed.snapshot).toEqual({ seq: 2, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 });
    expect(listed.data).toHaveLength(2);
  });

  test('no-op run_started on running run: stale gets 412, current gets allocated 0 without bumping count', async () => {
    const fake = createFakeRedis();
    const { storage } = await createStorage({ redis: fake.redis, config: { keyPrefix: 'u' } });

    const created = await storage.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC9,
      eventData: { deploymentId: 'dpl_u', workflowName: 'wf', input: new Uint8Array([1]) },
    });
    const runId = created.run.runId;

    const firstStart = await storage.events.create(
      runId,
      { eventType: 'run_started', specVersion: SPEC9 },
      { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
    );
    expect(firstStart.allocated).toBe(1);

    const staleErr = await storage.events
      .create(
        runId,
        { eventType: 'run_started', specVersion: SPEC9 },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
      )
      .catch((e) => e);
    expect(InBandSupersededError.is(staleErr)).toBe(true);
    expect(staleErr.status).toBe(412);

    const noopStart = await storage.events.create(
      runId,
      { eventType: 'run_started', specVersion: SPEC9 },
      { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 }
    );
    expect(noopStart.allocated).toBe(0);
    expect(noopStart.run?.status).toBe('running');

    const listed = await storage.events.list({ runId });
    expect(listed.snapshot).toEqual({ seq: 2, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 });
  });

  test('spec 9 appendStepOrWait9: inline step_started, duplicate outcomes, terminal rules, occurredAt, and fence-first', async () => {
    const fake = createFakeRedis();
    const { storage } = await createStorage({ redis: fake.redis, config: { keyPrefix: 'u' } });

    const created = await storage.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC9,
      eventData: { deploymentId: 'dpl_u', workflowName: 'wf', input: new Uint8Array([1]) },
    });
    const runId = created.run.runId;

    // Inline step_started with occurredAt.
    const occurredAt = new Date(Date.now() - 3_600_000);
    const started = await storage.events.create(
      runId,
      {
        eventType: 'step_started',
        correlationId: 'step_1',
        specVersion: SPEC9,
        eventData: {
          stepName: 'compute',
          workflowName: 'wf',
          input: new Uint8Array([10, 20, 30]),
          inline: true,
          attempt: 1,
        },
      },
      { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION, occurredAt }
    );
    expect(started.allocated).toBe(1);
    expect(+new Date(started.event!.createdAt)).toBe(+occurredAt);

    const step = await storage.steps.get(runId, 'step_1');
    expect(step.stepName).toBe('compute');
    expect(step.status).toBe('running');
    expect(step.attempt).toBe(1);
    expect([...new Uint8Array(step.input as Uint8Array)]).toEqual([10, 20, 30]);

    // Out-of-band step_completed twice: both append without refusal or retry, first output kept on step projection.
    fake.resetEvalCalls();
    await storage.events.create(
      runId,
      {
        eventType: 'step_completed',
        correlationId: 'step_1',
        specVersion: SPEC9,
        eventData: { result: new Uint8Array([99]) },
      },
      { inBand: false }
    );
    await storage.events.create(
      runId,
      {
        eventType: 'step_completed',
        correlationId: 'step_1',
        specVersion: SPEC9,
        eventData: { result: new Uint8Array([100]) },
      },
      { inBand: false }
    );
    expect(fake.getEvalCalls()).toBe(2);
    const doneStep = await storage.steps.get(runId, 'step_1');
    expect(doneStep.status).toBe('completed');
    expect([...new Uint8Array(doneStep.output as Uint8Array)]).toEqual([99]);

    // Unknown step_completed still appends.
    await expect(
      storage.events.create(
        runId,
        {
          eventType: 'step_completed',
          correlationId: 'step_unknown',
          specVersion: SPEC9,
          eventData: { result: new Uint8Array([7]) },
        },
        { inBand: false }
      )
    ).resolves.toBeDefined();

    // Out-of-band wait_completed -> 409 wait-completion-in-band-only.
    const waitErr = await storage.events
      .create(
        runId,
        {
          eventType: 'wait_completed',
          correlationId: 'wait_1',
          specVersion: SPEC9,
          eventData: { resumeAt: new Date() },
        },
        { inBand: false }
      )
      .catch((e) => e);
    expect(waitErr).toMatchObject({ status: 409, code: 'wait-completion-in-band-only' });

    // Complete run in-band; stale writer then gets 412 instead of 409/410.
    await storage.events.create(
      runId,
      {
        eventType: 'run_completed',
        specVersion: SPEC9,
        eventData: { output: new Uint8Array([1]) },
      },
      { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 }
    );

    const staleStepErr = await storage.events
      .create(
        runId,
        {
          eventType: 'step_created',
          correlationId: 'step_stale',
          specVersion: SPEC9,
          eventData: { stepName: 's', input: new Uint8Array([1]) },
        },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 }
      )
      .catch((e) => e);
    expect(InBandSupersededError.is(staleStepErr)).toBe(true);

    // Out-of-band scheduling event on terminal run -> RunExpiredError.
    const expiredErr = await storage.events
      .create(
        runId,
        {
          eventType: 'step_started',
          correlationId: 'step_late',
          specVersion: SPEC9,
          eventData: { stepName: 's', attempt: 1 },
        },
        { inBand: false }
      )
      .catch((e) => e);
    expect(RunExpiredError.is(expiredErr)).toBe(true);

    // In-band wait_completed on terminal run at current count still appends.
    await expect(
      storage.events.create(
        runId,
        {
          eventType: 'wait_completed',
          correlationId: 'wait_1',
          specVersion: SPEC9,
          eventData: { resumeAt: new Date() },
        },
        { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 2 }
      )
    ).resolves.toBeDefined();

    // Spec 8 run keeps entity refusals (404 unknown step, 409 dup step_completed).
    const s8 = await storage.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC8,
      eventData: { deploymentId: 'dpl_u', workflowName: 'wf8', input: new Uint8Array([1]) },
    });
    const s8RunId = s8.run.runId;
    const s8Missing = await storage.events
      .create(s8RunId, {
        eventType: 'step_completed',
        correlationId: 'missing',
        specVersion: SPEC8,
        eventData: { result: new Uint8Array([1]) },
      })
      .catch((e) => e);
    expect(WorkflowWorldError.is(s8Missing)).toBe(true);
    expect(s8Missing.status).toBe(404);

    await storage.events.create(s8RunId, {
      eventType: 'step_created',
      correlationId: 'step_s8',
      specVersion: SPEC8,
      eventData: { stepName: 's', input: new Uint8Array([1]) },
    });
    await storage.events.create(s8RunId, {
      eventType: 'step_completed',
      correlationId: 'step_s8',
      specVersion: SPEC8,
      eventData: { result: new Uint8Array([1]) },
    });
    const s8Dup = await storage.events
      .create(s8RunId, {
        eventType: 'step_completed',
        correlationId: 'step_s8',
        specVersion: SPEC8,
        eventData: { result: new Uint8Array([2]) },
      })
      .catch((e) => e);
    expect(EntityConflictError.is(s8Dup)).toBe(true);
  });

  test('resilient in-band run_started creates and starts in one commit', async () => {
    const fake = createFakeRedis();
    const { storage } = await createStorage({ redis: fake.redis, config: { keyPrefix: 'u' } });
    const evalMock = fake.redis.eval as unknown as {
      getMockImplementation():
        | ((script: string, numKeys: number, arg: string) => Promise<unknown>)
        | undefined;
      mockImplementation(
        fn: (script: string, numKeys: number, arg: string) => Promise<unknown>
      ): unknown;
    };
    const original = evalMock.getMockImplementation()!;
    // A creation that commits without its start is the old split. Advance the
    // in-band count before the caller can start, the way a concurrent writer would.
    evalMock.mockImplementation(async (script, numKeys, arg) => {
      const result = await original(script, numKeys, arg);
      let plan: EncodedPlan | undefined;
      try {
        plan = JSON.parse(arg) as EncodedPlan;
      } catch {
        return result;
      }
      const types = (plan.events ?? []).map(
        (event) => fromCbor<{ eventType?: string }>(event.body)?.eventType
      );
      const hash = plan.events?.[0]?.hash;
      const runId = hash?.startsWith('u:ev:') ? hash.slice('u:ev:'.length) : undefined;
      if (
        Array.isArray(result) &&
        result[0] === 1 &&
        runId &&
        types.includes('run_created') &&
        !types.includes('run_started')
      ) {
        const ibKey = `u:ev:ib:${runId}`;
        const cur = Number(fake.strings.get(ibKey) ?? String(IN_BAND_SEQ_AT_RUN_CREATION));
        fake.strings.set(ibKey, String(cur + 1));
      }
      return result;
    });

    const start = {
      eventType: 'run_started' as const,
      specVersion: SPEC9,
      eventData: {
        deploymentId: 'dpl_u',
        workflowName: 'resilient-atomic',
        input: new Uint8Array([1]),
      },
    };

    const staleId = `wrun_${generateUlid()}`;
    const staleErr = await storage.events
      .create(staleId, start, {
        inBand: true,
        expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1,
      })
      .catch((err) => err);
    expect(InBandSupersededError.is(staleErr)).toBe(true);
    expect(staleErr.status).toBe(412);
    expect(fake.hashes.has(`u:runs:${staleId}`)).toBe(false);
    expect(fake.strings.has(`u:ev:seq:${staleId}`)).toBe(false);
    const missing = await storage.runs.get(staleId).catch((err) => err);
    expect(WorkflowRunNotFoundError.is(missing)).toBe(true);

    const runId = `wrun_${generateUlid()}`;
    const created = await storage.events.create(runId, start, {
      inBand: true,
      expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
    });
    expect(created.allocated).toBe(1);
    expect(created.run?.status).toBe('running');
    expect(fake.strings.get(`u:ev:ib:${runId}`)).toBe(String(IN_BAND_SEQ_AT_RUN_CREATION + 1));

    const repeated = await storage.events.create(runId, start, {
      inBand: true,
      expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1,
    });
    expect(repeated.allocated).toBe(0);
    expect(repeated.run?.status).toBe('running');

    const listed = await storage.events.list({ runId });
    expect(listed.data.map((event) => event.eventType)).toEqual(['run_created', 'run_started']);
    expect(listed.snapshot).toEqual({ seq: 2, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION + 1 });
  });
});

describe('index.ts capabilities and mintedSpecVersion', () => {
  test('declares inBandFence, maxConcurrency and rateLimits, defaults to spec 10, respects WORKFLOW_SPEC_VERSION', async () => {
    const fake = createFakeRedis();
    const prev = process.env.WORKFLOW_SPEC_VERSION;
    const capabilities = {
      inBandFence: true,
      maxConcurrency: true,
      rateLimits: true,
      hookRetention: { active: true },
      hookForceClaim: true,
      atomicStartHook: { active: true },
    };
    const worlds: Array<ReturnType<typeof createWorld>> = [];
    try {
      delete process.env.WORKFLOW_SPEC_VERSION;
      const world10 = createWorld({ client: fake.redis });
      worlds.push(world10);
      expect(world10.capabilities).toEqual(capabilities);
      expect(world10.specVersion).toBe(SPEC_VERSION_RATE_LIMITS);

      process.env.WORKFLOW_SPEC_VERSION = '9';
      const world9 = createWorld({ client: fake.redis });
      worlds.push(world9);
      expect(world9.specVersion).toBe(SPEC9);

      process.env.WORKFLOW_SPEC_VERSION = '8';
      const world8 = createWorld({ client: fake.redis });
      worlds.push(world8);
      expect(world8.capabilities).toEqual(capabilities);
      expect(world8.specVersion).toBe(SPEC8);
    } finally {
      for (const w of worlds) {
        await w.close?.();
      }
      if (prev === undefined) delete process.env.WORKFLOW_SPEC_VERSION;
      else process.env.WORKFLOW_SPEC_VERSION = prev;
    }
  });
});

describe('queue.ts per-delivery gate and count ownership', () => {
  /**
   * Minimal Redis string store that runs the three ownership scripts. A
   * regression here is the same bug Opus found: gate and count cleanup keyed
   * by the stable job ID, so a stale delivery releases a newer delivery's
   * gate and wipes its deliveryCount.
   */
  function createScriptRedis() {
    const strings = new Map<string, string>();
    const run = (script: string, keys: string[], argv: string[]): number => {
      const get = (k: string) => strings.get(k);
      const del = (...ks: string[]) => {
        let n = 0;
        for (const k of ks) {
          if (strings.delete(k)) n += 1;
        }
        return n;
      };
      if (script.includes('PEXPIRE')) {
        return get(keys[0]) === argv[0] ? 1 : 0;
      }
      if (script.includes('INCR')) {
        if (get(keys[0]) !== argv[0]) return 0;
        const next = String(Number(strings.get(keys[1]) ?? '0') + 1);
        strings.set(keys[1], next);
        return Number(next);
      }
      if (script.includes('KEYS[1], KEYS[2], KEYS[3]')) {
        return get(keys[0]) === argv[0] ? del(keys[0], keys[1], keys[2]) : 0;
      }
      return get(keys[0]) === argv[0] ? del(keys[0]) : 0;
    };
    return {
      set: (k: string, v: string) => {
        strings.set(k, v);
      },
      get: (k: string) => strings.get(k),
      incr: (k: string) => {
        const next = String(Number(strings.get(k) ?? '0') + 1);
        strings.set(k, next);
        return Number(next);
      },
      eval: (script: string, _n: number, ...args: string[]) => {
        // Mirror ioredis eval(script, numKeys, key1..keyN, arg1..)
        const numKeys = _n;
        return run(script, args.slice(0, numKeys), args.slice(numKeys));
      },
    };
  }

  test('stale delivery cannot release a newer delivery gate or wipe its counts', async () => {
    const {
      RELEASE_GATE_SCRIPT,
      RENEW_GATE_SCRIPT,
      CLEAR_COUNTS_IF_OWNER_SCRIPT,
      INCR_HANDOFF_IF_OWNER_SCRIPT,
    } = await import('../src/queue.js');
    const redis = createScriptRedis();
    const gateKey = 'workflow:q:gate:wrun_1';
    const ownKey = 'workflow:q:own:msg_1';
    const dcKey = 'workflow:q:dc:msg_1';
    const hoKey = 'workflow:q:ho:msg_1';

    // Delivery A acquires the gate and counts the first attempt.
    const tokenA = 'tok_A';
    redis.set(gateKey, tokenA);
    redis.set(ownKey, tokenA);
    expect(redis.incr(dcKey)).toBe(1);

    // Delivery B redelivers after A's lease expires; same job id, new token.
    const tokenB = 'tok_B';
    redis.set(gateKey, tokenB);
    redis.set(ownKey, tokenB);
    expect(redis.incr(dcKey)).toBe(2);

    // Stale A finishes: must not free B's gate, bump handoffs, or drop counts.
    // (Processor order is moveToDelayed first, then this owner-gated incr.)
    expect(redis.eval(RELEASE_GATE_SCRIPT, 1, gateKey, tokenA)).toBe(0);
    expect(redis.get(gateKey)).toBe(tokenB);
    expect(redis.eval(RENEW_GATE_SCRIPT, 1, gateKey, tokenA, '30000')).toBe(0);
    expect(redis.eval(INCR_HANDOFF_IF_OWNER_SCRIPT, 2, ownKey, hoKey, tokenA, '604800')).toBe(0);
    expect(redis.get(hoKey)).toBeUndefined();
    expect(redis.eval(CLEAR_COUNTS_IF_OWNER_SCRIPT, 3, ownKey, dcKey, hoKey, tokenA)).toBe(0);
    expect(redis.get(dcKey)).toBe('2');
    expect(redis.get(ownKey)).toBe(tokenB);

    // B still owns the message after a successful delay: handoff incr, renew, clear.
    expect(redis.eval(INCR_HANDOFF_IF_OWNER_SCRIPT, 2, ownKey, hoKey, tokenB, '604800')).toBe(1);
    expect(redis.get(hoKey)).toBe('1');
    expect(redis.eval(RENEW_GATE_SCRIPT, 1, gateKey, tokenB, '30000')).toBe(1);
    expect(redis.eval(CLEAR_COUNTS_IF_OWNER_SCRIPT, 3, ownKey, dcKey, hoKey, tokenB)).toBe(3);
    expect(redis.get(gateKey)).toBe(tokenB);
    expect(redis.get(dcKey)).toBeUndefined();
    expect(redis.get(hoKey)).toBeUndefined();
    expect(redis.get(ownKey)).toBeUndefined();
    expect(redis.eval(RELEASE_GATE_SCRIPT, 1, gateKey, tokenB)).toBe(1);
    expect(redis.get(gateKey)).toBeUndefined();
  });
});

describe('queue.ts createQueueHandler headers and timeout normalization', () => {
  test('passes deliveryCount from header (or attempt fallback) and normalizes timeoutSeconds', async () => {
    const { createQueue } = await import('../src/queue.js');
    const fake = createFakeRedis();
    const { queue, close } = await createQueue({
      redisUrl: 'redis://127.0.0.1:6379',
      redis: fake.redis,
      config: { keyPrefix: 'unit-q' },
    });

    const seen: Array<{ attempt: number; deliveryCount?: number; messageId: string }> = [];
    let nextReturn: unknown = undefined;
    const httpHandler = queue.createQueueHandler('__wkf_workflow_', async (_msg, meta) => {
      seen.push({
        attempt: meta.attempt,
        deliveryCount: meta.deliveryCount,
        messageId: meta.messageId,
      });
      return nextReturn;
    });

    const send = (headers: Record<string, string>) =>
      httpHandler(
        new Request('http://localhost/.well-known/workflow/v1/flow', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-vqs-queue-name': '__wkf_workflow_test' as ValidQueueName,
            'x-vqs-message-id': 'msg_01',
            ...headers,
          },
          body: JSON.stringify({ runId: 'wrun_1', runSpecVersion: SPEC9 }),
        })
      );

    // Explicit delivery count differs from attempt (after handoff).
    nextReturn = { timeoutSeconds: 0 };
    const r1 = await send({ 'x-vqs-message-attempt': '1', 'x-vqs-message-delivery-count': '3' });
    expect(r1.status).toBe(503);
    expect(await r1.json()).toEqual({ timeoutSeconds: 0 });

    // Missing delivery count falls back to attempt; negative timeoutSeconds acks.
    nextReturn = { timeoutSeconds: -5 };
    const r2 = await send({ 'x-vqs-message-attempt': '2' });
    expect(r2.status).toBe(200);

    // Non-finite timeoutSeconds normalizes to 900.
    nextReturn = { timeoutSeconds: Number.POSITIVE_INFINITY };
    const r3 = await send({ 'x-vqs-message-attempt': '2', 'x-vqs-message-delivery-count': '4' });
    expect(r3.status).toBe(503);
    expect(await r3.json()).toEqual({ timeoutSeconds: 900 });

    expect(seen).toEqual([
      { attempt: 1, deliveryCount: 3, messageId: 'msg_01' },
      { attempt: 2, deliveryCount: 2, messageId: 'msg_01' },
      { attempt: 2, deliveryCount: 4, messageId: 'msg_01' },
    ]);

    // Cleanly close BullMQ queue connection handle without connecting if unused.
    await close().catch(() => {});
  });
});
