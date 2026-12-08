/**
 * Spec 9 (single-orchestrator) rules, as pure functions and types.
 *
 * This file imports nothing World-specific, and it is copied byte-identically
 * into every World in this repository (`pnpm check:spec9` fails when a copy
 * differs from the starter's). Change it in `packages/starter` and copy it
 * over; never edit one World's copy alone.
 *
 * A World's storage and queue execute what these functions decide. They do no
 * I/O, so the same rule holds whether the backend is a Map, SQL, Redis or
 * Mongo.
 */

import {
  InBandSupersededError,
  RunExpiredError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  IN_BAND_SEQ_AT_RUN_CREATION,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_SLOT_IDENTITY,
  isLegacySpecVersion,
  isTerminalWorkflowRunStatus,
  messageRunSpecVersion,
  singleOrchestratorRunIdOf,
  type AnyEventRequest,
  type CreateEventParams,
  type EventLogSnapshot,
  type WorkflowRun,
} from '@workflow/world';

// ---------------------------------------------------------------- run model

/** Which rule set a stored run follows. Decided from the run's stored specVersion. */
export type RunModel =
  /** Spec 1: only cancellation and wake-ups. */
  | 'legacy'
  /** Spec 2 up to slot identity: the log cannot be extended by new entities. */
  | 'pre-slot'
  /** Slot identity up to spec 8: guarded step and wait entities. */
  | 'per-entity'
  /** Spec 9 and later: the in-band fence, plain step and wait appends. */
  | 'single-orchestrator';

export function runModel(specVersion: number | undefined): RunModel {
  if (isLegacySpecVersion(specVersion)) return 'legacy';
  if ((specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR) return 'single-orchestrator';
  if ((specVersion ?? 0) < SPEC_VERSION_SUPPORTS_SLOT_IDENTITY) return 'pre-slot';
  return 'per-entity';
}

// ---------------------------------------------------------------- fence

/** A write's fence, parsed once at the boundary. */
export type Fence =
  | { readonly kind: 'out-of-band' }
  | { readonly kind: 'in-band'; readonly expectedSeqInBand: number };

const OUT_OF_BAND: Fence = { kind: 'out-of-band' };

/**
 * Reads the fence off a write's params. An in-band write without a
 * nonnegative integer `expectedSeqInBand` is a 400. `run_created` is never
 * fenced: it creates the count.
 */
export function parseFence(data: AnyEventRequest, params?: CreateEventParams): Fence {
  if (params?.inBand !== true || data.eventType === 'run_created') return OUT_OF_BAND;
  const expected = params.expectedSeqInBand;
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
    throw new WorkflowWorldError('An in-band write requires expectedSeqInBand', { status: 400 });
  }
  return { kind: 'in-band', expectedSeqInBand: expected };
}

/** A fence binds every slot-numbered run (`per-entity` and `single-orchestrator`). */
export function isFencedRunModel(model: RunModel): boolean {
  return model === 'single-orchestrator' || model === 'per-entity';
}

export function fenceFor(model: RunModel, fence: Fence): Fence {
  return isFencedRunModel(model) ? fence : OUT_OF_BAND;
}

/**
 * A resilient `run_started` creates the run it starts, and that creation
 * counts as `IN_BAND_SEQ_AT_RUN_CREATION`. An in-band start expecting any
 * other count is stale, so it is refused before the creation commits and the
 * refusal writes nothing.
 */
export function resilientStartRefusal(
  runId: string,
  specVersion: number,
  fence: Fence
): InBandSupersededError | undefined {
  const fenced = fenceFor(runModel(specVersion), fence);
  if (fenced.kind !== 'in-band' || fenced.expectedSeqInBand === IN_BAND_SEQ_AT_RUN_CREATION) {
    return undefined;
  }
  return supersededError(runId, fenced.expectedSeqInBand, { seq: 0, seqInBand: 0 });
}

/** An in-band write's `occurredAt` is stored as its `createdAt`; any other write gets the World's clock. */
export function eventTime(fence: Fence, params: CreateEventParams | undefined, now: Date): Date {
  return fence.kind === 'in-band' && params?.occurredAt ? new Date(params.occurredAt) : now;
}

export function supersededError(
  runId: string,
  expected: number,
  current: EventLogSnapshot
): InBandSupersededError {
  return new InBandSupersededError(
    `In-band write to run "${runId}" expected count ${expected}, but the run is at ${current.seqInBand}`,
    current
  );
}

/**
 * Fence first, for a refusal a World decides outside the atomic write.
 *
 * Runs `attempt`. When it throws anything but `InBandSupersededError` on an
 * in-band write, rereads the snapshot and throws 412 instead if the count
 * moved: a stale writer must hear 412, never a 409/404/410 for state the
 * current writer made. The snapshot is read after the refusal's own reads, and
 * a write commits its entity state and its count together, so a refusal
 * caused by a newer in-band write always shows in the snapshot. A refusal
 * writes nothing, so translating it afterwards is safe.
 */
