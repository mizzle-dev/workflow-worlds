/**
 * Extended Testing Utilities for Workflow Worlds
 *
 * This package provides supplementary test suites that complement
 * the @workflow/world-testing package. These tests focus on:
 *
 * - **Serialization**: Date preservation, complex nested data, undefined vs null
 * - **Queue**: resumeAt dates, payload preservation, idempotency
 * - **Hook Cleanup**: Token reuse after workflow completion
 * - **Streamer**: Binary data, named streams, null bytes
 * - **Event Sourcing**: Workflow 5 contract guards, resolveData='none', legacy/future compatibility
 * - **Slot Identity**: dense positional event IDs, concurrent appends, bump-and-report, lazy step start
 * - **Retention**: `$retention: '0'` purges a finished run's payloads, steps, events, hooks and streams
 * - **Rate limits**: spec 10 `rate_created` / `rate_acquired` decisions, refusals and racing reservations
 * - **Hook Capabilities**: hookRetention and hookForceClaim, for the capabilities a World declares
 *
 * ## Usage
 *
 * ```typescript
 * import { serializationTests, queueTests, hookCleanupTests, streamerTests } from '@workflow-worlds/testing';
 *
 * // In your test file:
 * serializationTests({
 *   createStorage: async () => {
 *     const { storage } = await createStorage({ ... });
 *     return { storage };
 *   },
 * });
 *
 * queueTests({
 *   createQueue: async () => {
 *     const { queue } = await createQueue({ ... });
 *     return { queue };
 *   },
 * });
 * ```
 */

export { serializationTests } from './serialization.js';
export type { SerializationTestOptions } from './serialization.js';

export { queueTests } from './queue.js';
export type { QueueTestOptions } from './queue.js';

export { hookCleanupTests } from './hooks.js';
export type { HookTestOptions } from './hooks.js';

export { streamerTests } from './streamer.js';
export type { StreamerTestOptions } from './streamer.js';

export { outputPreservationTests } from './output-preservation.js';
export type { OutputPreservationTestOptions } from './output-preservation.js';

export { eventSourcingTests } from './event-sourcing.js';
export type { EventSourcingTestOptions } from './event-sourcing.js';

export { slotIdentityTests } from './slot-identity.js';
export type { SlotIdentityTestOptions } from './slot-identity.js';

export { queueAuthTests } from './queue-auth.js';
export type { QueueAuthTestOptions } from './queue-auth.js';

export {
  fenceFirstTests,
  spec9EventRulesTests,
  snapshotOrderTests,
  spec9QueueTests,
} from './spec9.js';
export type { Spec9StorageTestOptions, Spec9QueueTestOptions } from './spec9.js';

export { retentionTests } from './retention.js';
export type { RetentionTestOptions } from './retention.js';

export { rateLimitTests } from './rate-limits.js';
export type { RateLimitTestOptions } from './rate-limits.js';

export { hookCapabilityTests } from './hook-capabilities.js';
export type { HookCapabilityTestOptions } from './hook-capabilities.js';
export { atomicStartHookTests } from './atomic-start-hook.js';
export type { AtomicStartHookTestOptions } from './atomic-start-hook.js';
