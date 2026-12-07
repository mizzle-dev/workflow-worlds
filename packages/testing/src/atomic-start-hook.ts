/**
 * Atomic Start Hook Test Suite
 *
 * Runs `@workflow/world`'s own conformance for `capabilities.atomicStartHook`
 * (`start({ experimental_hook })`) against a World's storage, so every World
 * here is held to the contract upstream checks its own Worlds against. See
 * `start-hook.ts` in `@workflow/world` for the contract.
 *
 * Admission reads the candidate's age off `Date.now()`, so the 24h orphan
 * bound is crossed with a faked `Date`.
 */

import { beforeAll, vi } from 'vitest';
import type { Storage, WorldCapabilities } from '@workflow/world';
import {
  atomicStartHookConformance,
  type AtomicStartHookConformanceOptions,
} from '@workflow/world/test-support/atomic-start-hook-conformance.js';
import { ulid } from 'ulid';

export interface AtomicStartHookTestOptions {
  /** Describe-block name, usually the World's name. */
  name: string;
  /** Factory for the storage under test. Called once for the suite. */
  createStorage: () => Promise<{ storage: Storage }>;
  /**
   * Another storage over the same backing data, so racing writers come from
   * different instances, as the direct and queued copies of a start do. Omit
   * for a World that cannot have two instances over one store.
   */
  createSecondStorage?: () => Promise<{ storage: Storage }>;
  /** The capabilities the World under test declares. */
  capabilities: () => WorldCapabilities | undefined;
  /**
   * Whether the World compares hook retention against `Date.now()`, so the
   * faked clock crosses a retention. Omit for a World that compares it
   * against its database's clock, and give `passRetention` instead.
   */
  retentionReadsAdvanceClock?: boolean;
  passRetention?: AtomicStartHookConformanceOptions['passRetention'];
  concurrentCandidates?: number;
}

function advanceClock(ms: number): void {
  if (ms === 0) {
    vi.useRealTimers();
    return;
  }
  const target = Date.now() + ms;
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  vi.setSystemTime(target);
}

export function atomicStartHookTests(options: AtomicStartHookTestOptions): void {
  let storage: Storage;
  let second: Storage | undefined;

  beforeAll(async () => {
    storage = (await options.createStorage()).storage;
    second = options.createSecondStorage && (await options.createSecondStorage()).storage;
  });

  atomicStartHookConformance({
    name: options.name,
    storage: () => storage,
    secondEvents: () => second?.events ?? storage.events,
    capabilities: options.capabilities,
    // Not monotonic: a monotonic factory would keep a faked future time after
    // the clock is restored.
    newRunId: () => `wrun_${ulid()}`,
    concurrentCandidates: options.concurrentCandidates,
    advanceClock,
    retentionReadsAdvanceClock: options.retentionReadsAdvanceClock,
    passRetention: options.passRetention,
  });
}
