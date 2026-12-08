/**
 * Hook Capability Tests for MongoDB World
 */

import { describe, expect, test } from 'vitest';
import { SPEC_VERSION_CURRENT } from '@workflow/world';
import { hookCapabilityTests } from '@workflow-worlds/testing';
import { createWorld, declaresInBandFence } from '../dist/index.js';
import { createStorage } from './setup.js';

const runForceClaimTests =
  !process.env.WORKFLOW_MONGODB_URI ||
  declaresInBandFence({}, process.env.WORKFLOW_MONGODB_URI);

const declaredCapabilities = runForceClaimTests
  ? ({
      hookRetention: { active: true },
      hookForceClaim: true,
      inBandFence: true,
    } as const)
  : ({ hookRetention: { active: true } } as const);

test('declares hookRetention, and hookForceClaim and atomicStartHook only on a replica set', () => {
  const { capabilities } = createWorld();
  expect(capabilities?.hookRetention).toEqual({ active: true });
  expect(Boolean(capabilities?.hookForceClaim)).toBe(runForceClaimTests);
  expect(Boolean(capabilities?.atomicStartHook)).toBe(runForceClaimTests);
});

hookCapabilityTests({ createStorage, capabilities: declaredCapabilities });

describe.runIf(!runForceClaimTests)('standalone MongoDB without hookForceClaim', () => {
  test('treats a forced hook_created as an ordinary create and leaves the victim alone', async () => {
    const { storage } = await createStorage();
    const token = `standalone-force-${Date.now()}`;

    const victim = await storage.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_CURRENT,
      eventData: { deploymentId: 'test-deployment', workflowName: 'standalone-victim', input: [] },
    });
    const victimRunId = victim.run!.runId;
    await storage.events.create(victimRunId, {
      eventType: 'run_started',
      specVersion: SPEC_VERSION_CURRENT,
    });
    const victimHookId = `whook_victim_${Date.now()}`;
    await storage.events.create(victimRunId, {
      eventType: 'hook_created',
      specVersion: SPEC_VERSION_CURRENT,
      correlationId: victimHookId,
      eventData: { token },
    });

    const claimer = await storage.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_CURRENT,
      eventData: { deploymentId: 'test-deployment', workflowName: 'standalone-claimer', input: [] },
    });
    const claimerRunId = claimer.run!.runId;
    await storage.events.create(claimerRunId, {
      eventType: 'run_started',
      specVersion: SPEC_VERSION_CURRENT,
    });
    const result = await storage.events.create(claimerRunId, {
      eventType: 'hook_created',
      specVersion: SPEC_VERSION_CURRENT,
      correlationId: `whook_claimer_${Date.now()}`,
      eventData: { token, force: true },
    });

    expect(result.event?.eventType).toBe('hook_conflict');
    expect((await storage.hooks.getByToken(token)).hookId).toBe(victimHookId);
  });
});
