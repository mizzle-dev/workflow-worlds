/**
 * Drizzle Schema Definitions for Turso World
 *
 * Defines all database tables using Drizzle ORM with CBOR columns
 * for type-preserving data storage.
 */

import {
  sqliteTable,
  text,
  integer,
  blob,
  index,
  uniqueIndex,
  customType,
  primaryKey,
  check,
} from 'drizzle-orm/sqlite-core';
import { encode, decode } from 'cbor-x';
import { sql } from 'drizzle-orm';
import type { HookClaimedFrom } from '@workflow/world';

/**
 * Custom CBOR column type for Drizzle.
 * Stores data as BLOB with automatic CBOR encoding/decoding.
 * CBOR preserves Date, undefined, Map, Set, BigInt, and null types automatically.
 */
function Cbor<T>() {
  return customType<{ data: T; driverData: Buffer }>({
    dataType: () => 'blob',
    fromDriver: (value): T => {
      // No data from database
      if (value === null || value === undefined) {
        return undefined as unknown as T;
      }
      // Empty buffer means undefined was stored
      const buf = value as Buffer;
      if (buf.length === 0) {
        return undefined as unknown as T;
      }
      // Decode CBOR - this preserves null, Date, etc.
      return decode(buf) as T;
    },
    toDriver: (value): Buffer => {
      // Only treat undefined as "no value" - null should be encoded
      if (value === undefined) {
        return Buffer.alloc(0);
      }
      // CBOR encodes null as a proper value (0xf6)
      return Buffer.from(encode(value));
    },
  });
}

// =============================================================================
// Workflow Runs
// =============================================================================

export const runs = sqliteTable(
  'workflow_runs',
  {
    runId: text('run_id').primaryKey(),
    deploymentId: text('deployment_id').notNull(),
    workflowName: text('workflow_name').notNull(),
    status: text('status').notNull().default('pending'),

    // CBOR columns for type-preserving storage
    input: Cbor<unknown[]>()('input'),
    output: Cbor<unknown>()('output'),
    error: Cbor<unknown>()('error'),
    errorCode: text('error_code'),
    executionContext: Cbor<Record<string, unknown>>()('execution_context'),
    attributes: Cbor<Record<string, string>>()('attributes'),
    specVersion: integer('spec_version'),
    // The start Hook echo (`{ token, hookId, tokenRetentionUntil? }`) of a run admitted with one.
    startHook: Cbor<unknown>()('start_hook'),

    // Timestamps as TEXT (ISO strings) - SQLite doesn't have native timestamp
    startedAt: text('started_at'),
    completedAt: text('completed_at'),
    expiredAt: text('expired_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_runs_status').on(table.status, table.runId),
    index('idx_runs_workflow').on(table.workflowName, table.runId),
    index('idx_runs_deployment').on(table.deploymentId, table.runId),
  ]
);

// =============================================================================
// Workflow Steps
// =============================================================================

export const steps = sqliteTable(
  'workflow_steps',
  {
    id: text('id').primaryKey(), // runId-stepId composite
    runId: text('run_id').notNull(),
    stepId: text('step_id').notNull(),
    stepName: text('step_name'),
    status: text('status').notNull().default('pending'),

    input: Cbor<unknown[]>()('input'),
    output: Cbor<unknown>()('output'),
    error: Cbor<unknown>()('error'),

    attempt: integer('attempt').default(0),
    retryAfter: text('retry_after'),
    specVersion: integer('spec_version'),
    startedAt: text('started_at'),
    completedAt: text('completed_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_steps_run').on(table.runId, table.id),
    index('idx_steps_step_id').on(table.stepId),
  ]
);

// =============================================================================
// Workflow Events
// =============================================================================

