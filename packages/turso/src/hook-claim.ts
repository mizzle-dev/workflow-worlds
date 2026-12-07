/**
 * What a `hook_created` does to a token another hook may hold.
 *
 * Every World in this repository keeps a byte-identical copy of this file. The
 * decision is pure; each World reads the holder, decides, then commits the
 * verdict in one atomic write that checks the holder again.
 */

import {
  SPEC_VERSION_LEGACY,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  type Event,
  type HookClaimedFrom,
  type WorkflowRunStatus,
} from '@workflow/world';

/**
 * How many times a `hook_created` whose atomic write lost a race reads,
 * decides and writes again. Each lost round means another create took the
 * token, so the last of n claimers racing for one token needs n rounds.
 */
export const HOOK_CLAIM_MAX_ATTEMPTS = 64;

/** A short random wait after repeated lost rounds, so racing claimers stop retrying in lockstep. */
export function lostRoundBackoff(attempt: number): Promise<void> {
  if (attempt < 3) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(50, 2 ** attempt)));
}

/** The hook holding a token, with what the decision needs from its run. */
export interface TokenHolder {
  runId: string;
  hookId: string;
  /** `live` is false when the run is terminal or missing. */
  run: {
    live: boolean;
    status?: WorkflowRunStatus;
    specVersion?: number;
    workflowName?: string;
    deploymentId?: string;
  };
}

export type HookCreateDecision =
  | { kind: 'create' }
  /** The same hook already holds the token: a replay. */
  | { kind: 'duplicate' }
  | { kind: 'conflict'; conflictingRunId: string; forceRefusedReason?: 'victim-spec-version' }
  | {
      kind: 'takeover';
      /** A live victim's log gets `hook_disposed{forceClaimedBy}`; a finished one gets nothing. */
      victim: { runId: string; hookId: string; live: boolean; status?: WorkflowRunStatus };
      claimedFrom: HookClaimedFrom;
    };

export function decideHookCreate(
  claimer: { runId: string; hookId: string; force: boolean },
  holder: TokenHolder | null
): HookCreateDecision {
  if (!holder) return { kind: 'create' };
  if (holder.runId === claimer.runId && holder.hookId === claimer.hookId) {
    return { kind: 'duplicate' };
  }
  if (!claimer.force) return { kind: 'conflict', conflictingRunId: holder.runId };
  const { live, specVersion } = holder.run;
  // A live run older than spec 8 would read hook_disposed{forceClaimedBy} as
  // its own dispose() and wait forever on the hook.
  if (live && (specVersion ?? SPEC_VERSION_LEGACY) < SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM) {
    return {
      kind: 'conflict',
      conflictingRunId: holder.runId,
      forceRefusedReason: 'victim-spec-version',
    };
  }
  return {
    kind: 'takeover',
    victim: { runId: holder.runId, hookId: holder.hookId, live, status: holder.run.status },
    claimedFrom: {
      runId: holder.runId,
      hookId: holder.hookId,
      // The claimer's runtime wakes the victim from these; a finished victim has nothing to wake.
      ...(live && {
        workflowName: holder.run.workflowName,
        deploymentId: holder.run.deploymentId,
        ...(specVersion !== undefined && { runSpecVersion: specVersion }),
      }),
    },
  };
}

/**
 * The claimer named by a hook's own `hook_disposed{forceClaimedBy}`, with the
 * token it took, when a takeover disposed the hook. `hookEvents` are the
 * events of the hook's run whose correlationId is the hook's ID.
 */
export function forceClaimedBy(
  hookEvents: readonly Event[]
): { runId: string; hookId: string; token?: string } | undefined {
  for (const event of hookEvents) {
    if (event.eventType !== 'hook_disposed') continue;
    const data = (event as { eventData?: { token?: unknown; forceClaimedBy?: unknown } })
      .eventData;
    const by = data?.forceClaimedBy as { runId?: unknown; hookId?: unknown } | undefined;
    if (typeof by?.runId === 'string' && typeof by.hookId === 'string') {
      return {
        runId: by.runId,
        hookId: by.hookId,
        ...(typeof data?.token === 'string' && { token: data.token }),
      };
    }
  }
  return undefined;
}
