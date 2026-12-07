/**
 * Admission of a `start({ experimental_hook })` candidate: the run that, if
 * admitted, owns `startHook.token` through its start Hook. See `start-hook.ts`
 * in `@workflow/world` for the contract.
 *
 * Every World in this repository keeps a byte-identical copy of this file
 * (`scripts/check-shared-copies.mjs` fails CI when they drift). The decision
 * is pure; each World reads the state, decides, then commits the verdict in
 * one atomic write that re-checks what it read. Every World records a
 * decision for both outcomes, keyed by the candidate's run id: the record is
 * what makes the direct and the queued copy of one candidate collide.
 */

import {
  HookConflictError,
  START_HOOK_ADMISSION_REJECTED,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  DEFAULT_TIMESTAMP_THRESHOLD_FUTURE_MS,
  START_HOOK_CANDIDATE_MAX_AGE_MS,
  isStartHookId,
  startHookId,
  ulidToDate,
  type Hook,
  type StartHook,
  type StartHookRejectionReason,
} from '@workflow/world';

/** The one immutable decision for a candidate run id. */
export type StartHookDecision =
  | { outcome: 'accepted'; token: string }
  | { outcome: 'rejected'; token: string; conflictingRunId: string };

/** What `run.startHook` and the stored `run_created.eventData.startHook` carry. */
export interface StartHookEcho {
  token: string;
  hookId: string;
  tokenRetentionUntil?: Date;
}

/** What the World read for the candidate, re-checked by the write that commits the verdict. */
export interface AdmissionState {
  recorded: StartHookDecision | null;
  runExists: boolean;
  /** The run holding the token now, by the World's own token-holding rule. */
  holder: { runId: string; hookId: string } | null;
}

export type AdmissionVerdict =
  /** Write the decision, the run with `echo`, the start Hook and `run_created`. */
  | {
      kind: 'accept';
      decision: Extract<StartHookDecision, { outcome: 'accepted' }>;
      echo: StartHookEcho;
      hook: Pick<Hook, 'hookId' | 'runId' | 'token' | 'metadata' | 'tokenRetentionUntil' | 'isWebhook'>;
    }
  /** Write the decision only, while the holder still holds the token, then throw `error`. */
  | {
      kind: 'reject';
      decision: Extract<StartHookDecision, { outcome: 'rejected' }>;
      error: HookConflictError;
    }
  /** The candidate's run exists: answer with it. */
  | { kind: 'existing' };

const DAY_MS = 24 * 60 * 60 * 1000;

function rejected(message: string, reason: StartHookRejectionReason): WorkflowWorldError {
  return new WorkflowWorldError(message, {
    status: 400,
    code: START_HOOK_ADMISSION_REJECTED,
    reason,
  });
}

/**
 * One admission attempt's verdict. Throws every answer that writes nothing:
 * an invalid request, a candidate past the 24h bound (checked before the
 * record, so a decided candidate is refused there too), a token that differs
 * from the recorded one, a replayed refusal, and a `run_created` whose run
 * was created without a start Hook.
 */
export function decideStartHookAdmission(input: {
  path: 'run_created' | 'run_started';
  runId: string;
  startHook: StartHook;
  now: number;
  retentionLimitMs: number;
  state: AdmissionState;
}): AdmissionVerdict {
  const { path, runId, startHook, now, state } = input;
  const { token, tokenRetentionUntil } = startHook;

  if (typeof token !== 'string' || token.length === 0) {
    throw rejected('A start Hook needs a non-empty token', 'invalid');
  }
  if (tokenRetentionUntil !== undefined && tokenRetentionUntil.getTime() > now + input.retentionLimitMs) {
    throw rejected(
      `Hook minimum retention cannot exceed ${input.retentionLimitMs / DAY_MS} days in this World`,
      'invalid'
    );
  }
  const candidateTime = runId.startsWith('wrun_') ? ulidToDate(runId.slice('wrun_'.length)) : null;
  if (!candidateTime) {
    throw rejected(`"${runId}" is not a client-minted workflow run id`, 'invalid');
  }
  if (now - candidateTime.getTime() > START_HOOK_CANDIDATE_MAX_AGE_MS) {
    throw rejected(`Workflow run "${runId}" is too old to be admitted with a start Hook`, 'expired');
  }
  if (candidateTime.getTime() - now > DEFAULT_TIMESTAMP_THRESHOLD_FUTURE_MS) {
    throw rejected(`Workflow run "${runId}" has a timestamp too far in the future`, 'invalid');
  }

  const { recorded } = state;
  if (recorded) {
    if (recorded.token !== token) {
      throw rejected(
        `Workflow run "${runId}" was already decided with a different start Hook token`,
        'token_mismatch'
      );
    }
    if (recorded.outcome === 'rejected') {
      throw new HookConflictError(token, recorded.conflictingRunId, { kind: 'start' });
    }
    return { kind: 'existing' };
  }
  if (state.runExists) {
    if (path === 'run_started') return { kind: 'existing' };
    throw rejected(`Workflow run "${runId}" was created without a start Hook`, 'ordinary_run');
  }
  if (state.holder) {
    const conflictingRunId = state.holder.runId;
    return {
      kind: 'reject',
      decision: { outcome: 'rejected', token, conflictingRunId },
      error: new HookConflictError(token, conflictingRunId, { kind: 'start' }),
    };
  }
  const hookId = startHookId(runId);
  return {
    kind: 'accept',
    decision: { outcome: 'accepted', token },
    echo: { token, hookId, ...(tokenRetentionUntil && { tokenRetentionUntil }) },
    hook: {
      hookId,
      runId,
      token,
      metadata: startHook.metadata,
      tokenRetentionUntil,
      isWebhook: false,
    },
  };
}

/** When a decision record may be deleted: past the 24h bound nothing reads it. */
export function startHookDecisionExpiresAt(runId: string): number {
  const candidateTime = ulidToDate(runId.slice('wrun_'.length))?.getTime() ?? Date.now();
  return candidateTime + START_HOOK_CANDIDATE_MAX_AGE_MS + 60 * 60 * 1000;
}

/** A `hook_created` must never mint its run's start Hook id: that id belongs to the admission. */
export function refuseStartHookCreate(runId: string, hookId: string): void {
  if (isStartHookId(runId, hookId)) {
    throw new WorkflowWorldError(
      `Hook "${hookId}" is the start Hook of run "${runId}", created by its admission`,
      { status: 400 }
    );
  }
}

/** The longest start Hook retention a World admits: the env var's days, or 30. */
export function hookRetentionLimitMs(envDays: string | undefined): number {
  const days = Number(envDays ?? 30);
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(`Hook retention limit must be a positive number of days, got "${envDays}"`);
  }
  return days * DAY_MS;
}