// Event IDs are positions in their run's log (`evnt_` + a zero-padded slot),
// so they are only unique within a run: the primary key is (run_id, event_id).
// The partial unique index makes a second creation of the same step, hook or
// wait fail at the insert, whichever path the creation took. It only covers
// rows written since `spec_version` was recorded per event, because logs
// written before then were never deduplicated.
export const events = sqliteTable(
  'workflow_events',
  {
    runId: text('run_id').notNull(),
    eventId: text('event_id').notNull(),
    stepId: text('step_id'),
    eventType: text('type').notNull(),
    correlationId: text('correlation_id'),

    // Full event payload as CBOR (preserves Date in eventData.resumeAt)
    payload: Cbor<Record<string, unknown>>()('payload'),
    specVersion: integer('spec_version'),
    seqInBand: integer('seq_in_band'),

    createdAt: text('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.eventId] }),
    index('idx_events_correlation').on(
      table.runId,
      table.correlationId,
      table.eventId
    ),
    // One hook_created per hook ID, also after a disposal deletes the hook's
    // row. Steps and waits need no index: their own tables refuse a second
    // creation on a spec <= 8 run, and a spec 9 run may repeat their events.
    // An index cannot read the run's spec version, only each event's stamp.
    uniqueIndex('idx_events_entity_creation')
      .on(table.runId, table.correlationId, table.eventType)
      .where(
        sql`${table.eventType} = 'hook_created' AND ${table.specVersion} IS NOT NULL`
      ),
  ]
);

// =============================================================================
// Fence Tripwire
// =============================================================================

// Never holds a row. Fenced write batches prepend an INSERT into this table
// when the run's in-band count differs from expected; the CHECK aborts and
// rolls back the whole batch.
export const fenceTripwire = sqliteTable(
  'workflow_fence_tripwire',
  {
    refused: integer('refused').notNull(),
  },
  (table) => [check('in_band_superseded', sql`${table.refused} = 0`)]
);

// =============================================================================
// Rate Limits
// =============================================================================

// One row per `experimental_rateLimit()` key, shared by every run: `tat_us` is
// the key's next free slot, in microseconds.
export const rateLimits = sqliteTable('workflow_rate_limits', {
  key: text('key').primaryKey(),
  tatUs: integer('tat_us').notNull(),
});

// Never holds a row. A reservation's batch inserts into it when the key no
// longer holds the `tat_us` the reservation was decided from; the CHECK aborts
// and rolls back the whole batch.
export const rateTripwire = sqliteTable(
  'workflow_rate_tripwire',
  {
    moved: integer('moved').notNull(),
  },
  (table) => [check('rate_tat_moved', sql`${table.moved} = 0`)]
);

// =============================================================================
// Workflow Hooks
// =============================================================================

export const hooks = sqliteTable(
  'workflow_hooks',
  {
    hookId: text('hook_id').primaryKey(),
    runId: text('run_id').notNull(),
    token: text('token').notNull(),
    displayName: text('display_name'),
    metadata: Cbor<unknown>()('metadata'),
    specVersion: integer('spec_version'),
    isWebhook: integer('is_webhook', { mode: 'boolean' }),
    isSystem: integer('is_system', { mode: 'boolean' }),
    tokenRetentionUntil: text('token_retention_until'),
    claimedFrom: Cbor<HookClaimedFrom>()('claimed_from'),
    // Set by the terminal sweep on a hook it retains; unset while the run is alive.
    releaseAt: text('release_at'),
    ownerId: text('owner_id').notNull(),
    projectId: text('project_id').notNull(),
    environment: text('environment').notNull(),
    receivedAt: text('received_at'),
    disposedAt: text('disposed_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_hooks_run').on(table.runId),
    uniqueIndex('idx_hooks_token').on(table.token),
  ]
);

// =============================================================================
// Start Hook Decisions
// =============================================================================

// The one decision per `start({ experimental_hook })` candidate run id, kept for
// both outcomes so the direct and the queued copy of a candidate collide on the
// primary key. Rows past `expires_at` are never read and are deleted in batches.
export const startHookDecisions = sqliteTable(
  'workflow_start_hook_decisions',
  {
    runId: text('run_id').primaryKey(),
    token: text('token').notNull(),
    outcome: text('outcome').notNull(),
    conflictingRunId: text('conflicting_run_id'),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [index('idx_start_hook_decisions_expires').on(table.expiresAt)]
);

// =============================================================================
// Workflow Waits
// =============================================================================

export const waits = sqliteTable(
  'workflow_waits',
  {
    runId: text('run_id').notNull(),
    waitId: text('wait_id').notNull(),
    status: text('status').notNull().default('waiting'),
    resumeAt: text('resume_at'),
    completedAt: text('completed_at'),
    specVersion: integer('spec_version'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.waitId] })]
);

// =============================================================================
// Queue Messages
// =============================================================================

// Note: Queue payload is stored as TEXT (JSON string) since it's used directly
// in HTTP body transmission. This avoids double-serialization overhead.
export const queueMessages = sqliteTable(
  'queue_messages',
  {
    messageId: text('message_id').primaryKey(),
    queueName: text('queue_name').notNull(),
    payload: text('payload').notNull(),
    idempotencyKey: text('idempotency_key'),
    status: text('status').default('pending'),
    lockToken: text('lock_token'),
    // Failed deliveries so far. Migration 0005 converted the next delivery's
    // number that the previous release kept here.
    attempt: integer('attempt').default(0),
    maxAttempts: integer('max_attempts').default(3),
    deliveryCount: integer('delivery_count').notNull().default(0),
    handoffs: integer('handoffs').notNull().default(0),
    authRefusals: integer('auth_refusals').notNull().default(0),
    gateRunId: text('gate_run_id'),
    leaseUntil: text('lease_until'),
    liveKey: text('live_key'),
    notBefore: text('not_before'),
    createdAt: text('created_at').notNull(),
    processedAt: text('processed_at'),
  },
  (table) => [
    index('idx_queue_pending').on(table.queueName, table.status, table.notBefore),
    index('idx_queue_gate').on(table.gateRunId, table.status),
    uniqueIndex('idx_queue_live_key')
      .on(table.liveKey)
      .where(
        sql`${table.liveKey} IS NOT NULL AND ${table.status} IN ('pending', 'processing')`
      ),
  ]
);

// =============================================================================
// Queue Auth
// =============================================================================

export const queueAuth = sqliteTable(
  'workflow_queue_auth',
  {
    id: integer('id').primaryKey(),
    key: text('key').notNull(),
  },
  (table) => [check('workflow_queue_auth_singleton', sql`${table.id} = 1`)]
);

// =============================================================================
// Stream Chunks
// =============================================================================

export const streamChunks = sqliteTable(
  'stream_chunks',
  {
    chunkId: text('chunk_id').primaryKey(),
    streamName: text('stream_name').notNull(),
    data: blob('data'),
    isEof: integer('is_eof').default(0),
    createdAt: text('created_at').notNull(),
  },
  (table) => [index('idx_chunks_stream').on(table.streamName, table.chunkId)]
);

// =============================================================================
// Run Spec Versions
// =============================================================================

// Legacy: spec versions now live on `workflow_runs.spec_version`. Kept so
// existing databases migrate; nothing reads or writes it.
export const runSpecVersions = sqliteTable('workflow_run_versions', {
  runId: text('run_id').primaryKey(),
  specVersion: integer('spec_version').notNull(),
});

// =============================================================================
// Stream to Run Mapping
// =============================================================================

export const streamRuns = sqliteTable(
  'stream_runs',
  {
    runId: text('run_id').notNull(),
    streamName: text('stream_name').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.streamName] }),
    index('idx_stream_runs_run').on(table.runId),
  ]
);