export async function refuseStaleFirst<T>(
  runId: string,
  fence: Fence,
  readSnapshot: () => Promise<EventLogSnapshot | undefined>,
  attempt: () => Promise<T>
): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (fence.kind === 'in-band' && !InBandSupersededError.is(error)) {
      const current = await readSnapshot();
      if (current && current.seqInBand !== fence.expectedSeqInBand) {
        throw supersededError(runId, fence.expectedSeqInBand, current);
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------- spec 9 event rules

export type StepOrWaitEventType =
  | 'step_created'
  | 'step_started'
  | 'step_retrying'
  | 'step_completed'
  | 'step_failed'
  | 'wait_created'
  | 'wait_completed';

const STEP_OR_WAIT_EVENTS: ReadonlySet<string> = new Set<StepOrWaitEventType>([
  'step_created',
  'step_started',
  'step_retrying',
  'step_completed',
  'step_failed',
  'wait_created',
  'wait_completed',
]);

export function isStepOrWaitEvent(eventType: string): eventType is StepOrWaitEventType {
  return STEP_OR_WAIT_EVENTS.has(eventType);
}

/**
 * The attempt a spec 9 `step_started` records, or `undefined` when it names
 * none and the World counts one more. An attempt that is not a positive
 * integer is a 400, refused before anything is written.
 */
export function stepStartAttempt(data: AnyEventRequest): number | undefined {
  const attempt = (data as { eventData?: { attempt?: unknown } }).eventData?.attempt;
  if (attempt === undefined) return undefined;
  if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1) {
    throw new WorkflowWorldError('step_started attempt must be a positive integer', {
      status: 400,
    });
  }
  return attempt;
}

/**
 * Appends that schedule more work. A terminal run refuses them; the outcomes
 * (`step_completed`, `step_failed`, `wait_completed`) are still accepted.
 * A backend whose commit is not one step must also guard on the run being
 * alive in that commit, because the run can end between the read and it.
 */
export const SPEC9_NEEDS_LIVE_RUN: ReadonlySet<StepOrWaitEventType> = new Set<StepOrWaitEventType>([
  'step_created',
  'step_started',
  'step_retrying',
  'wait_created',
]);

/**
 * The only refusals a spec 9 step or wait append gets, decided from the run:
 * - a `SPEC9_NEEDS_LIVE_RUN` event on a terminal run: `RunExpiredError`;
 * - an out-of-band `wait_completed`: 409 `wait-completion-in-band-only`.
 * Anything else appends.
 */
export function spec9AppendRefusal(
  run: Pick<WorkflowRun, 'runId' | 'status'>,
  data: AnyEventRequest,
  fence: Fence
): Error | undefined {
  if (!isStepOrWaitEvent(data.eventType)) return undefined;
  if (isTerminalWorkflowRunStatus(run.status) && SPEC9_NEEDS_LIVE_RUN.has(data.eventType)) {
    return new RunExpiredError(
      `Cannot append ${data.eventType} to run "${run.runId}" in terminal state "${run.status}"`,
      run.runId,
      run.status
    );
  }
  if (data.eventType === 'wait_completed' && fence.kind === 'out-of-band') {
    return new WorkflowWorldError(
      `wait_completed for run "${run.runId}" must be written in-band`,
      { status: 409, code: 'wait-completion-in-band-only' }
    );
  }
  return undefined;
}

// ---------------------------------------------------------------- queue rules

/** How a queue treats one message, read off its payload once at send time. */
export type MessageClass =
  /** A spec 9 run's orchestrator delivery: one in flight per run. */
  | { readonly kind: 'orchestrator9'; readonly runId: string }
  /** A spec 9 step message: never held, keyed dedupe, long retry span. */
  | { readonly kind: 'step9' }
  /** Another spec 9 message (a timer hop): never held, keyed dedupe. */
  | { readonly kind: 'other9' }
  /** Spec 8 and earlier, unstamped, or a health check: the earlier behavior. */
  | { readonly kind: 'legacy' };

export function classifyMessage(payload: unknown): MessageClass {
  const runId = singleOrchestratorRunIdOf(payload);
  if (runId !== undefined) return { kind: 'orchestrator9', runId };
  const specVersion = messageRunSpecVersion(payload);
  if (specVersion === undefined || specVersion < SPEC_VERSION_SINGLE_ORCHESTRATOR) {
    return { kind: 'legacy' };
  }
  return typeof (payload as { stepId?: unknown }).stepId === 'string'
    ? { kind: 'step9' }
    : { kind: 'other9' };
}

/** What a handler did, as the transport saw it. */
export type HandlerResult =
  | { readonly ok: true; readonly timeoutSeconds?: number }
  | { readonly ok: false };

/** What the transport does next with the message. */
export type DeliveryOutcome =
  | { readonly kind: 'ack' }
  /** Spec 9, `timeoutSeconds` 0: deliver the same message at once; not counted in `attempt`. */
  | { readonly kind: 'handoff' }
  /** Deliver the same message again after `delayMs`. */
  | { readonly kind: 'redeliver'; readonly delayMs: number }
  | { readonly kind: 'failed' };

/** world-vercel's longest delay, used for a `timeoutSeconds` that is not a finite number. */
export const NON_FINITE_TIMEOUT_SECONDS = 900;
const NON_FINITE_DELAY_MS = NON_FINITE_TIMEOUT_SECONDS * 1000;

/**
 * Normalizes a handler's returned `timeoutSeconds` for HTTP 503 transport.
 * Returns `undefined` when the handler acknowledged (absent or negative finite).
 * Non-finite numbers become `NON_FINITE_TIMEOUT_SECONDS` so JSON does not drop them as `null`.
 */
export function normalizeHandlerTimeoutSeconds(result: unknown): number | undefined {
  if (typeof result !== 'object' || result === null || !('timeoutSeconds' in result)) {
    return undefined;
  }
  const seconds = (result as { timeoutSeconds?: unknown }).timeoutSeconds;
  if (typeof seconds !== 'number') return undefined;
  if (Number.isFinite(seconds) && seconds < 0) return undefined;
  return Number.isFinite(seconds) ? seconds : NON_FINITE_TIMEOUT_SECONDS;
}

/**
 * Extracts `timeoutSeconds` from a 503 response body, or `undefined` if the
 * body is not a valid retry directive (making the response a failure).
 */
export function parseTimeoutSecondsBody(text: string): number | undefined {
  try {
    const parsed = JSON.parse(text) as { timeoutSeconds?: unknown };
    if (typeof parsed?.timeoutSeconds === 'number') {
      return parsed.timeoutSeconds;
    }
  } catch {
    // Not a JSON retry response.
  }
  return undefined;
}

export function interpretHandlerResult(cls: MessageClass, result: HandlerResult): DeliveryOutcome {
  if (!result.ok) return { kind: 'failed' };
  const seconds = result.timeoutSeconds;
  if (seconds === undefined || (Number.isFinite(seconds) && seconds < 0)) return { kind: 'ack' };
  if (!Number.isFinite(seconds)) return { kind: 'redeliver', delayMs: NON_FINITE_DELAY_MS };
  if (seconds === 0 && cls.kind !== 'legacy') return { kind: 'handoff' };
  return { kind: 'redeliver', delayMs: seconds * 1000 };
}

/**
 * Delivery bookkeeping, stored per message. `deliveryCount` goes up when a
 * delivery starts, so a crash mid-delivery still yields a count above 1 next
 * time. `attempt` is derived: handed-off deliveries are not counted.
 */
export interface DeliveryCounts {
  readonly deliveryCount: number;
  readonly handoffs: number;
}

export const attemptOf = (counts: DeliveryCounts): number =>
  Math.max(1, counts.deliveryCount - counts.handoffs);

/** Failed deliveries after which a spec 9 message is dropped: about 3.4 h of redelivery. */
const SPEC9_MAX_FAILED_DELIVERIES = 48;
const LEGACY_MAX_FAILED_DELIVERIES = 3;
const SPEC9_BACKOFF_CAP_MS = 5 * 60 * 1000;

/**
 * Delay before redelivering a message whose delivery failed (`failures` so far,
 * at least 1), or `'give-up'`. Earlier messages retry at once until
 * `legacyMaxFailures` deliveries have failed (a queue's `maxRetries`).
 * Spec 9 messages back off 1 s, 2 s, 4 s ... to 5 min, and the schedule spans
 * well over `QUEUE_MIN_STEP_REDELIVERY_SPAN_MS` from `@workflow/world`.
 */
export function failureBackoffMs(
  cls: MessageClass,
  failures: number,
  legacyMaxFailures: number = LEGACY_MAX_FAILED_DELIVERIES
): number | 'give-up' {
  if (cls.kind === 'legacy') {
    return failures >= legacyMaxFailures ? 'give-up' : 0;
  }
  if (failures >= SPEC9_MAX_FAILED_DELIVERIES) return 'give-up';
  return Math.min(1000 * 2 ** (failures - 1), SPEC9_BACKOFF_CAP_MS);
}

/**
 * Keyed sends on spec 9 dedupe while the first message lives (waiting, delayed,
 * being delivered or backing off); earlier runs keep a 5 s window. An empty
 * key is no key.
 */
export function dedupeMode(
  cls: MessageClass,
  idempotencyKey: string | undefined
): 'none' | 'ttl-5s' | 'while-live' {
  if (!idempotencyKey) return 'none';
  return cls.kind === 'legacy' ? 'ttl-5s' : 'while-live';
}
