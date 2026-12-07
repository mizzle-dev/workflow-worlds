/**
 * Run retention (`start({ experimental_retention: 0 })`).
 *
 * The runtime seeds the reserved `$retention` attribute. When a run that
 * carries `'0'` reaches a terminal status, the World deletes its user data:
 * the payloads of the run, its steps, its events and its hooks, and its
 * stream chunks. Status, timestamps, error codes and the shape of the event
 * log stay, so the run remains listable. The run's `expiredAt` moves to the
 * moment of the purge, which is what makes `returnValue` throw
 * `RunExpiredError` instead of handing back a placeholder.
 *
 * A purged payload is replaced with the expired stub `{ expiredAt }`, which
 * the CLI and web UI render as `<data expired>`. A field that never held a
 * value stays empty.
 *
 * These functions are pure and idempotent: purging a purged entity changes
 * nothing, so a World can purge again after a late step write or a retried
 * terminal event without tracking what it already did.
 */

import {
  getEventDataRefFields,
  isTerminalWorkflowRunStatus,
  readRunRetention,
  RETENTION_ATTRIBUTE,
  type Hook,
  type Step,
  type WorkflowRun,
} from '@workflow/world';
import { debug } from './utils.js';

export interface ExpiredStub {
  expiredAt: string;
}

/** Whether a run has finished and asked for its user data to go now. */
export function purgesOnFinish(run: Pick<WorkflowRun, 'runId' | 'status' | 'attributes'>): boolean {
  if (!isTerminalWorkflowRunStatus(run.status)) return false;
  const retention = readRunRetention(run.attributes);
  if (retention.unsupported) {
    debug(
      `Keeping the data of run ${run.runId}: unsupported ${RETENTION_ATTRIBUTE} value ${JSON.stringify(retention.raw)}`
    );
  }
  return retention.mode === 'none';
}

function stubbed<T>(value: T, stub: ExpiredStub): T | ExpiredStub {
  return value === undefined ? value : stub;
}

/**
 * The run with its payloads replaced. Its `expiredAt` is the first purge's
 * time, so purging again keeps the stubs the earlier purge wrote.
 */
export function purgedRun(run: WorkflowRun, now: Date): { run: WorkflowRun; stub: ExpiredStub } {
  const expiredAt = run.expiredAt && run.expiredAt <= now ? run.expiredAt : now;
  const stub = { expiredAt: expiredAt.toISOString() };
  const purged = {
    ...run,
    input: stubbed(run.input, stub),
    output: stubbed(run.output, stub),
    error: stubbed(run.error, stub),
    dynamicWorkflowCode: undefined,
    expiredAt,
  } as WorkflowRun;
  if (run.startHook) {
    purged.startHook = { ...run.startHook, metadata: stubbed(run.startHook.metadata, stub) };
  }
  return { run: purged, stub };
}

export function purgedStep(step: Step, stub: ExpiredStub): Step {
  return {
    ...step,
    input: stubbed(step.input, stub),
    output: stubbed(step.output, stub),
    error: stubbed(step.error, stub),
  } as Step;
}

export function purgedHook(hook: Hook, stub: ExpiredStub): Hook {
  return { ...hook, metadata: stubbed(hook.metadata, stub) } as Hook;
}

/** An event's data with each payload field replaced. */
export function purgedEventData(
  eventType: string,
  eventData: Record<string, unknown> | undefined,
  stub: ExpiredStub
): Record<string, unknown> | undefined {
  if (!eventData || typeof eventData !== 'object') return eventData;
  const purged: Record<string, unknown> = { ...eventData };
  for (const field of getEventDataRefFields(eventType)) {
    if (purged[field] !== undefined) purged[field] = stub;
  }
  delete purged.dynamicWorkflowCode;
  delete purged.dynamicWorkflowCodeRef;
  const startHook = purged.startHook as Record<string, unknown> | undefined;
  if (startHook && typeof startHook === 'object' && startHook.metadata !== undefined) {
    purged.startHook = { ...startHook, metadata: stub };
  }
  return purged;
}
