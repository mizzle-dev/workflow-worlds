/**
 * Standalone MongoDB capability declaration, fail-closed refusal,
 * and spec 8 compatibility tests.
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { Admin, MongoClient } from 'mongodb';
import {
  HookNotFoundError,
  START_HOOK_ADMISSION_DISABLED,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  IN_BAND_SEQ_AT_RUN_CREATION,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { ulid } from 'ulid';
import { createWorld, declaresInBandFence } from '../dist/index.js';
import { createStorage } from '../dist/storage.js';

async function isStandalone(uri: string): Promise<boolean> {
  const client = new MongoClient(uri);
  try {
    const hello = await client.db('admin').command({ hello: 1 });
    return !hello.setName && hello.msg !== 'isdbgrid';
  } finally {
    await client.close();
  }
}

describe('declaresInBandFence', () => {
  test('config.inBandFence takes precedence over env and URI', () => {
    expect(
      declaresInBandFence({ inBandFence: true }, 'mongodb://localhost:27017', {
        WORKFLOW_MONGODB_IN_BAND_FENCE: 'false',
      })
    ).toBe(true);

    expect(
      declaresInBandFence({ inBandFence: false }, 'mongodb+srv://cluster.example.net/wf', {
        WORKFLOW_MONGODB_IN_BAND_FENCE: 'true',
      })
    ).toBe(false);

    expect(
      declaresInBandFence({ inBandFence: false }, 'mongodb://host:27017/wf?replicaSet=rs0', {
        WORKFLOW_MONGODB_IN_BAND_FENCE: 'true',
      })
    ).toBe(false);
  });

  test('WORKFLOW_MONGODB_IN_BAND_FENCE takes precedence over URI inference', () => {
    expect(
      declaresInBandFence({}, 'mongodb://localhost:27017', {
        WORKFLOW_MONGODB_IN_BAND_FENCE: 'true',
      })
    ).toBe(true);

    expect(
      declaresInBandFence({}, 'mongodb://localhost:27017/?directConnection=true', {
        WORKFLOW_MONGODB_IN_BAND_FENCE: 'true',
      })
    ).toBe(true);

    expect(
      declaresInBandFence({}, 'mongodb+srv://cluster.example.net/wf', {
        WORKFLOW_MONGODB_IN_BAND_FENCE: 'false',
      })
    ).toBe(false);

    expect(
      declaresInBandFence({}, 'mongodb://host:27017/wf?replicaSet=rs0', {
        WORKFLOW_MONGODB_IN_BAND_FENCE: 'false',
      })
    ).toBe(false);

    expect(
      declaresInBandFence({}, 'mongodb+srv://cluster.example.net/wf', {
        WORKFLOW_MONGODB_IN_BAND_FENCE: '0',
      })
    ).toBe(false);
  });

  test('infers transactions from mongodb+srv:// and replicaSet= URI parameter', () => {
    const emptyEnv: NodeJS.ProcessEnv = {};

    expect(declaresInBandFence({}, 'mongodb+srv://cluster.example.net/workflow', emptyEnv)).toBe(
      true
    );
    expect(
      declaresInBandFence({}, 'mongodb://127.0.0.1:27017/workflow?replicaSet=rs0', emptyEnv)
    ).toBe(true);
    expect(
      declaresInBandFence(
        {},
        'mongodb://127.0.0.1:27017/workflow?authSource=admin&replicaSet=rs0',
        emptyEnv
      )
    ).toBe(true);

    expect(declaresInBandFence({}, 'mongodb://localhost:27017', emptyEnv)).toBe(false);
    expect(
      declaresInBandFence({}, 'mongodb://127.0.0.1:27017/workflow?directConnection=true', emptyEnv)
    ).toBe(false);
  });

  test('createWorld sets capabilities and specVersion consistently', () => {
    const prevFence = process.env.WORKFLOW_MONGODB_IN_BAND_FENCE;
    const prevSpec = process.env.WORKFLOW_SPEC_VERSION;
    delete process.env.WORKFLOW_MONGODB_IN_BAND_FENCE;
    delete process.env.WORKFLOW_SPEC_VERSION;

    try {
      const fenced = createWorld({ mongoUrl: 'mongodb://127.0.0.1:27017/wf?replicaSet=rs0' });
      expect(fenced.capabilities).toEqual({
        inBandFence: true,
        maxConcurrency: true,
        rateLimits: true,
        hookRetention: { active: true },
        hookForceClaim: true,
        atomicStartHook: { active: true },
      });
      expect(fenced.specVersion).toBe(SPEC_VERSION_RATE_LIMITS);

      const standalone = createWorld({ mongoUrl: 'mongodb://127.0.0.1:27017/wf' });
      expect(standalone.capabilities).toEqual({
        maxConcurrency: true,
        hookRetention: { active: true },
      });
      expect(standalone.specVersion).toBe(SPEC_VERSION_CURRENT);
    } finally {
      if (prevFence !== undefined) process.env.WORKFLOW_MONGODB_IN_BAND_FENCE = prevFence;
      if (prevSpec !== undefined) process.env.WORKFLOW_SPEC_VERSION = prevSpec;
    }
  });
});

describe('standalone fail-closed refusal and spec 8 compatibility', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('refuses spec 9 run_created and in-band writes when hello reports standalone, while spec 8 works', async () => {
    const uri = process.env.WORKFLOW_MONGODB_URI!;
    const dbName = `test-standalone-stub-${Date.now()}`;
    const client = new MongoClient(uri);
    await client.connect();

    try {
      const commandSpy = vi
        .spyOn(Admin.prototype, 'command')
        .mockResolvedValueOnce({ ok: 1, isWritablePrimary: true });

      const { storage } = await createStorage({
        client,
        databaseName: dbName,
        inBandFence: true,
      });
      expect(commandSpy).toHaveBeenCalledTimes(1);
      commandSpy.mockRestore();

      // Spec 9 run_created must fail closed with 500 and actionable guidance.
      const spec9Err = await storage.events
        .create(null, {
          eventType: 'run_created',
          specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          eventData: {
            deploymentId: 'dpl_standalone',
            workflowName: 'standalone-refusal',
            input: new Uint8Array([1]),
          },
        })
        .catch((err) => err);

      expect(WorkflowWorldError.is(spec9Err)).toBe(true);
      expect(spec9Err.status).toBe(500);
      expect(spec9Err.message).toMatch(/WORKFLOW_MONGODB_IN_BAND_FENCE/);
      expect(spec9Err.message).toMatch(/standalone/i);
      expect(spec9Err.message).toMatch(/replica set/i);
      expect(spec9Err.message).toMatch(/WORKFLOW_MONGODB_IN_BAND_FENCE=false/);

      // Spec 8 run_created and out-of-band writes still work on standalone.
      const created8 = await storage.events.create(null, {
        eventType: 'run_created',
        specVersion: SPEC_VERSION_CURRENT,
        eventData: {
          deploymentId: 'dpl_standalone',
          workflowName: 'standalone-spec8',
          input: new Uint8Array([2]),
        },
      });
      const runId = created8.run!.runId;

      const stepCreated = await storage.events.create(runId, {
        eventType: 'step_created',
        correlationId: `step_standalone_${Date.now()}`,
        specVersion: SPEC_VERSION_CURRENT,
        eventData: { stepName: 'work', input: new Uint8Array([3]) },
      });
      expect(stepCreated.event?.eventType).toBe('step_created');

      // In-band write on standalone must also fail closed with 500.
      const inBandErr = await storage.events
        .create(
          runId,
          {
            eventType: 'attr_set',
            specVersion: SPEC_VERSION_CURRENT,
            eventData: {
              changes: [{ key: 'k', value: 'v' }],
              writer: { type: 'workflow' },
            },
          },
          { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
        )
        .catch((err) => err);

      expect(WorkflowWorldError.is(inBandErr)).toBe(true);
      expect(inBandErr.status).toBe(500);
      expect(inBandErr.message).toMatch(/WORKFLOW_MONGODB_IN_BAND_FENCE/);
      expect(inBandErr.message).toMatch(/WORKFLOW_MONGODB_IN_BAND_FENCE=false/);

      // List omits snapshot on standalone.
      const page = await storage.events.list({ runId });
      expect(page.snapshot).toBeUndefined();
      expect(page.data).toHaveLength(2);
    } finally {
      await client.db(dbName).dropDatabase().catch(() => {});
      await client.close();
    }
  });

  test('refuses a start Hook with START_HOOK_ADMISSION_DISABLED when hello reports standalone, and writes nothing', async () => {
    const uri = process.env.WORKFLOW_MONGODB_URI!;
    const dbName = `test-standalone-start-hook-${Date.now()}`;
    const client = new MongoClient(uri);
    await client.connect();

    try {
      vi.spyOn(Admin.prototype, 'command').mockResolvedValueOnce({ ok: 1, isWritablePrimary: true });
      const { storage } = await createStorage({ client, databaseName: dbName, inBandFence: true });
      vi.restoreAllMocks();

      const token = `standalone-start-hook-${Date.now()}`;
      const eventData = {
        deploymentId: 'dpl_standalone',
        workflowName: 'standalone-start-hook',
        input: new Uint8Array([1]),
        startHook: { token },
      };
      for (const specVersion of [SPEC_VERSION_CURRENT, SPEC_VERSION_SINGLE_ORCHESTRATOR]) {
        const runId = `wrun_${ulid()}`;
        const refusals = [
          await storage.events
            .create(runId, { eventType: 'run_created', specVersion, eventData })
            .catch((err) => err),
          await storage.events
            .create(runId, { eventType: 'run_started', specVersion, eventData })
            .catch((err) => err),
        ];
        for (const err of refusals) {
          expect(WorkflowWorldError.is(err)).toBe(true);
          expect(err.code).toBe(START_HOOK_ADMISSION_DISABLED);
        }
        const missing = await storage.runs.get(runId).catch((err) => err);
        expect(WorkflowRunNotFoundError.is(missing)).toBe(true);
      }
      const hook = await storage.hooks.getByToken(token).catch((err) => err);
      expect(HookNotFoundError.is(hook)).toBe(true);
    } finally {
      await client.db(dbName).dropDatabase().catch(() => {});
      await client.close();
    }
  });

  test('real standalone mongod creates spec 8 runs by default and fails closed when inBandFence is forced', async (ctx) => {
    const uri = process.env.WORKFLOW_MONGODB_URI!;
    if (!(await isStandalone(uri))) {
      ctx.skip();
    }

    const dbName = `test-real-standalone-${Date.now()}`;
    const prevFence = process.env.WORKFLOW_MONGODB_IN_BAND_FENCE;
    const prevSpec = process.env.WORKFLOW_SPEC_VERSION;
    delete process.env.WORKFLOW_MONGODB_IN_BAND_FENCE;
    delete process.env.WORKFLOW_SPEC_VERSION;

    try {
      const defaultWorld = createWorld({ mongoUrl: uri, databaseName: dbName });
      expect(defaultWorld.capabilities).toEqual({
        maxConcurrency: true,
        hookRetention: { active: true },
      });
      expect(defaultWorld.specVersion).toBe(SPEC_VERSION_CURRENT);

      const created = await defaultWorld.events.create(null, {
        eventType: 'run_created',
        specVersion: defaultWorld.specVersion,
        eventData: {
          deploymentId: 'dpl_real_standalone',
          workflowName: 'real-standalone-spec8',
          input: new Uint8Array([1]),
        },
      });
      expect(created.run?.specVersion).toBe(SPEC_VERSION_CURRENT);
      const runId = created.run!.runId;

      await expect(
        defaultWorld.events.create(runId, {
          eventType: 'run_started',
          specVersion: SPEC_VERSION_CURRENT,
        })
      ).resolves.toBeDefined();

      // Forcing WORKFLOW_MONGODB_IN_BAND_FENCE=true on standalone fails closed.
      process.env.WORKFLOW_MONGODB_IN_BAND_FENCE = 'true';
      const forcedWorld = createWorld({ mongoUrl: uri, databaseName: dbName });
      expect(forcedWorld.capabilities).toEqual({
        inBandFence: true,
        maxConcurrency: true,
        rateLimits: true,
        hookRetention: { active: true },
        hookForceClaim: true,
        atomicStartHook: { active: true },
      });
      expect(forcedWorld.specVersion).toBe(SPEC_VERSION_RATE_LIMITS);

      const err = await forcedWorld.events
        .create(null, {
          eventType: 'run_created',
          specVersion: forcedWorld.specVersion,
          eventData: {
            deploymentId: 'dpl_real_standalone',
            workflowName: 'real-standalone-spec9',
            input: new Uint8Array([1]),
          },
        })
        .catch((e) => e);

      expect(WorkflowWorldError.is(err)).toBe(true);
      expect(err.status).toBe(500);
      expect(err.message).toMatch(/WORKFLOW_MONGODB_IN_BAND_FENCE/);

      const inBandErr = await forcedWorld.events
        .create(
          runId,
          {
            eventType: 'attr_set',
            specVersion: SPEC_VERSION_CURRENT,
            eventData: {
              changes: [{ key: 'k', value: 'v' }],
              writer: { type: 'workflow' },
            },
          },
          { inBand: true, expectedSeqInBand: IN_BAND_SEQ_AT_RUN_CREATION }
        )
        .catch((e) => e);

      expect(WorkflowWorldError.is(inBandErr)).toBe(true);
      expect(inBandErr.status).toBe(500);
    } finally {
      if (prevFence !== undefined) process.env.WORKFLOW_MONGODB_IN_BAND_FENCE = prevFence;
      else delete process.env.WORKFLOW_MONGODB_IN_BAND_FENCE;
      if (prevSpec !== undefined) process.env.WORKFLOW_SPEC_VERSION = prevSpec;
      else delete process.env.WORKFLOW_SPEC_VERSION;

      const cleanupClient = new MongoClient(uri);
      await cleanupClient.connect();
      await cleanupClient.db(dbName).dropDatabase().catch(() => {});
      await cleanupClient.close();
    }
  });
});
