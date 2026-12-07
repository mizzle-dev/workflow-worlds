/**
 * A refused step_started on a standalone server is undone by hand. The undo
 * must take back only its own delivery's change to the step.
 */

import { RunExpiredError } from '@workflow/errors';
import { SPEC_VERSION_CURRENT, type Storage } from '@workflow/world';
import { Collection, MongoClient } from 'mongodb';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { createStorage } from './setup.js';

async function isStandalone(): Promise<boolean> {
  const client = new MongoClient(process.env.WORKFLOW_MONGODB_URI!);
  try {
    const hello = await client.db('admin').command({ hello: 1 });
    return !hello.setName && hello.msg !== 'isdbgrid';
  } finally {
    await client.close();
  }
}

/**
 * Holds the next read of `stepId`'s document after it returns, until the
 * test calls `release`.
 */
function holdNextStepRead(stepId: string) {
  let reached!: () => void;
  let release!: () => void;
  const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
  const releasePromise = new Promise<void>((resolve) => (release = resolve));
  const findOne = Collection.prototype.findOne;
  let held = false;
  vi.spyOn(Collection.prototype, 'findOne').mockImplementation(async function (
    this: Collection,
    ...args: unknown[]
  ) {
    const result = await (findOne as (...a: unknown[]) => Promise<unknown>).apply(this, args);
    const filter = args[0] as { stepId?: string } | undefined;
    if (!held && this.collectionName === 'steps' && filter?.stepId === stepId) {
      held = true;
      reached();
      await releasePromise;
    }
    return result;
  } as typeof findOne);
  return { reached: reachedPromise, release };
}

describe('step_started undo on a standalone server', () => {
  let storage: Storage;
  let standalone = false;

  beforeAll(async () => {
    ({ storage } = await createStorage());
    standalone = await isStandalone();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function newStep() {
    const created = await storage.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_CURRENT,
      eventData: { deploymentId: 'test-deployment', workflowName: 'undo', input: [] },
    });
    const runId = created.run!.runId;
    const stepId = `wstep_undo-${Date.now()}`;
    await storage.events.create(runId, {
      eventType: 'step_created',
      specVersion: SPEC_VERSION_CURRENT,
      correlationId: stepId,
      eventData: { stepName: 'undo', input: [] },
    });
    const start = { eventType: 'step_started', specVersion: SPEC_VERSION_CURRENT, correlationId: stepId } as const;
    return { runId, stepId, start };
  }

  test('a refused delivery leaves the step as it found it', async (ctx) => {
    if (!standalone) ctx.skip();
    const { runId, stepId, start } = await newStep();
    const before = await storage.steps.get(runId, stepId);

    const hold = holdNextStepRead(stepId);
    const late = storage.events.create(runId, start);
    await hold.reached;
    await storage.events.create(runId, { eventType: 'run_cancelled', specVersion: SPEC_VERSION_CURRENT });
    hold.release();
    await expect(late).rejects.toSatisfy(RunExpiredError.is);

    const { updatedAt: _a, ...after } = await storage.steps.get(runId, stepId);
    const { updatedAt: _b, ...expected } = before;
    expect(after).toEqual(expected);
    expect(after).not.toHaveProperty('startedAt');
  });

  test('a refused delivery keeps another delivery’s start of the same step', async (ctx) => {
    if (!standalone) ctx.skip();
    const { runId, stepId, start } = await newStep();

    const hold = holdNextStepRead(stepId);
    const late = storage.events.create(runId, start);
    await hold.reached;

    const first = await storage.events.create(runId, start);
    expect(first.step).toMatchObject({ status: 'running', attempt: 1 });
    await storage.events.create(runId, { eventType: 'run_cancelled', specVersion: SPEC_VERSION_CURRENT });

    hold.release();
    await expect(late).rejects.toSatisfy(RunExpiredError.is);

    const step = await storage.steps.get(runId, stepId);
    expect(step).toMatchObject({ status: 'running', attempt: 1, startedAt: first.step!.startedAt });
  });
});
