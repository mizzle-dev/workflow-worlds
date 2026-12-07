/**
 * Redis Storage Implementation
 *
 * This file implements the Storage interface using Redis data structures:
 * - Runs: Hash for document, Sorted Sets for indexes
 * - Steps: Hash with composite key, Sorted Set index by runId
 * - Events: per-run Hash of eventId -> event, a Sorted Set of eventIds scored
 *   by position, and a per-run sequence counter
 * - Hooks: Hash with token lookup key
 * - Waits: Hash per wait, Set index by runId
 *
 * Each `events.create()` reads the state it depends on, decides, and then
 * commits through one guarded Lua script (see `commit.ts`) that re-checks
 * that state, applies the entity writes and appends the event atomically. A
 * guard that no longer holds writes nothing, and the create decides again from
 * a fresh read.
 */

import type {
  AnyEventRequest,
  CreateEventParams,
  Event,
  EventLogSnapshot,
  EventResult,
  EventsResolveData,
  Hook,
  ListWorkflowRunsParams,
  PaginatedResponse,
  ResolveData,
  StartHook,
  Step,
  Storage,
  Wait,
  WorkflowRun,
} from '@workflow/world';
import {
  ATTRIBUTE_MAX_PER_RUN,
  AttributeValidationError,
  applyAttributeChanges,
  EVENT_ID_BODY_LENGTH,
  EVENT_ID_PREFIX,
  entityResolveData,
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  IN_BAND_SEQ_AT_RUN_CREATION,
  isChildEntityCreationEvent,
  isRateEventType,
  isTerminalRunEventType,
  isTerminalStepStatus,
  isTerminalWorkflowRunStatus,
  purgesUserDataOnFinish,
  requiresNewerWorld,
  slotToEventId,
  SPEC_VERSION_CURRENT,
  stripEventDataRefs,
  TERMINAL_STEP_STATUSES,
  TERMINAL_WORKFLOW_RUN_STATUSES,
  validateAttributeChanges,
  validateUlidTimestamp,
} from '@workflow/world';
import {
  EntityConflictError,
  HookForceClaimedError,
  HookNotFoundError,
  RunExpiredError,
  RunNotSupportedError,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import type { Redis } from 'ioredis';
import { commit, type EventAppend, type FencePlan, type Guard, type Op } from './commit.js';
import {
  decideHookCreate,
  forceClaimedBy,
  HOOK_CLAIM_MAX_ATTEMPTS,
  lostRoundBackoff,
  type TokenHolder,
} from './hook-claim.js';
import {
  eventTime,
  fenceFor,
  isFencedRunModel,
  isStepOrWaitEvent,
  parseFence,
  refuseStaleFirst,
  resilientStartRefusal,
  runModel,
  SPEC9_NEEDS_LIVE_RUN,
  spec9AppendRefusal,
  stepStartAttempt,
  supersededError,
  type Fence,
} from './spec9.js';
import { decideRateWrite, planRateWrite } from './spec10.js';
import {
  decideStartHookAdmission,
  hookRetentionLimitMs,
  refuseStartHookCreate,
  startHookDecisionExpiresAt,
  type StartHookDecision,
} from './start-hook.js';
import {
  serializeForRedis,
  deserializeFromRedis,
  ulidToScore,
  toCbor,
  fromCbor,
  generateUlid,
} from './utils.js';
import { purgedEventData, purgedHook, purgedRun, purgedStep, purgesOnFinish } from './retention.js';


/**
 * How many times one create re-reads and re-decides after a guard it
 * committed under stopped holding. Reached only under sustained contention on
 * a single entity.
 */
const MAX_COMMIT_ATTEMPTS = 25;

const TERMINAL_RUN = [...TERMINAL_WORKFLOW_RUN_STATUSES] as string[];
const TERMINAL_STEP = [...TERMINAL_STEP_STATUSES] as string[];

/**
 * Configuration for Redis storage.
 */
export interface RedisStorageConfig {
  /**
   * Key prefix for all Redis keys.
   * Default: 'workflow'
   */
  keyPrefix?: string;
}

/** Signals that a guard failed and the create should decide again. */
class Retry {}

function filterRun(run: WorkflowRun, resolveData: ResolveData = 'all'): WorkflowRun {
  if (resolveData === 'none') {
    return { ...run, input: undefined, output: undefined } as WorkflowRun;
  }
  return run;
}

function filterStep(step: Step, resolveData: ResolveData = 'all'): Step {
  if (resolveData === 'none') {
    return { ...step, input: undefined, output: undefined } as Step;
  }
  return step;
}

function filterHook(hook: Hook, resolveData: ResolveData = 'all'): Hook {
  if (resolveData === 'none') {
    const { metadata: _metadata, ...rest } = hook;
    return rest as Hook;
  }
  return hook;
}

function filterEvent(event: Event, resolveData: EventsResolveData = 'all'): Event {
  return stripEventDataRefs(event, resolveData);
}

/**
 * A hook as its hash reads back. `retainUntilMs` is `tokenRetentionUntil` in
 * epoch ms, for the terminal sweep's Lua; it is not a Hook field.
 */
function parseHook(fields: Record<string, string> | null): Hook | null {
  const stored = deserializeFromRedis<Hook & { retainUntilMs?: number }>(fields);
  if (!stored) return null;
  const { retainUntilMs: _retainUntilMs, ...hook } = stored;
  return hook;
}

/** Hash fields for an entity; `undefined` fields are left out. */
function fieldsOf(entity: object): string[] {
  return Object.entries(serializeForRedis(entity as Record<string, unknown>)).flat();
}

/**
 * Creates the Storage implementation for Redis.
 */
export async function createStorage(options: {
  redis: Redis;
  config?: RedisStorageConfig;
  /** Deletes a purged run's stream chunks, which live in the streamer. */
  purgeRunStreams?: (runId: string) => Promise<void>;
}): Promise<{ storage: Storage }> {
  const { redis, config = {} } = options;
  const prefix = config.keyPrefix ?? 'workflow';
  const retentionLimitMs = hookRetentionLimitMs(process.env.WORKFLOW_REDIS_HOOK_RETENTION_LIMIT_DAYS);

  // Key helpers
  const keys = {
    // Runs
    run: (runId: string) => `${prefix}:runs:${runId}`,
    runsIdxAll: () => `${prefix}:runs:idx:all`,
    runsIdxWorkflow: (name: string) => `${prefix}:runs:idx:workflow:${name}`,
    runsIdxStatus: (status: string) => `${prefix}:runs:idx:status:${status}`,

    // Steps
    step: (runId: string, stepId: string) => `${prefix}:steps:${runId}:${stepId}`,
    stepsIdxRun: (runId: string) => `${prefix}:steps:idx:run:${runId}`,

    // Events, keyed by position within their run
    eventsHash: (runId: string) => `${prefix}:ev:${runId}`,
    eventsIdx: (runId: string) => `${prefix}:ev:idx:${runId}`,
    eventsSeq: (runId: string) => `${prefix}:ev:seq:${runId}`,
    eventsInBand: (runId: string) => `${prefix}:ev:ib:${runId}`,
    eventsCorrelation: (runId: string, correlationId: string) =>
      `${prefix}:ev:corr:${runId}:${correlationId}`,
    // Events written before positional IDs: a Sorted Set of whole events.
    legacyEventsRun: (runId: string) => `${prefix}:events:${runId}`,

    // Hooks
    hookPrefix: () => `${prefix}:hooks:`,
    hook: (hookId: string) => `${prefix}:hooks:${hookId}`,
    hookTokenPrefix: () => `${prefix}:hooks:token:`,
    hookToken: (token: string) => `${prefix}:hooks:token:${token}`,
    hooksIdxRun: (runId: string) => `${prefix}:hooks:idx:run:${runId}`,

    // A start Hook candidate's decision (JSON StartHookDecision), by run id
    startHookDecision: (runId: string) => `${prefix}:starthook:${runId}`,

    // Waits
    waitPrefix: (runId: string) => `${prefix}:waits:${runId}:`,
    wait: (runId: string, waitId: string) => `${prefix}:waits:${runId}:${waitId}`,
    waitsIdxRun: (runId: string) => `${prefix}:waits:idx:run:${runId}`,

    // Rate limit keys, shared by every run: a hash holding `tat`
    rateLimit: (key: string) => `${prefix}:rate:${key}`,
  };

  async function readHash<T>(key: string): Promise<T | null> {
    return deserializeFromRedis<T>(await redis.hgetall(key));
  }

  async function readRun(runId: string): Promise<WorkflowRun | null> {
    const run = await readHash<WorkflowRun>(keys.run(runId));
    if (run) run.attributes = run.attributes ?? {};
    return run;
  }

  const readStep = (runId: string, stepId: string) =>
    readHash<Step>(keys.step(runId, stepId));
  const readHook = async (hookId: string) => parseHook(await redis.hgetall(keys.hook(hookId)));
  const readWait = (runId: string, waitId: string) =>
    readHash<Wait>(keys.wait(runId, waitId));

  function decodeEvent(runId: string, eventId: string, body: string | null): Event | null {
    const decoded = fromCbor<Record<string, unknown>>(body);
    if (!decoded) return null;
    return { ...decoded, runId, eventId } as Event;
  }

  async function readEvents(runId: string, eventIds: string[]): Promise<Event[]> {
    if (eventIds.length === 0) return [];
    const bodies = await redis.hmget(keys.eventsHash(runId), ...eventIds);
    const events: Event[] = [];
    eventIds.forEach((eventId, i) => {
      const event = decodeEvent(runId, eventId, bodies[i]);
      if (event) events.push(event);
    });
    return events;
  }

  function eventAppend(
    runId: string,
    body: Record<string, unknown>,
    correlationId?: string
  ): EventAppend {
    return {
      seq: keys.eventsSeq(runId),
      hash: keys.eventsHash(runId),
      idx: keys.eventsIdx(runId),
      corr: correlationId ? keys.eventsCorrelation(runId, correlationId) : undefined,
      prefix: EVENT_ID_PREFIX,
      width: EVENT_ID_BODY_LENGTH,
      body: toCbor(body),
    };
  }

  async function readSnapshot(runId: string): Promise<EventLogSnapshot | undefined> {
    const [seq, ib] = await redis.mget(keys.eventsSeq(runId), keys.eventsInBand(runId));
    if (ib === null) return undefined;
    return {
      seq: seq === null ? 0 : Number(seq),
      seqInBand: Number(ib),
    };
  }

  function fencePlanFor(runId: string, fence: Fence): FencePlan | undefined {
    if (fence.kind !== 'in-band') return undefined;
    return {
      k: keys.eventsInBand(runId),
      seqK: keys.eventsSeq(runId),
      expected: fence.expectedSeqInBand,
    };
  }

  /**
   * Commits a plan, or throws {@link Retry} when a guard no longer holds.
   * A fence mismatch throws `InBandSupersededError` immediately without retrying.
   */
  async function commitOrRetry(
    runId: string,
    plan: { guards: Guard[]; ops: Op[]; event?: EventAppend; events?: EventAppend[]; fence?: FencePlan },
    eventBody?: Record<string, unknown>
  ): Promise<{ event?: Event; allocated: number }> {
    const result = await commit(redis, plan);
    if (!result.ok) {
      if ('superseded' in result) {
        throw supersededError(runId, plan.fence!.expected, result.superseded);
      }
      throw new Retry();
    }
    const allEvents = [...(plan.events ?? []), ...(plan.event ? [plan.event] : [])];
    const runSeqKey = keys.eventsSeq(runId);
    const allocated = allEvents.filter((e) => e.seq === runSeqKey).length;
    const event =
      result.eventId && eventBody
        ? ({ ...eventBody, runId, eventId: result.eventId } as Event)
        : undefined;
    return { event, allocated };
  }

  /** The hook holding `token`, or null. An expired retained hook's keys are gone. */
  async function readTokenHolder(token: string): Promise<TokenHolder | null> {
    const hookId = await redis.get(keys.hookToken(token));
    const hook = hookId ? await readHook(hookId) : null;
    if (!hook) return null;
    const run = await readRun(hook.runId);
    return {
      runId: hook.runId,
      hookId: hook.hookId,
      run: {
        live: run !== null && !isTerminalWorkflowRunStatus(run.status),
        status: run?.status,
        specVersion: run?.specVersion,
        workflowName: run?.workflowName,
        deploymentId: run?.deploymentId,
      },
    };
  }

  /**
   * Refuses a delivery to a hook that is gone or whose run has ended. A hook a
   * takeover disposed names its claimer in its own `hook_disposed`, and the
   * refusal names whoever holds the token now, the end of the chain.
   */
  async function refuseReceive(runId: string, hookId: string, token?: string): Promise<never> {
    const ids = await redis.zrange(keys.eventsCorrelation(runId, hookId), 0, -1);
    const by = forceClaimedBy(await readEvents(runId, ids));
    if (!by) throw new HookNotFoundError(hookId);
    const claimedToken = token ?? by.token ?? '';
    const holder = await readTokenHolder(claimedToken);
    throw new HookForceClaimedError(
      claimedToken,
      holder?.runId ?? by.runId,
      holder?.hookId ?? by.hookId
    );
  }

  /**
   * The report half of bump-and-report: the events occupying the positions
   * between the one the writer expected (`eventCount + 1`) and the one its
   * write landed on. Every lower position was committed by a script that ran
   * before this one, so the whole span is readable.
   */
  async function reportSkipped(
    runId: string,
    committedEventId: string,
    eventCount: number | undefined,
    resolveData: EventsResolveData
  ): Promise<{ events: Event[]; cursor: null; hasMore: false } | undefined> {
    if (eventCount === undefined) return undefined;
    const committedSlot = eventIdToSlot(committedEventId);
    if (committedSlot === null || committedSlot <= eventCount + 1) return undefined;
    const ids = await redis.zrangebyscore(
      keys.eventsIdx(runId),
      `(${Math.max(eventCount, FIRST_EVENT_SLOT - 1)}`,
      `(${committedSlot}`
    );
    const events = await readEvents(runId, ids);
    return {
      events: events.map((event) => filterEvent(event, resolveData)),
      cursor: null,
      hasMore: false,
    };
  }

  function runStatusOps(run: WorkflowRun, nextStatus: string): Op[] {
    if (run.status === nextStatus) return [];
    return [
      { o: 'zrem', k: keys.runsIdxStatus(run.status), m: run.runId },
      { o: 'zadd', k: keys.runsIdxStatus(nextStatus), s: ulidToScore(run.runId), m: run.runId },
    ];
  }

  function newRunOps(run: WorkflowRun): Op[] {
    const score = ulidToScore(run.runId);
    return [
      { o: 'hset', k: keys.run(run.runId), fields: fieldsOf(run) },
      { o: 'zadd', k: keys.runsIdxAll(), s: score, m: run.runId },
      { o: 'zadd', k: keys.runsIdxWorkflow(run.workflowName), s: score, m: run.runId },
      { o: 'zadd', k: keys.runsIdxStatus(run.status), s: score, m: run.runId },
    ];
  }

  /** A fenced run's in-band count starts at the creation's, set with its run_created. */
  function inBandCountAtCreation(run: WorkflowRun): Op[] {
    if (!isFencedRunModel(runModel(run.specVersion))) return [];
    return [{ o: 'set', k: keys.eventsInBand(run.runId), v: String(IN_BAND_SEQ_AT_RUN_CREATION) }];
  }

  function newStepOps(step: Step): Op[] {
    return [
      { o: 'hset', k: keys.step(step.runId, step.stepId), fields: fieldsOf(step) },
      {
        o: 'zadd',
        k: keys.stepsIdxRun(step.runId),
        s: step.createdAt.getTime(),
        m: step.stepId,
      },
    ];
  }

  /**
   * A finished zero-retention run with no `expiredAt` lost its purge: the
   * process stopped between the terminal commit and the purge. Reading it
   * finishes the purge, so its data never outlives the first read.
   */
  async function purgedOnRead(run: WorkflowRun): Promise<WorkflowRun | undefined> {
    if (run.expiredAt || !purgesOnFinish(run)) return undefined;
    return purgeRunIfRequested(run.runId);
  }

  /**
   * Deletes a finished run's user data when it asked for zero retention (see
   * retention.ts). Idempotent, so it also runs after a step write lands on an
   * ended run, which purges what that write stored. The scrub and the run's
   * `expiredAt` commit in one script, guarded on the `expiredAt` it read, so
   * two concurrent purges cannot interleave their stubs.
   */
  async function purgeRunIfRequested(runId: string): Promise<WorkflowRun | undefined> {
    for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt++) {
      const current = await readRun(runId);
      if (!current || !purgesOnFinish(current)) return undefined;
      // Streams go before the run is stamped, so a crash between the two leaves
      // a run `purgedOnRead` repairs, and again after, for chunks a step wrote
      // in between (writes are refused only once the stamp lands).
      if (attempt === 0) await options.purgeRunStreams?.(runId);
      const { run, stub } = purgedRun(current, new Date());
      const [stepIds, eventIds, hookIds] = await Promise.all([
        redis.zrange(keys.stepsIdxRun(runId), 0, -1),
        redis.zrange(keys.eventsIdx(runId), 0, -1),
        redis.smembers(keys.hooksIdxRun(runId)),
      ]);
      const [steps, events, hooks] = await Promise.all([
        Promise.all(stepIds.map((stepId) => readStep(runId, stepId))),
        readEvents(runId, eventIds),
        Promise.all(hookIds.map(readHook)),
      ]);

      const guards: Guard[] = [
        { t: 'field_eq', k: keys.run(runId), f: 'expiredAt', v: current.expiredAt?.toISOString() ?? null },
      ];
      const ops: Op[] = [
        {
          o: 'hset',
          k: keys.run(runId),
          fields: fieldsOf({
            input: run.input,
            output: run.output,
            error: run.error,
            startHook: run.startHook,
            expiredAt: run.expiredAt,
          }),
        },
        { o: 'hdel', k: keys.run(runId), fields: ['dynamicWorkflowCode'] },
      ];
      for (const step of steps) {
        if (!step) continue;
        const { input, output, error } = purgedStep(step, stub);
        ops.push({ o: 'hset', k: keys.step(runId, step.stepId), fields: fieldsOf({ input, output, error }) });
      }
      for (const event of events) {
        const { runId: _runId, eventId, ...stored } = event as Event & { eventData?: Record<string, unknown> };
        stored.eventData = purgedEventData(event.eventType, stored.eventData, stub);
        ops.push({ o: 'hset', k: keys.eventsHash(runId), fields: [eventId, toCbor(stored)] });
      }
      for (const hook of hooks) {
        if (!hook) continue;
        // A hook disposed meanwhile must not be recreated as a partial hash.
        guards.push({ t: 'exists', k: keys.hook(hook.hookId) });
        ops.push({ o: 'hset', k: keys.hook(hook.hookId), fields: fieldsOf({ metadata: purgedHook(hook, stub).metadata }) });
      }

      if ((await commit(redis, { guards, ops })).ok) {
        await options.purgeRunStreams?.(runId);
        return run;
      }
    }
    throw new WorkflowWorldError(
      `Could not purge run "${runId}" after ${MAX_COMMIT_ATTEMPTS} attempts`,
      { status: 503 }
    );
  }

  /**
   * Pre-event-sourcing runs (spec version 1) accept only the events an old
   * runtime may still send them: cancellation and wake-ups.
   */
  async function handleLegacyEvent(
    run: WorkflowRun,
    data: AnyEventRequest,
    resolveData: EventsResolveData
  ): Promise<EventResult> {
    const now = new Date();
    if (data.eventType === 'run_cancelled') {
      await commit(redis, {
        guards: [],
        ops: [
          {
            o: 'hset',
            k: keys.run(run.runId),
            fields: fieldsOf({ status: 'cancelled', completedAt: now, updatedAt: now }),
          },
          ...runStatusOps(run, 'cancelled'),
          {
            o: 'drop_hooks',
            idx: keys.hooksIdxRun(run.runId),
            hookPrefix: keys.hookPrefix(),
            tokenPrefix: keys.hookTokenPrefix(),
          },
        ],
      });
      const updated = await readRun(run.runId);
      return { run: updated ? filterRun(updated, entityResolveData(resolveData)) : undefined };
    }
    if (data.eventType === 'wait_completed' || data.eventType === 'hook_received') {
      const body = {
        eventType: data.eventType,
        correlationId: data.correlationId,
        eventData: 'eventData' in data ? data.eventData : undefined,
        specVersion: data.specVersion ?? SPEC_VERSION_CURRENT,
        createdAt: now,
      };
      const { event, allocated } = await commitOrRetry(
        run.runId,
        { guards: [], ops: [], event: eventAppend(run.runId, body, data.correlationId) },
        body
      );
      return { event: filterEvent(event!, resolveData), allocated };
    }
    throw new EntityConflictError(`Event '${data.eventType}' is not supported for legacy runs`);
  }

  /**
   * Admits a `start({ experimental_hook })` candidate on either creating
   * write. Each attempt reads the decision, the run and the token holder,
   * decides, and commits the verdict in one script whose guards re-check all
   * three; a lost race decides again. Returns the candidate's run and its
   * `run_created`.
   */
  async function admitStartHook(
    path: 'run_created' | 'run_started',
    startHook: StartHook,
    run: WorkflowRun,
    body: Record<string, unknown>
  ): Promise<{ run: WorkflowRun; event: Event; allocated: 0 | 1 }> {
    const { runId } = run;
    const runKey = keys.run(runId);
    const decisionKey = keys.startHookDecision(runId);
    const tokenKey = keys.hookToken(startHook.token);
    const expireDecision: Op = {
      o: 'pexpireat',
      k: decisionKey,
      at: startHookDecisionExpiresAt(runId),
    };
    for (let attempt = 0; attempt < HOOK_CLAIM_MAX_ATTEMPTS; attempt++) {
      const [recorded, runExists, holder] = await Promise.all([
        redis.get(decisionKey),
        redis.exists(runKey),
        readTokenHolder(startHook.token),
      ]);
      const verdict = decideStartHookAdmission({
        path,
        runId,
        startHook,
        now: Date.now(),
        retentionLimitMs,
        state: {
          recorded: recorded ? (JSON.parse(recorded) as StartHookDecision) : null,
          runExists: runExists === 1,
          holder,
        },
      });

      if (verdict.kind === 'existing') {
        const [stored, [event]] = await Promise.all([
          readRun(runId),
          readEvents(runId, [slotToEventId(FIRST_EVENT_SLOT)]),
        ]);
        if (!stored || !event) throw new WorkflowRunNotFoundError(runId);
        return { run: stored, event, allocated: 0 };
      }

      if (verdict.kind === 'reject') {
        const result = await commit(redis, {
          guards: [
            { t: 'absent', k: decisionKey },
            { t: 'absent', k: runKey },
            { t: 'key_eq', k: tokenKey, v: holder!.hookId },
          ],
          ops: [{ o: 'set', k: decisionKey, v: JSON.stringify(verdict.decision) }, expireDecision],
        });
        if (result.ok) throw verdict.error;
        await lostRoundBackoff(attempt);
        continue;
      }

      const admitted = { ...run, startHook: verdict.echo } as WorkflowRun;
      const admittedBody = {
        ...body,
        eventData: { ...(body.eventData as object), startHook: verdict.echo },
      };
      const hook: Hook = {
        ...verdict.hook,
        ownerId: 'redis-owner',
        projectId: 'redis-project',
        environment: 'development',
        createdAt: run.createdAt,
        specVersion: run.specVersion,
      };
      const result = await commit(redis, {
        guards: [
          { t: 'absent', k: runKey },
          { t: 'absent', k: keys.eventsSeq(runId) },
          { t: 'absent', k: decisionKey },
          { t: 'absent', k: tokenKey },
        ],
        ops: [
          ...newRunOps(admitted),
          ...inBandCountAtCreation(admitted),
          { o: 'set', k: tokenKey, v: hook.hookId },
          {
            o: 'hset',
            k: keys.hook(hook.hookId),
            fields: fieldsOf({ ...hook, retainUntilMs: hook.tokenRetentionUntil?.getTime() }),
          },
          { o: 'sadd', k: keys.hooksIdxRun(runId), m: hook.hookId },
          { o: 'set', k: decisionKey, v: JSON.stringify(verdict.decision) },
          expireDecision,
        ],
        event: eventAppend(runId, admittedBody, body.correlationId as string | undefined),
      });
      if (result.ok) {
        return {
          run: admitted,
          event: { ...admittedBody, runId, eventId: result.eventId! } as Event,
          allocated: 1,
        };
      }
      await lostRoundBackoff(attempt);
    }
    throw new WorkflowWorldError(
      `Could not admit the start Hook of run "${runId}" after ${HOOK_CLAIM_MAX_ATTEMPTS} attempts`,
      { status: 503 }
    );
  }

  async function createRunEvent(
    runId: string | null,
    data: Extract<AnyEventRequest, { eventType: 'run_created' }>,
    resolveData: EventsResolveData,
    path: 'run_created' | 'run_started' = 'run_created'
  ): Promise<EventResult> {
    const effectiveRunId = runId || `wrun_${generateUlid()}`;
    const { startHook } = data.eventData;
    // A start Hook candidate's age is judged by its admission, which refuses
    // it with a code that stops the queued copy retrying.
    if (runId && !startHook) {
      const validationError = validateUlidTimestamp(effectiveRunId, 'wrun_');
      if (validationError) {
        throw new WorkflowWorldError(validationError, { status: 400 });
      }
    }
    const eventData = data.eventData;
    validateAttributeChanges(
      Object.entries(eventData.attributes ?? {}).map(([key, value]) => ({ key, value })),
      { allowReservedAttributes: eventData.allowReservedAttributes === true }
    );
    const now = new Date();
    const specVersion = data.specVersion ?? SPEC_VERSION_CURRENT;
    const run: WorkflowRun = {
      runId: effectiveRunId,
      deploymentId: eventData.deploymentId,
      workflowName: eventData.workflowName,
      status: 'pending',
      specVersion,
      input: eventData.input,
      executionContext: eventData.executionContext,
      attributes: eventData.attributes ?? {},
      createdAt: now,
      updatedAt: now,
    } as WorkflowRun;
    const {
      dynamicWorkflowCode: _dynamicWorkflowCode,
      dynamicWorkflowCodeRef: _dynamicWorkflowCodeRef,
      ...storedEventData
    } = eventData;
    const body = {
      eventType: 'run_created',
      correlationId: data.correlationId,
      eventData: storedEventData,
      specVersion,
      createdAt: now,
    };
    if (startHook) {
      const admitted = await admitStartHook(path, startHook, run, body);
      return {
        event: filterEvent(admitted.event, resolveData),
        run: filterRun(admitted.run, entityResolveData(resolveData)),
        allocated: admitted.allocated,
      };
    }
    const ops: Op[] = [...newRunOps(run), ...inBandCountAtCreation(run)];
    const result = await commit(redis, {
      guards: [
        { t: 'absent', k: keys.run(effectiveRunId) },
        { t: 'absent', k: keys.eventsSeq(effectiveRunId) },
      ],
      ops,
      event: eventAppend(effectiveRunId, body, data.correlationId),
    });
    if (!result.ok) {
      throw new EntityConflictError(`Workflow run "${effectiveRunId}" already exists`);
    }
    const event = { ...body, runId: effectiveRunId, eventId: result.eventId! } as Event;
    return {
      event: filterEvent(event, resolveData),
      run: filterRun(run, entityResolveData(resolveData)),
      allocated: result.eventIds.length,
    };
  }

  async function appendStepOrWait9(
    currentRun: WorkflowRun,
    data: AnyEventRequest,
    fence: Fence,
    at: Date,
    specVersion: number,
    resolveData: EventsResolveData,
    eventCount: number | undefined
  ): Promise<EventResult> {
    const refusal = spec9AppendRefusal(currentRun, data, fence);
    if (refusal) throw refusal;

    const runId = currentRun.runId;
    const correlationId = data.correlationId!;
    const fencePlan = fencePlanFor(runId, fence);
    const needsLiveRun =
      isStepOrWaitEvent(data.eventType) && SPEC9_NEEDS_LIVE_RUN.has(data.eventType);
    const guards: Guard[] = needsLiveRun
      ? [{ t: 'status_not_in', k: keys.run(runId), v: TERMINAL_RUN }]
      : [];
    const ops: Op[] = [];
    const atIso = at.toISOString();

    switch (data.eventType) {
      case 'step_created': {
        const stepKey = keys.step(runId, correlationId);
        const step: Step = {
          runId,
          stepId: correlationId,
          stepName: data.eventData.stepName,
          status: 'pending',
          input: data.eventData.input,
          attempt: 0,
          createdAt: at,
          updatedAt: at,
          specVersion,
        };
        ops.push({ o: 'if', guard: { t: 'absent', k: stepKey }, ops: newStepOps(step) });
        break;
      }

      case 'step_started': {
        const stepKey = keys.step(runId, correlationId);
        const ed = (data.eventData ?? {}) as Record<string, unknown>;
        const explicitAttempt = stepStartAttempt(data);
        const stepName = typeof ed.stepName === 'string' ? ed.stepName : '';
        const inlineStep: Step = {
          runId,
          stepId: correlationId,
          stepName,
          status: 'running',
          input: ed.input,
          attempt: explicitAttempt ?? 1,
          startedAt: at,
          createdAt: at,
          updatedAt: at,
          specVersion,
        };
        const updateOps: Op[] = [
          {
            o: 'hset',
            k: stepKey,
            fields: fieldsOf({
              status: 'running',
              updatedAt: at,
              ...(explicitAttempt !== undefined ? { attempt: explicitAttempt } : {}),
            }),
          },
          ...(explicitAttempt === undefined
            ? [{ o: 'hincrby' as const, k: stepKey, f: 'attempt', by: 1 }]
            : []),
          { o: 'hsetnx', k: stepKey, f: 'startedAt', v: atIso },
          { o: 'hdel', k: stepKey, fields: ['retryAfter'] },
        ];
        if (stepName) {
          updateOps.push(
            { o: 'hsetnx', k: stepKey, f: 'stepName', v: stepName },
            {
              o: 'if',
              guard: { t: 'field_eq', k: stepKey, f: 'stepName', v: '\x00empty' },
              ops: [{ o: 'hset', k: stepKey, fields: ['stepName', stepName] }],
            }
          );
        }
        if (ed.input !== undefined) {
          const encodedInput = serializeForRedis({ input: ed.input }).input;
          updateOps.push({ o: 'hsetnx', k: stepKey, f: 'input', v: encodedInput });
        }
        ops.push(
          { o: 'if', guard: { t: 'status_not_in', k: stepKey, v: TERMINAL_STEP }, ops: updateOps },
          { o: 'if', guard: { t: 'absent', k: stepKey }, ops: newStepOps(inlineStep) }
        );
        break;
      }

      case 'step_retrying': {
        const stepKey = keys.step(runId, correlationId);
        const updateOps: Op[] = [
          {
            o: 'hset',
            k: stepKey,
            fields: fieldsOf({
              status: 'pending',
              error: data.eventData.error,
              retryAfter: data.eventData.retryAfter,
              updatedAt: at,
            }),
          },
        ];
        if (!data.eventData.retryAfter) {
          updateOps.push({ o: 'hdel', k: stepKey, fields: ['retryAfter'] });
        }
        ops.push({
          o: 'if',
          guard: { t: 'status_not_in', k: stepKey, v: TERMINAL_STEP },
          ops: updateOps,
        });
        break;
      }

      case 'step_completed': {
        const stepKey = keys.step(runId, correlationId);
        ops.push({
          o: 'if',
          guard: { t: 'status_not_in', k: stepKey, v: TERMINAL_STEP },
          ops: [
            {
              o: 'hset',
              k: stepKey,
              fields: fieldsOf({
                status: 'completed',
                output: data.eventData.result,
                completedAt: at,
                updatedAt: at,
              }),
            },
          ],
        });
        break;
      }

      case 'step_failed': {
        const stepKey = keys.step(runId, correlationId);
        ops.push({
          o: 'if',
          guard: { t: 'status_not_in', k: stepKey, v: TERMINAL_STEP },
          ops: [
            {
              o: 'hset',
              k: stepKey,
              fields: fieldsOf({
                status: 'failed',
                error: data.eventData.error,
                completedAt: at,
                updatedAt: at,
              }),
            },
          ],
        });
        break;
      }

      case 'wait_created': {
        const waitKey = keys.wait(runId, correlationId);
        const wait: Wait = {
          waitId: correlationId,
          runId,
          status: 'waiting',
          resumeAt: data.eventData.resumeAt,
          createdAt: at,
          updatedAt: at,
          specVersion,
        };
        ops.push({
          o: 'if',
          guard: { t: 'absent', k: waitKey },
          ops: [
            { o: 'hset', k: waitKey, fields: fieldsOf(wait) },
            { o: 'sadd', k: keys.waitsIdxRun(runId), m: correlationId },
          ],
        });
        break;
      }

      case 'wait_completed': {
        const waitKey = keys.wait(runId, correlationId);
        ops.push({
          o: 'if',
          guard: { t: 'exists', k: waitKey },
          ops: [
            {
              o: 'hset',
              k: waitKey,
              fields: fieldsOf({ status: 'completed', completedAt: at, updatedAt: at }),
            },
          ],
        });
        break;
      }
    }

    const body: Record<string, unknown> = {
      eventType: data.eventType,
      correlationId,
      eventData: 'eventData' in data ? data.eventData : undefined,
      specVersion,
      createdAt: at,
    };

    const result = await commit(redis, {
      guards,
      ops,
      event: eventAppend(runId, body, correlationId),
      fence: fencePlan,
    });
    if (!result.ok) {
      if ('superseded' in result) {
        throw supersededError(runId, fencePlan!.expected, result.superseded);
      }
      const latest = await readRun(runId);
      if (!latest) throw new WorkflowRunNotFoundError(runId);
      throw new RunExpiredError(
        `Cannot append ${data.eventType} to run "${runId}" in terminal state "${latest.status}"`,
        runId,
        latest.status as 'completed' | 'failed' | 'cancelled'
      );
    }

    // An outcome may settle after its run ended. The purge re-reads the run
    // after this commit, so a run that ended after `currentRun` was read is
    // caught too.
    if (
      !needsLiveRun &&
      (isTerminalWorkflowRunStatus(currentRun.status) ||
        purgesUserDataOnFinish(currentRun.attributes))
    ) {
      await purgeRunIfRequested(runId);
    }

    const event = { ...body, runId, eventId: result.eventId! } as Event;
    const skipped = await reportSkipped(runId, event.eventId, eventCount, resolveData);
    return {
      event: filterEvent(event, resolveData),
      allocated: result.eventIds.length,
      ...(skipped ?? {}),
    } as EventResult;
  }

  /**
   * A spec 10 rate write. The slot is decided from the key's `tat`, and the
   * script that commits the event stores the new `tat` only if the key still
   * holds the one read; when another reservation moved it first, this one
   * reads it again and decides again.
   */
  async function appendRate(
    currentRun: WorkflowRun,
    data: AnyEventRequest,
    fence: Fence,
    at: Date,
    specVersion: number,
    resolveData: EventsResolveData,
    eventCount: number | undefined
  ): Promise<EventResult> {
    const runId = currentRun.runId;
    const correlationId = data.correlationId;
    const callEventIds = correlationId
      ? await redis.zrange(keys.eventsCorrelation(runId, correlationId), 0, -1)
      : [];
    const plan = planRateWrite(
      currentRun,
      data,
      fence,
      await readEvents(runId, callEventIds),
      Date.now()
    );
    const rateKey = plan.kind === 'reserve' ? keys.rateLimit(plan.call.key) : undefined;
    const fencePlan = fencePlanFor(runId, fence)!;

    for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt++) {
      const tat = rateKey ? await redis.hget(rateKey, 'tat') : null;
      const { event: rate, reserved } = decideRateWrite(
        plan,
        tat === null ? undefined : Number(tat),
        Date.now(),
        at
      );
      const guards: Guard[] = [{ t: 'status_not_in', k: keys.run(runId), v: TERMINAL_RUN }];
      const ops: Op[] = [];
      if (rateKey && reserved) {
        guards.push({ t: 'field_eq', k: rateKey, f: 'tat', v: tat });
        ops.push({ o: 'hset', k: rateKey, fields: ['tat', String(reserved.tatUs)] });
      }
      const body: Record<string, unknown> = { ...rate, correlationId, specVersion, createdAt: at };
      const result = await commit(redis, {
        guards,
        ops,
        event: eventAppend(runId, body, correlationId),
        fence: fencePlan,
      });
      if (result.ok) {
        const event = { ...body, runId, eventId: result.eventId! } as Event;
        const skipped = await reportSkipped(runId, event.eventId, eventCount, resolveData);
        return {
          event: filterEvent(event, resolveData),
          allocated: result.eventIds.length,
          ...(skipped ?? {}),
        } as EventResult;
      }
      if ('superseded' in result) {
        throw supersededError(runId, fencePlan.expected, result.superseded);
      }
      // The run ended: decide again from the run, which refuses the write.
      if (result.failedGuard === 1) throw new Retry();
    }
    throw new WorkflowWorldError(
      `Could not reserve a rate limit slot for run "${runId}" after ${MAX_COMMIT_ATTEMPTS} attempts`,
      { status: 503 }
    );
  }

  /**
   * One decision for one event: read, validate, commit under guards that hold
   * the decision's premises. Throws {@link Retry} when they stop holding.
   */
  async function attemptCreate(
    runId: string,
    data: AnyEventRequest,
    params: CreateEventParams | undefined,
    fence: Fence
  ): Promise<EventResult> {
    const resolveData: EventsResolveData = params?.resolveData ?? 'all';
    const entityRD = entityResolveData(resolveData);
    const specVersion = data.specVersion ?? SPEC_VERSION_CURRENT;
    const now = new Date();
    const nowIso = now.toISOString();

    let currentRun = await readRun(runId);

    // Resilient start: a run_started for a run whose run_created never landed
    // carries what it takes to create the run here. Create and start in one
    // fenced commit so a 412 cannot leave run_created behind.
    if (data.eventType === 'run_started' && !currentRun && data.eventData) {
      const startData = data.eventData;
      if (startData.deploymentId && startData.workflowName && startData.input !== undefined) {
        const refusal = resilientStartRefusal(runId, specVersion, fence);
        if (refusal) throw refusal;
        // A start Hook candidate's age is judged by its admission, which
        // refuses it with a code that stops the queued copy retrying.
        const validationError = !startData.startHook && validateUlidTimestamp(runId, 'wrun_');
        if (validationError) {
          throw new WorkflowWorldError(validationError, { status: 400 });
        }
        validateAttributeChanges(
          Object.entries(startData.attributes ?? {}).map(([key, value]) => ({ key, value })),
          { allowReservedAttributes: startData.allowReservedAttributes === true }
        );
        if (requiresNewerWorld(specVersion)) {
          throw new RunNotSupportedError(specVersion, SPEC_VERSION_CURRENT);
        }
        const model = runModel(specVersion);
        const fence9 = fenceFor(model, fence);
        const at = eventTime(fence9, params, now);
        const fenced = isFencedRunModel(model);
        const createdEventData = {
          deploymentId: startData.deploymentId,
          workflowName: startData.workflowName,
          input: startData.input,
          executionContext: startData.executionContext,
          attributes: startData.attributes,
          allowReservedAttributes: startData.allowReservedAttributes,
          encryptionPublicKey: startData.encryptionPublicKey,
        };
        if (startData.startHook) {
          // A start Hook candidate's admission commits its run and run_created
          // on their own, since its decision is final; the start is the ordinary
          // one below.
          await createRunEvent(
            runId,
            {
              eventType: 'run_created',
              specVersion,
              eventData: { ...createdEventData, startHook: startData.startHook },
            },
            resolveData,
            'run_started'
          );
          currentRun = await readRun(runId);
        } else {
          const run = {
            runId,
            deploymentId: startData.deploymentId,
            workflowName: startData.workflowName,
            status: 'running',
            specVersion,
            input: startData.input,
            executionContext: startData.executionContext,
            attributes: startData.attributes ?? {},
            createdAt: now,
            updatedAt: at,
            startedAt: at,
          } as WorkflowRun;
          const createdBody = {
            eventType: 'run_created',
            eventData: createdEventData,
            specVersion,
            createdAt: at,
          };
          const startedBody = {
            eventType: 'run_started',
            specVersion,
            createdAt: at,
          };
          const fencePlan = fencePlanFor(runId, fence9);
          const ops: Op[] = [...newRunOps(run)];
          // Out of band, the script does not touch the count. Seed it the way
          // run_created does. In band, the script sets a missing count to the
          // creation value and then advances it for run_started only.
          if (fenced && !fencePlan) {
            ops.push({
              o: 'set',
              k: keys.eventsInBand(runId),
              v: String(IN_BAND_SEQ_AT_RUN_CREATION),
            });
          }
          const result = await commit(redis, {
            guards: [
              { t: 'absent', k: keys.run(runId) },
              { t: 'absent', k: keys.eventsSeq(runId) },
            ],
            ops,
            events: [
              { ...eventAppend(runId, createdBody), band: false },
              eventAppend(runId, startedBody),
            ],
            fence: fencePlan,
          });
          if (!result.ok) {
            if ('superseded' in result) {
              throw supersededError(runId, fencePlan!.expected, result.superseded);
            }
            // The run appeared between the read and this script. Decide again.
            throw new Retry();
          }
          const event = { ...startedBody, runId, eventId: result.eventId! } as Event;
          const skipped = await reportSkipped(runId, event.eventId, params?.eventCount, resolveData);
          // Creation is synthesized for the missing run; allocated counts only
          // the run_started this request appended (matches starter).
          return {
            event: filterEvent(event, resolveData),
            run: filterRun(run, entityRD),
            allocated: 1,
            ...(skipped ?? {}),
          } as EventResult;
        }
      }
    }

    if (!currentRun) {
      throw new WorkflowRunNotFoundError(runId);
    }
    if (requiresNewerWorld(currentRun.specVersion)) {
      throw new RunNotSupportedError(currentRun.specVersion!, SPEC_VERSION_CURRENT);
    }

    const model = runModel(currentRun.specVersion);
    if (model === 'legacy') {
      return handleLegacyEvent(currentRun, data, resolveData);
    }
    if (model === 'pre-slot') {
      // Written before positional event IDs: its log cannot be extended.
      if (data.eventType === 'run_cancelled') {
        if (currentRun.status === 'cancelled') {
          return { run: filterRun(currentRun, entityResolveData(resolveData)), allocated: 0 };
        }
        if (isTerminalWorkflowRunStatus(currentRun.status)) {
          throw new EntityConflictError(
            `Cannot transition run from terminal state "${currentRun.status}"`
          );
        }
        return handleLegacyEvent(currentRun, data, resolveData);
      }
      throw new EntityConflictError(
        `Run "${runId}" predates positional event IDs; finish or cancel it on the World version that created it`
      );
    }

    const fence9 = fenceFor(model, fence);
    const at = eventTime(fence9, params, now);
    const atIso = at.toISOString();
    const fencePlan = fencePlanFor(runId, fence9);

    if (isRateEventType(data.eventType)) {
      return appendRate(currentRun, data, fence9, at, specVersion, resolveData, params?.eventCount);
    }

    if (model === 'single-orchestrator' && isStepOrWaitEvent(data.eventType)) {
      return appendStepOrWait9(
        currentRun,
        data,
        fence9,
        at,
        specVersion,
        resolveData,
        params?.eventCount
      );
    }

    const runKey = keys.run(runId);
    const runIsTerminal = isTerminalWorkflowRunStatus(currentRun.status);
    const lazyStepStart =
      data.eventType === 'step_started' && isChildEntityCreationEvent(data);
    const runAlive: Guard = { t: 'status_not_in', k: runKey, v: TERMINAL_RUN };

    const body: Record<string, unknown> = {
      eventType: data.eventType,
      correlationId: data.correlationId,
      eventData: 'eventData' in data ? data.eventData : undefined,
      specVersion,
      createdAt: at,
    };

    const finish = async (
      event: Event,
      allocated: number,
      entities: Omit<EventResult, 'event'> = {}
    ): Promise<EventResult> => {
      const skipped = await reportSkipped(runId, event.eventId, params?.eventCount, resolveData);
      return {
        ...entities,
        event: filterEvent(event, resolveData),
        allocated,
        ...(skipped ?? {}),
      } as EventResult;
    };

    // =========================================================================
    // Terminal run guards
    // =========================================================================
    if (runIsTerminal) {
      if (data.eventType === 'run_cancelled' && currentRun.status === 'cancelled') {
        const { event, allocated } = await commitOrRetry(
          runId,
          {
            guards: [{ t: 'status_in', k: runKey, v: ['cancelled'] }],
            ops: [],
            event: eventAppend(runId, body),
            fence: fencePlan,
          },
          body
        );
        const purged = await purgeRunIfRequested(runId);
        return finish(event!, allocated, { run: filterRun(purged ?? currentRun, entityRD) });
      }
      if (data.eventType === 'run_started') {
        throw new RunExpiredError(
          `Workflow run "${runId}" is already in terminal state "${currentRun.status}"`,
          runId,
          currentRun.status
        );
      }
      if (isTerminalRunEventType(data.eventType)) {
        // A redelivery after a crash between the terminal commit and its purge.
        await purgeRunIfRequested(runId);
        throw new EntityConflictError(
          `Cannot transition run from terminal state "${currentRun.status}"`
        );
      }
      if (
        data.eventType === 'step_created' ||
        data.eventType === 'hook_created' ||
        data.eventType === 'wait_created' ||
        lazyStepStart
      ) {
        throw new EntityConflictError(
          `Cannot create new entities on terminal run in state "${currentRun.status}"`
        );
      }
      if (data.eventType === 'attr_set') {
        throw new EntityConflictError(
          `Cannot set attributes on run in terminal state "${currentRun.status}"`
        );
      }
    }

    switch (data.eventType) {
      // =======================================================================
      // Run lifecycle
      // =======================================================================
      case 'run_started': {
        if (currentRun.status === 'running') {
          if (fencePlan) {
            await commitOrRetry(runId, {
              guards: [{ t: 'status_in', k: runKey, v: ['running'] }],
              ops: [],
              fence: fencePlan,
            });
          }
          return { run: filterRun(currentRun, entityRD), allocated: 0 } as EventResult;
        }
        const run = {
          ...currentRun,
          status: 'running',
          startedAt: currentRun.startedAt ?? at,
          updatedAt: at,
        } as WorkflowRun;
        const startedBody = { ...body, eventData: undefined };
        const { event, allocated } = await commitOrRetry(
          runId,
          {
            guards: [{ t: 'status_in', k: runKey, v: ['pending'] }],
            ops: [
              {
                o: 'hset',
                k: runKey,
                fields: fieldsOf({ status: run.status, startedAt: run.startedAt, updatedAt: at }),
              },
              ...runStatusOps(currentRun, 'running'),
            ],
            event: eventAppend(runId, startedBody),
            fence: fencePlan,
          },
          startedBody
        );
        return finish(event!, allocated, { run: filterRun(run, entityRD) });
      }

      case 'run_completed':
      case 'run_failed':
      case 'run_cancelled': {
        const status =
          data.eventType === 'run_completed'
            ? 'completed'
            : data.eventType === 'run_failed'
              ? 'failed'
              : 'cancelled';
        const changes: Record<string, unknown> = { status, completedAt: at, updatedAt: at };
        if (data.eventType === 'run_completed') changes.output = data.eventData.output;
        if (data.eventType === 'run_failed') {
          changes.error = data.eventData.error;
          changes.errorCode = data.eventData.errorCode;
        }
        const { event, allocated } = await commitOrRetry(
          runId,
          {
            guards: [{ t: 'status_in', k: runKey, v: [currentRun.status] }],
            ops: [
              { o: 'hset', k: runKey, fields: fieldsOf(changes) },
              ...runStatusOps(currentRun, status),
              // A run that ended releases its hook tokens and its waits.
              {
                o: 'drop_hooks',
                idx: keys.hooksIdxRun(runId),
                hookPrefix: keys.hookPrefix(),
                tokenPrefix: keys.hookTokenPrefix(),
              },
              { o: 'drop_set', idx: keys.waitsIdxRun(runId), prefix: keys.waitPrefix(runId) },
            ],
            event: eventAppend(runId, body),
            fence: fencePlan,
          },
          body
        );
        const run = { ...currentRun, ...changes } as WorkflowRun;
        const purged = await purgeRunIfRequested(runId);
        return finish(event!, allocated, { run: filterRun(purged ?? run, entityRD) });
      }

      case 'attr_set': {
        const { changes, allowReservedAttributes } = data.eventData;
        if (data.correlationId && data.eventData.writer.type === 'workflow') {
          const ids = await redis.zrange(keys.eventsCorrelation(runId, data.correlationId), 0, -1);
          const existing = await readEvents(runId, ids);
          if (existing.some((event) => event.eventType === 'attr_set')) {
            throw new EntityConflictError(
              `attr_set for correlationId "${data.correlationId}" already exists in run "${runId}"`
            );
          }
        }
        // The changes apply to the stored value the guard below compares
        // against, not to `currentRun`, which was read earlier: another
        // writer may have committed in between, and its keys would be lost.
        const previous = await redis.hget(runKey, 'attributes');
        const stored =
          (previous === null
            ? undefined
            : deserializeFromRedis<{ attributes?: Record<string, string> }>({
                attributes: previous,
              })?.attributes) ?? {};
        validateAttributeChanges(changes, {
          existingKeys: Object.keys(stored),
          allowReservedAttributes: allowReservedAttributes === true,
        });
        const attributes = applyAttributeChanges(stored, changes);
        if (Object.keys(attributes).length > ATTRIBUTE_MAX_PER_RUN) {
          throw new AttributeValidationError(
            `Run attribute count would exceed limit ${ATTRIBUTE_MAX_PER_RUN}`
          );
        }
        const { event, allocated } = await commitOrRetry(
          runId,
          {
            // Compare-and-set on the stored attributes, so two writers cannot
            // both apply their changes to the same starting set.
            guards: [runAlive, { t: 'field_eq', k: runKey, f: 'attributes', v: previous }],
            ops: [{ o: 'hset', k: runKey, fields: fieldsOf({ attributes, updatedAt: at }) }],
            event: eventAppend(runId, body, data.correlationId),
            fence: fencePlan,
          },
          body
        );
        const run = { ...currentRun, attributes, updatedAt: at } as WorkflowRun;
        return finish(event!, allocated, { run: filterRun(run, entityRD) });
      }

      // =======================================================================
      // Step lifecycle
      // =======================================================================
      case 'step_created': {
        const stepId = data.correlationId;
        const step: Step = {
          runId,
          stepId,
          stepName: data.eventData.stepName,
          status: 'pending',
          input: data.eventData.input,
          attempt: 0,
          createdAt: at,
          updatedAt: at,
          specVersion,
        };
        if (await redis.exists(keys.step(runId, stepId))) {
          throw new EntityConflictError(`Step "${stepId}" already exists`);
        }
        const { event, allocated } = await commitOrRetry(
          runId,
          {
            guards: [runAlive, { t: 'absent', k: keys.step(runId, stepId) }],
            ops: newStepOps(step),
            event: eventAppend(runId, body, stepId),
            fence: fencePlan,
          },
          body
        );
        return finish(event!, allocated, { step: filterStep(step, entityRD) });
      }

      case 'step_started': {
        const stepId = data.correlationId;
        const stepKey = keys.step(runId, stepId);
        const existing = await readStep(runId, stepId);
        if (lazyStepStart && existing) {
          throw new EntityConflictError(`Step "${stepId}" already created`);
        }
        if (!lazyStepStart && !existing) {
          throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
        }
        if (existing) {
          if (isTerminalStepStatus(existing.status)) {
            throw new EntityConflictError(
              `Cannot modify step in terminal state "${existing.status}"`
            );
          }
          // A start on an ended run is refused even when the step reads
          // `running`: that is a redelivery of a start an earlier delivery
          // already claimed, and its outcome would never be read.
          if (runIsTerminal) {
            throw new RunExpiredError(
              `Cannot start step on run in terminal state "${currentRun.status}"`,
              runId,
              currentRun.status as 'completed' | 'failed' | 'cancelled'
            );
          }
          if (existing.retryAfter && existing.retryAfter.getTime() > Date.now()) {
            throw new TooEarlyError(
              `Cannot start step "${stepId}": retryAfter timestamp has not been reached yet`,
              { retryAfter: Math.ceil((existing.retryAfter.getTime() - Date.now()) / 1000) }
            );
          }
        }

        // The step's input belongs on step_created, not on step_started.
        const { input: lazyInput, ...startEventData } = (data.eventData ?? {}) as {
          input?: unknown;
        } & Record<string, unknown>;
        const startedBody = { ...body, eventData: data.eventData ? startEventData : undefined };

        const guards: Guard[] = [runAlive];
        const ops: Op[] = [];
        const events: EventAppend[] = [];
        if (lazyStepStart) {
          // Lazy start: creating the step is the ownership claim. Only the
          // caller whose commit creates it runs the step body. The synthetic
          // step_created is appended in the same commit, ahead of the start,
          // so the log can never hold one without the other.
          const created: Step = {
            runId,
            stepId,
            stepName: String(startEventData.stepName),
            status: 'pending',
            input: lazyInput,
            attempt: 0,
            createdAt: at,
            updatedAt: at,
            specVersion,
          };
          guards.push({ t: 'absent', k: stepKey });
          ops.push(...newStepOps(created));
          events.push(
            eventAppend(
              runId,
              { ...body, eventType: 'step_created', eventData: { stepName: startEventData.stepName, input: lazyInput } },
              stepId
            )
          );
        } else {
          guards.push(
            { t: 'status_not_in', k: stepKey, v: TERMINAL_STEP },
            { t: 'field_le', k: stepKey, f: 'retryAfter', v: nowIso }
          );
        }
        ops.push(
          { o: 'hset', k: stepKey, fields: fieldsOf({ status: 'running', updatedAt: at }) },
          { o: 'hincrby', k: stepKey, f: 'attempt', by: 1 },
          { o: 'hsetnx', k: stepKey, f: 'startedAt', v: atIso },
          { o: 'hdel', k: stepKey, fields: ['retryAfter'] }
        );
        events.push(eventAppend(runId, startedBody, stepId));
        const result = await commit(redis, { guards, ops, events, fence: fencePlan });
        if (!result.ok) {
          if ('superseded' in result) {
            throw supersededError(runId, fencePlan!.expected, result.superseded);
          }
          if (lazyStepStart && result.failedGuard === 2) {
            throw new EntityConflictError(`Step "${stepId}" already created`);
          }
          throw new Retry();
        }
        const step = (await readStep(runId, stepId))!;
        const event = { ...startedBody, runId, eventId: result.eventId! } as Event;
        return finish(event, result.eventIds.length, {
          step: filterStep(step, entityRD),
          ...(lazyStepStart ? { stepCreated: true as const } : {}),
        });
      }

      case 'step_completed':
      case 'step_failed':
      case 'step_retrying': {
        const stepId = data.correlationId;
        const stepKey = keys.step(runId, stepId);
        const existing = await readStep(runId, stepId);
        if (!existing) {
          throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
        }
        if (isTerminalStepStatus(existing.status)) {
          throw new EntityConflictError(`Cannot modify step in terminal state "${existing.status}"`);
        }
        const changes: Record<string, unknown> = { updatedAt: at };
        const removed: string[] = [];
        const guards: Guard[] = [{ t: 'status_in', k: stepKey, v: [existing.status] }];
        if (data.eventType === 'step_completed') {
          Object.assign(changes, { status: 'completed', output: data.eventData.result, completedAt: at });
        } else if (data.eventType === 'step_failed') {
          Object.assign(changes, { status: 'failed', error: data.eventData.error, completedAt: at });
        } else {
          // A step in flight may still record its outcome on an ended run,
          // but a retry schedules more work, which an ended run never runs.
          if (runIsTerminal && existing.status !== 'running') {
            throw new RunExpiredError(
              `Cannot modify non-running step on run in terminal state "${currentRun.status}"`,
              runId,
              currentRun.status as 'completed' | 'failed' | 'cancelled'
            );
          }
          Object.assign(changes, {
            status: 'pending',
            error: data.eventData.error,
            retryAfter: data.eventData.retryAfter,
          });
          if (!data.eventData.retryAfter) removed.push('retryAfter');
        }
        const { event, allocated } = await commitOrRetry(
          runId,
          {
            guards,
            ops: [
              { o: 'hset', k: stepKey, fields: fieldsOf(changes) },
              { o: 'hdel', k: stepKey, fields: removed },
            ],
            event: eventAppend(runId, body, stepId),
            fence: fencePlan,
          },
          body
        );
        // A step still running when its run ended may settle afterwards. The
        // purge re-reads the run after this commit, so a run that ended after
        // `currentRun` was read is caught too. A run that never asked for
        // zero retention cannot start asking, since `$retention` is reserved.
        if (
          (runIsTerminal || purgesUserDataOnFinish(currentRun.attributes)) &&
          (await purgeRunIfRequested(runId))
        ) {
          return finish(event!, allocated, {
            step: filterStep((await readStep(runId, stepId))!, entityRD),
          });
        }
        const step = { ...existing, ...changes } as Step;
        return finish(event!, allocated, { step: filterStep(step, entityRD) });
      }

      // =======================================================================
      // Hooks
      // =======================================================================
      case 'hook_created': {
        const hookId = data.correlationId;
        refuseStartHookCreate(runId, hookId);
        const { token } = data.eventData;
        const tokenKey = keys.hookToken(token);
        // A replay whose hook another run has since taken over must not take
        // the token back.
        const priorIds = await redis.zrange(keys.eventsCorrelation(runId, hookId), 0, -1);
        if ((await readEvents(runId, priorIds)).some((e) => e.eventType === 'hook_created')) {
          throw new EntityConflictError(`Hook "${hookId}" already created`);
        }
        const holder = await readTokenHolder(token);
        const decision = decideHookCreate(
          { runId, hookId, force: data.eventData.force === true },
          holder
        );
        if (decision.kind === 'duplicate') {
          throw new EntityConflictError(`Hook "${hookId}" already created`);
        }
        if (decision.kind === 'conflict') {
          const conflictBody = {
            ...body,
            eventType: 'hook_conflict',
            eventData: {
              token,
              conflictingRunId: decision.conflictingRunId,
              ...(decision.forceRefusedReason && {
                forceRefusedReason: decision.forceRefusedReason,
              }),
            },
          };
          const { event, allocated } = await commitOrRetry(
            runId,
            {
              guards: [
                runAlive,
                { t: 'key_eq', k: tokenKey, v: holder!.hookId },
                { t: 'zcard_eq', k: keys.eventsCorrelation(runId, hookId), v: priorIds.length },
              ],
              ops: [],
              event: eventAppend(runId, conflictBody, hookId),
              fence: fencePlan,
            },
            conflictBody
          );
          return finish(event!, allocated);
        }
        const tokenRetentionUntil =
          data.eventData.tokenRetentionUntil && new Date(data.eventData.tokenRetentionUntil);
        const hook: Hook = {
          runId,
          hookId,
          token,
          metadata: data.eventData.metadata,
          ownerId: 'redis-owner',
          projectId: 'redis-project',
          environment: 'development',
          createdAt: at,
          specVersion,
          isWebhook: data.eventData.isWebhook,
          isSystem: data.eventData.isSystem,
          tokenRetentionUntil,
        };
        const guards: Guard[] = [
          runAlive,
          { t: 'absent', k: keys.hook(hookId) },
          { t: 'zcard_eq', k: keys.eventsCorrelation(runId, hookId), v: priorIds.length },
        ];
        const ops: Op[] = [];
        const events: EventAppend[] = [];
        if (decision.kind === 'create') {
          guards.push({ t: 'absent', k: tokenKey });
        } else {
          const { victim, claimedFrom } = decision;
          const victimRunKey = keys.run(victim.runId);
          guards.push(
            { t: 'key_eq', k: tokenKey, v: victim.hookId },
            victim.live
              ? { t: 'status_not_in', k: victimRunKey, v: TERMINAL_RUN }
              : victim.status
                ? { t: 'status_in', k: victimRunKey, v: TERMINAL_RUN }
                : { t: 'absent', k: victimRunKey }
          );
          ops.push(
            { o: 'del', k: keys.hook(victim.hookId) },
            { o: 'srem', k: keys.hooksIdxRun(victim.runId), m: victim.hookId }
          );
          if (victim.live) {
            const disposed = {
              eventType: 'hook_disposed',
              correlationId: victim.hookId,
              eventData: { token, forceClaimedBy: { runId, hookId } },
              specVersion: holder!.run.specVersion,
              createdAt: at,
            };
            events.push({
              ...eventAppend(victim.runId, disposed, victim.hookId),
              band: victim.runId === runId,
            });
          }
          hook.claimedFrom = claimedFrom;
          body.eventData = { ...data.eventData, forceClaimedFrom: claimedFrom };
        }
        ops.push(
          // SET also clears the expiry a retained victim's token key carried.
          { o: 'set', k: tokenKey, v: hookId },
          {
            o: 'hset',
            k: keys.hook(hookId),
            fields: fieldsOf({ ...hook, retainUntilMs: tokenRetentionUntil?.getTime() }),
          },
          { o: 'sadd', k: keys.hooksIdxRun(runId), m: hookId }
        );
        events.push(eventAppend(runId, body, hookId));
        const { event, allocated } = await commitOrRetry(
          runId,
          { guards, ops, events, fence: fencePlan },
          body
        );
        return finish(event!, allocated, { hook: filterHook(hook, entityRD) });
      }

      case 'hook_received': {
        // The ownership and run checks are guards of the commit itself, so a
        // delivery cannot land after the takeover or the run end it races.
        const hookId = data.correlationId;
        const result = await commit(redis, {
          guards: [{ t: 'field_eq', k: keys.hook(hookId), f: 'runId', v: runId }, runAlive],
          ops: [],
          event: eventAppend(runId, body, hookId),
          fence: fencePlan,
        });
        if (!result.ok) {
          if ('superseded' in result) {
            throw supersededError(runId, fencePlan!.expected, result.superseded);
          }
          return refuseReceive(runId, hookId, data.eventData.token);
        }
        return finish({ ...body, runId, eventId: result.eventId! } as Event, result.eventIds.length);
      }

      case 'hook_disposed': {
        const hook = await readHook(data.correlationId);
        if (!hook || hook.runId !== runId || runIsTerminal) {
          throw new HookNotFoundError(data.correlationId);
        }
        const { event, allocated } = await commitOrRetry(
          runId,
          {
            guards: [{ t: 'field_eq', k: keys.hook(hook.hookId), f: 'runId', v: runId }, runAlive],
            ops: [
              { o: 'del', k: keys.hook(hook.hookId) },
              { o: 'del', k: keys.hookToken(hook.token) },
              { o: 'srem', k: keys.hooksIdxRun(runId), m: hook.hookId },
            ],
            event: eventAppend(runId, body, data.correlationId),
            fence: fencePlan,
          },
          body
        );
        return finish(event!, allocated);
      }

      // =======================================================================
      // Waits
      // =======================================================================
      case 'wait_created': {
        const waitId = data.correlationId;
        const wait: Wait = {
          waitId,
          runId,
          status: 'waiting',
          resumeAt: data.eventData.resumeAt,
          createdAt: at,
          updatedAt: at,
          specVersion,
        };
        if (await redis.exists(keys.wait(runId, waitId))) {
          throw new EntityConflictError(`Wait "${waitId}" already exists`);
        }
        const { event, allocated } = await commitOrRetry(
          runId,
          {
            guards: [runAlive, { t: 'absent', k: keys.wait(runId, waitId) }],
            ops: [
              { o: 'hset', k: keys.wait(runId, waitId), fields: fieldsOf(wait) },
              { o: 'sadd', k: keys.waitsIdxRun(runId), m: waitId },
            ],
            event: eventAppend(runId, body, waitId),
            fence: fencePlan,
          },
          body
        );
        return finish(event!, allocated, { wait });
      }

      case 'wait_completed': {
        const waitId = data.correlationId;
        const existing = await readWait(runId, waitId);
        if (!existing) {
          throw new WorkflowWorldError(`Wait "${waitId}" not found`, { status: 404 });
        }
        if (existing.status === 'completed') {
          throw new EntityConflictError(`Wait "${waitId}" already completed`);
        }
        const changes = { status: 'completed', completedAt: at, updatedAt: at };
        const { event, allocated } = await commitOrRetry(
          runId,
          {
            guards: [{ t: 'status_in', k: keys.wait(runId, waitId), v: ['waiting'] }],
            ops: [{ o: 'hset', k: keys.wait(runId, waitId), fields: fieldsOf(changes) }],
            event: eventAppend(runId, body, waitId),
            fence: fencePlan,
          },
          body
        );
        return finish(event!, allocated, { wait: { ...existing, ...changes } as Wait });
      }

      default:
        throw new WorkflowWorldError(
          `Unsupported event type: ${(data as { eventType: string }).eventType}`,
          { status: 400 }
        );
    }
  }

  async function createEvent(
    runId: string | null,
    data: AnyEventRequest,
    params?: CreateEventParams
  ): Promise<EventResult> {
    const fence = parseFence(data, params);
    if (data.eventType === 'run_created') {
      return createRunEvent(runId, data, params?.resolveData ?? 'all');
    }
    if (!runId) {
      throw new WorkflowWorldError('runId is required for non-run_created events', {
        status: 400,
      });
    }
    if (
      (data.eventType.startsWith('step_') ||
        data.eventType.startsWith('hook_') ||
        data.eventType.startsWith('wait_')) &&
      !data.correlationId
    ) {
      throw new WorkflowWorldError(`${data.eventType} requires a correlationId`, { status: 400 });
    }
    return refuseStaleFirst(
      runId,
      fence,
      () => readSnapshot(runId),
      async () => {
        const maxAttempts =
          data.eventType === 'hook_created' ? HOOK_CLAIM_MAX_ATTEMPTS : MAX_COMMIT_ATTEMPTS;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            return await attemptCreate(runId, data, params, fence);
          } catch (error) {
            if (!(error instanceof Retry)) throw error;
          }
          await lostRoundBackoff(attempt);
        }
        throw new WorkflowWorldError(
          `Could not commit ${data.eventType} for run "${runId}" after ${maxAttempts} attempts`,
          { status: 503 }
        );
      }
    );
  }

  // ===========================================================================
  // Reads
  // ===========================================================================

  async function listRuns(params?: ListWorkflowRunsParams) {
    const sortOrder = params?.pagination?.sortOrder ?? 'desc';
    const limit = params?.pagination?.limit ?? 100;
    const cursor = params?.pagination?.cursor;
    const statuses =
      params?.status === undefined
        ? undefined
        : Array.isArray(params.status)
          ? params.status
          : [params.status];
    if (statuses && statuses.length === 0) {
      return { data: [], cursor: null, hasMore: false };
    }

    // One index to page through; any other filter applies to the page.
    const indexKey = params?.workflowName
      ? keys.runsIdxWorkflow(params.workflowName)
      : statuses?.length === 1
        ? keys.runsIdxStatus(statuses[0])
        : keys.runsIdxAll();

    const data: WorkflowRun[] = [];
    let after = cursor ? await redis.zscore(indexKey, cursor) : null;
    let lastId = cursor;
    let hasMore = false;
    // Page through the index until the filtered page is full.
    while (data.length < limit) {
      const batch = 100;
      const ids =
        sortOrder === 'desc'
          ? await redis.zrevrangebyscore(indexKey, after !== null ? `(${after}` : '+inf', '-inf', 'LIMIT', 0, batch)
          : await redis.zrangebyscore(indexKey, after !== null ? `(${after}` : '-inf', '+inf', 'LIMIT', 0, batch);
      if (ids.length === 0) break;
      const pipeline = redis.pipeline();
      for (const id of ids) pipeline.hgetall(keys.run(id));
      const results = (await pipeline.exec()) ?? [];
      for (let i = 0; i < ids.length; i++) {
        const run = deserializeFromRedis<WorkflowRun>(results[i]?.[1] as Record<string, string>);
        lastId = ids[i];
        if (!run) continue;
        if (statuses && !statuses.includes(run.status)) continue;
        if (data.length === limit) {
          hasMore = true;
          break;
        }
        run.attributes = run.attributes ?? {};
        data.push(run);
      }
      if (hasMore || ids.length < batch) break;
      after = await redis.zscore(indexKey, ids[ids.length - 1]);
    }
    return {
      data: data.map((run) => filterRun(run, params?.resolveData)),
      cursor: hasMore ? (data[data.length - 1]?.runId ?? lastId ?? null) : null,
      hasMore,
    };
  }

  async function listEventPage(
    runId: string,
    indexKey: string,
    params: { pagination?: { sortOrder?: 'asc' | 'desc'; limit?: number; cursor?: string }; resolveData?: EventsResolveData },
    defaultLimit: number
  ): Promise<PaginatedResponse<Event>> {
    const sortOrder = params.pagination?.sortOrder ?? 'asc';
    const limit = params.pagination?.limit ?? defaultLimit;
    const cursorSlot = params.pagination?.cursor ? eventIdToSlot(params.pagination.cursor) : null;
    const ids =
      sortOrder === 'asc'
        ? await redis.zrangebyscore(indexKey, cursorSlot !== null ? `(${cursorSlot}` : '-inf', '+inf', 'LIMIT', 0, limit + 1)
        : await redis.zrevrangebyscore(indexKey, cursorSlot !== null ? `(${cursorSlot}` : '+inf', '-inf', 'LIMIT', 0, limit + 1);
    const hasMore = ids.length > limit;
    const events = await readEvents(runId, ids.slice(0, limit));
    return {
      data: events.map((event) => filterEvent(event, params.resolveData)),
      cursor: hasMore ? (events[events.length - 1]?.eventId ?? null) : null,
      hasMore,
    };
  }

  /** Events of a run written before positional IDs, oldest first. */
  async function listLegacyEvents(
    runId: string,
    resolveData: EventsResolveData | undefined,
    correlationId?: string
  ): Promise<PaginatedResponse<Event>> {
    const encoded = await redis.zrange(keys.legacyEventsRun(runId), 0, -1);
    const events = encoded
      .map((value) => fromCbor<Event>(value))
      .filter((event): event is Event => !!event)
      .filter((event) => !correlationId || event.correlationId === correlationId);
    return {
      data: events.map((event) => filterEvent(event, resolveData)),
      cursor: null,
      hasMore: false,
    };
  }

  const storage: Storage = {
    runs: {
      async get(id: string, params?: { resolveData?: ResolveData }) {
        const run = await readRun(id);
        if (!run) throw new WorkflowRunNotFoundError(id);
        return filterRun((await purgedOnRead(run)) ?? run, params?.resolveData) as any;
      },
      list: listRuns as Storage['runs']['list'],
    } as Storage['runs'],

    steps: {
      async get(runId: string, stepId: string, params?: { resolveData?: ResolveData }) {
        const step = await readStep(runId, stepId);
        if (!step) throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
        return filterStep(step, params?.resolveData) as any;
      },

      async list(params) {
        const sortOrder = params.pagination?.sortOrder ?? 'desc';
        const limit = params.pagination?.limit ?? 100;
        const cursor = params.pagination?.cursor;
        const indexKey = keys.stepsIdxRun(params.runId);
        const after = cursor ? await redis.zscore(indexKey, cursor) : null;
        // Steps created in the same millisecond share a score, so the cursor
        // step itself is skipped by member rather than by score.
        const ids =
          sortOrder === 'desc'
            ? await redis.zrevrangebyscore(indexKey, after ?? '+inf', '-inf')
            : await redis.zrangebyscore(indexKey, after ?? '-inf', '+inf');
        const start = cursor ? ids.indexOf(cursor) + 1 : 0;
        const pageIds = ids.slice(start, start + limit + 1);
        const hasMore = pageIds.length > limit;
        const pipeline = redis.pipeline();
        for (const stepId of pageIds.slice(0, limit)) {
          pipeline.hgetall(keys.step(params.runId, stepId));
        }
        const results = (await pipeline.exec()) ?? [];
        const data = results
          .map(([, value]) => deserializeFromRedis<Step>(value as Record<string, string>))
          .filter((step): step is Step => step !== null);
        return {
          data: data.map((step) => filterStep(step, params.resolveData)),
          cursor: hasMore ? (data[data.length - 1]?.stepId ?? null) : null,
          hasMore,
        } as any;
      },
    } as Storage['steps'],

    events: {
      create: createEvent as Storage['events']['create'],

      async get(runId, eventId, params) {
        const [event] = await readEvents(runId, [eventId]);
        if (!event) {
          throw new WorkflowWorldError(`Event "${eventId}" not found in run "${runId}"`, {
            status: 404,
          });
        }
        return filterEvent(event, params?.resolveData);
      },

      async list(params) {
        const [seq, ib] = await redis.mget(
          keys.eventsSeq(params.runId),
          keys.eventsInBand(params.runId)
        );
        if (seq === null) {
          return listLegacyEvents(params.runId, params.resolveData);
        }
        const snapshot: EventLogSnapshot | undefined =
          ib === null ? undefined : { seq: Number(seq), seqInBand: Number(ib) };
        const page = await listEventPage(params.runId, keys.eventsIdx(params.runId), params, 10000);
        return snapshot ? { ...page, snapshot } : page;
      },

      async listByCorrelationId(params) {
        if ((await redis.exists(keys.eventsSeq(params.runId))) === 0) {
          return listLegacyEvents(params.runId, params.resolveData, params.correlationId);
        }
        return listEventPage(
          params.runId,
          keys.eventsCorrelation(params.runId, params.correlationId),
          params,
          100
        );
      },
    },

    hooks: {
      async get(hookId, params) {
        const hook = await readHook(hookId);
        if (!hook) throw new HookNotFoundError(hookId);
        return filterHook(hook, params?.resolveData);
      },

      async getByToken(token, params) {
        const hookId = await redis.get(keys.hookToken(token));
        const hook = hookId ? await readHook(hookId) : null;
        if (!hook) throw new HookNotFoundError(token);
        return filterHook(hook, params?.resolveData);
      },

      async list(params) {
        const limit = params.pagination?.limit ?? 100;
        const cursor = params.pagination?.cursor;

        let hookIds: string[];
        if (params.runId) {
          hookIds = await redis.smembers(keys.hooksIdxRun(params.runId));
        } else {
          // Scan for all hooks - this is less efficient but rarely used
          const keysList: string[] = [];
          let cursorIter = '0';
          do {
            const [nextCursor, foundKeys] = await redis.scan(
              cursorIter,
              'MATCH',
              `${prefix}:hooks:hook_*`,
              'COUNT',
              100
            );
            cursorIter = nextCursor;
            keysList.push(...foundKeys);
          } while (cursorIter !== '0');
          hookIds = keysList.map((k) => k.split(':').pop()!);
        }

        // A retained hook's hash can expire before the run's hook index does.
        if (hookIds.length > 0) {
          const existsPipeline = redis.pipeline();
          for (const hookId of hookIds) existsPipeline.exists(keys.hook(hookId));
          const exists = (await existsPipeline.exec()) ?? [];
          hookIds = hookIds.filter((_, i) => exists[i]?.[1] === 1);
        }
        const sortOrder = params.pagination?.sortOrder ?? 'asc';
        hookIds.sort();
        if (sortOrder === 'desc') hookIds.reverse();
        const start = cursor
          ? hookIds.findIndex((id) => (sortOrder === 'desc' ? id < cursor : id > cursor))
          : 0;
        const pageIds = start === -1 ? [] : hookIds.slice(start, start + limit + 1);
        const hasMore = pageIds.length > limit;

        const pipeline = redis.pipeline();
        for (const hookId of pageIds.slice(0, limit)) {
          pipeline.hgetall(keys.hook(hookId));
        }
        const results = (await pipeline.exec()) ?? [];
        const data = results
          .map(([, value]) => parseHook(value as Record<string, string>))
          .filter((hook): hook is Hook => hook !== null);

        return {
          data: data.map((hook) => filterHook(hook, params.resolveData)),
          cursor: hasMore ? (data[data.length - 1]?.hookId ?? null) : null,
          hasMore,
        };
      },
    },
  };

  return { storage };
}
