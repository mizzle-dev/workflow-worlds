/**
 * MongoDB Queue Implementation
 *
 * - Persistent message storage
 * - Atomic idempotency via upsert
 * - Lock management with token verification
 * - Dual-mode watching (Change Streams + polling fallback)
 * - Graceful shutdown with in-flight tracking
 * - Exponential backoff with jitter
 * - Stuck message recovery
 */

import {
  WORKFLOW_FLOW_ROUTE,
  type MessageId,
  type Queue,
  type QueueOptions,
  type QueuePayload,
  type QueuePrefix,
  type ValidQueueName,
} from '@workflow/world';
import type { Collection, ChangeStream, MongoClient } from 'mongodb';
import { z } from 'zod';
import {
  QUEUE_AUTH_MAX_REFUSAL_RETRIES,
  QUEUE_AUTH_REFUSAL_RETRY_DELAY_MS,
  type QueueAuth,
  type QueueAuthConfig,
} from './queue-auth.js';
import {
  attemptOf,
  classifyMessage,
  dedupeMode,
  failureBackoffMs,
  interpretHandlerResult,
  normalizeHandlerTimeoutSeconds,
  parseTimeoutSecondsBody,
  type HandlerResult,
} from './spec9.js';
import { debug, parseQueueMessage, stringifyQueueMessage, generateUlid } from './utils.js';

const WORKFLOW_QUEUE_NAME = /^__(?:[a-z][a-z0-9]*_)?wkf_workflow_.+$/;

/**
 * The stored payload as the request body. Messages are stored as JSON text;
 * ones queued by earlier versions of this World were stored as bytes.
 */
function payloadText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (payload && typeof (payload as { value?: unknown }).value === 'function') {
    return Buffer.from((payload as { value: () => Uint8Array }).value()).toString('utf-8');
  }
  return Buffer.from(payload as Uint8Array).toString('utf-8');
}


// =============================================================================
// Configuration
// =============================================================================

/**
 * Configuration for the queue.
 */
export interface QueueConfig extends QueueAuthConfig {
  /**
   * Base URL for HTTP callbacks.
   * If not provided, uses WORKFLOW_SERVICE_URL environment variable.
   * Default: http://localhost:{PORT} (where PORT defaults to 3000)
   */
  baseUrl?: string;

  /**
   * Maximum concurrent message processing.
   * If not provided, uses WORKFLOW_CONCURRENCY environment variable.
   * Default: 20
   */
  concurrency?: number;

  /**
   * MongoDB connection string.
   * If not provided, uses WORKFLOW_MONGODB_URI environment variable.
   * Default: 'mongodb://localhost:27017'
   */
  mongoUrl?: string;

  /**
   * Database name to use.
   * If not provided, uses WORKFLOW_MONGODB_DATABASE_NAME environment variable.
   * Default: 'workflow'
   */
  databaseName?: string;

  /**
   * Optional MongoDB client instance.
   * If provided, mongoUrl will be ignored.
   */
  client?: MongoClient;

  /**
   * Polling interval in milliseconds.
   * Default: 100
   */
  pollIntervalMs?: number;

  /**
   * Lock duration in milliseconds.
   * Default: 300000 (5 minutes)
   */
  lockDurationMs?: number;

  /**
   * Maximum retries before marking as failed.
   * Default: 3
   */
  maxRetries?: number;

  /**
   * Shutdown timeout in milliseconds.
   * Default: 30000 (30 seconds)
   */
  shutdownTimeoutMs?: number;

  /**
   * Message retention in days (for completed/failed).
   * Default: 7
   */
  messageRetentionDays?: number;

  /**
   * Whether to use MongoDB Change Streams for queue notifications.
   * If false, queue processing uses polling only.
   * Default: true (falls back to polling if change streams unsupported)
   */
  useChangeStreams?: boolean;
}

// =============================================================================
// Constants & Defaults
// =============================================================================

const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_LOCK_DURATION_MS = 300_000; // 5 minutes
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000; // 30 seconds
const DEFAULT_MESSAGE_RETENTION_DAYS = 7;
const IDEMPOTENCY_TTL_MS = 60_000; // 1 minute for idempotency window
const STUCK_RECOVERY_INTERVAL_MS = 60_000; // Check for stuck messages every minute
const GATE_LEASE_MS = 30_000;
const GATE_RENEW_INTERVAL_MS = 10_000;
const GATE_HELD_RETRY_DELAY_MS = 250;

// =============================================================================
// Types
// =============================================================================

/**
 * Message status
 */
type MessageStatus = 'pending' | 'processing' | 'completed' | 'failed';

/**
 * Persisted queue message
 */
interface QueuedMessage {
  messageId: MessageId;
  queueName: ValidQueueName;
  payload: string;
  status: MessageStatus;
  attempt: number;
  deliveryCount?: number;
  handoffs?: number;
  failures?: number;
  authRefusals?: number;
  maxRetries: number;
  createdAt: Date;
  updatedAt: Date;
  scheduledFor: Date;
  lockedUntil?: Date;
  lockToken?: string;
  idempotencyKey?: string;
  liveKey?: string;
  gateRunId?: string;
  lastError?: {
    message: string;
    status?: number;
    timestamp: Date;
  };
}

/**
 * Per-run orchestrator gate lease document. The delivery holding it is named
 * by its message lock token: a message whose lock expired and was claimed
 * again is a different delivery, and waits for the lease like any other.
 */
interface RunGateDocument {
  _id: string;
  messageId: MessageId;
  lockToken: string;
  leaseUntil: Date;
}

/**
 * In-flight message tracking for graceful shutdown
 */
interface InflightContext {
  lockToken: string;
  abortController: AbortController;
  gateRunId?: string;
}

/**
 * Watcher interface for dual-mode message watching
 */
interface Watcher {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Queue state tracking
 */
interface QueueState {
  isRunning: boolean;
  isShuttingDown: boolean;
  inflightMessages: Map<string, InflightContext>;
  watcher: Watcher | null;
  recoveryInterval: ReturnType<typeof setInterval> | null;
  gateTimers: Set<ReturnType<typeof setInterval>>;
  shutdownController: AbortController | null;
}

// =============================================================================
// Utilities
// =============================================================================

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11000
  );
}

/**
 * Gets the base URL for HTTP callbacks.
 */
function getBaseUrl(configBaseUrl?: string): string {
  if (configBaseUrl) {
    return configBaseUrl;
  }
  if (process.env.WORKFLOW_SERVICE_URL) {
    return process.env.WORKFLOW_SERVICE_URL;
  }
  const port = process.env.PORT ?? '3000';
  return `http://localhost:${port}`;
}

/**
 * Sleep for a specified duration, respecting abort signal.
 */
async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timeout);
      reject(new Error('Aborted'));
    };
    const timeout = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Detect if Change Streams are supported (requires replica set).
 */
async function detectChangeStreamSupport(
  collection: Collection<QueuedMessage>
): Promise<boolean> {
  try {
    const stream = collection.watch([], { maxAwaitTimeMS: 1 });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        stream.close().catch(() => {});
        resolve();
      }, 100);
      stream.once('error', (err) => {
        clearTimeout(timeout);
        stream.close().catch(() => {});
        reject(err);
      });
    });
    return true;
  } catch {
    return false;
  }
}

// =============================================================================
// Queue Implementation
// =============================================================================

const QUEUE_AUTH_KEY_ID = 'queue-auth-key';

/**
 * The queue auth key every process on this database shares: the first
 * process to get here stores its candidate, and every one reads that back.
 */
export async function storeQueueAuthKey(
  client: MongoClient,
  databaseName: string,
  candidate: string
): Promise<string> {
  const keys = client.db(databaseName).collection<{ _id: string; key: string }>('queue_auth');
  try {
    const doc = await keys.findOneAndUpdate(
      { _id: QUEUE_AUTH_KEY_ID },
      { $setOnInsert: { key: candidate } },
      { upsert: true, returnDocument: 'after', maxTimeMS: 4_000 }
    );
    if (doc?.key) return doc.key;
  } catch (error) {
    const code = (error as { code?: number }).code;
    // Concurrent first-writer upserts or implicit collection creation races.
    if (code !== 11000 && code !== 48 && code !== 112) throw error;
  }
  return (
    await keys.findOne(
      { _id: QUEUE_AUTH_KEY_ID },
      { readPreference: 'primary', maxTimeMS: 4_000 }
    )
  )?.key as string;
}

/**
 * Creates the Queue implementation using MongoDB.
 */
export async function createQueue(config: QueueConfig, auth?: QueueAuth): Promise<{
  queue: Queue;
  client: MongoClient;
  start: () => Promise<void>;
  close: () => Promise<void>;
}> {

  // Resolve configuration
  const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const lockDurationMs = config.lockDurationMs ?? DEFAULT_LOCK_DURATION_MS;
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
  const shutdownTimeoutMs = config.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const messageRetentionDays = config.messageRetentionDays ?? DEFAULT_MESSAGE_RETENTION_DAYS;
  const useChangeStreams = config.useChangeStreams
    ?? (process.env.WORKFLOW_MONGODB_CHANGE_STREAMS !== undefined
      ? process.env.WORKFLOW_MONGODB_CHANGE_STREAMS === 'true'
      : true);

  // Get or create MongoDB client
  const { MongoClient } = await import('mongodb');
  const client = config.client ?? new MongoClient(
    config.mongoUrl ?? process.env.WORKFLOW_MONGODB_URI ?? 'mongodb://localhost:27017'
  );

  // Connect if we created the client
  if (!config.client) {
    await client.connect();
  }

  const db = client.db(
    config.databaseName ?? process.env.WORKFLOW_MONGODB_DATABASE_NAME ?? 'workflow'
  );
  const messagesCollection = db.collection<QueuedMessage>('queue_messages');
  const runGatesCollection = db.collection<RunGateDocument>('queue_run_gates');

  // Create indexes
  await Promise.all([
    // Unique message ID
    messagesCollection.createIndex({ messageId: 1 }, { unique: true }),

    // Polling: find pending messages scheduled for now or earlier
    messagesCollection.createIndex(
      { status: 1, scheduledFor: 1, createdAt: 1 }
    ),

    // Idempotency (spec <= 8): unique within TTL window (partial on non-null idempotencyKey)
    messagesCollection.createIndex(
      { idempotencyKey: 1 },
      {
        unique: true,
        partialFilterExpression: { idempotencyKey: { $type: 'string' } },
      }
    ),

    // Live-message deduplication (spec 9): unique while the first message is pending or processing
    messagesCollection.createIndex(
      { liveKey: 1 },
      {
        unique: true,
        partialFilterExpression: {
          status: { $in: ['pending', 'processing'] },
          liveKey: { $exists: true },
        },
      }
    ),

    // Recovery: find stuck processing messages with expired locks
    messagesCollection.createIndex(
      { status: 1, lockedUntil: 1 },
      { partialFilterExpression: { status: 'processing' } }
    ),

    // TTL: auto-delete completed/failed messages after retention period
    messagesCollection.createIndex(
      { updatedAt: 1 },
      {
        expireAfterSeconds: messageRetentionDays * 24 * 60 * 60,
        partialFilterExpression: { status: { $in: ['completed', 'failed'] } },
      }
    ),
  ]);

  // Concurrency control
  const maxConcurrency = config.concurrency
    ?? (process.env.WORKFLOW_CONCURRENCY
      ? parseInt(process.env.WORKFLOW_CONCURRENCY, 10)
      : 20);
  let currentConcurrency = 0;
  const waitQueue: Array<() => void> = [];

  async function acquireConcurrency(): Promise<void> {
    if (currentConcurrency < maxConcurrency) {
      currentConcurrency++;
      return;
    }
    return new Promise((resolve) => {
      waitQueue.push(resolve);
    });
  }

  function releaseConcurrency(): void {
    const next = waitQueue.shift();
    if (next) {
      next();
    } else {
      currentConcurrency--;
    }
  }

  // Queue state
  const state: QueueState = {
    isRunning: false,
    isShuttingDown: false,
    inflightMessages: new Map(),
    watcher: null,
    recoveryInterval: null,
    gateTimers: new Set(),
    shutdownController: null,
  };

  // =========================================================================
  // Per-Run Orchestrator Gate
  // =========================================================================

  async function acquireRunGate(
    runId: string,
    messageId: MessageId,
    lockToken: string
  ): Promise<boolean> {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + GATE_LEASE_MS);
    try {
      const result = await runGatesCollection.updateOne(
        { _id: runId, $or: [{ leaseUntil: { $lt: now } }, { lockToken }] },
        { $set: { messageId, lockToken, leaseUntil } },
        { upsert: true }
      );
      return result.matchedCount > 0 || result.upsertedCount > 0;
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        return false;
      }
      throw error;
    }
  }

  async function renewRunGate(runId: string, lockToken: string): Promise<void> {
    const leaseUntil = new Date(Date.now() + GATE_LEASE_MS);
    await runGatesCollection.updateOne({ _id: runId, lockToken }, { $set: { leaseUntil } });
  }

  async function releaseRunGate(runId: string, lockToken: string): Promise<void> {
    await runGatesCollection.deleteOne({ _id: runId, lockToken });
  }

  // =========================================================================
  // Lock Management
  // =========================================================================

  /**
   * Acquire lock on a message for processing.
   */
  async function acquireLock(messageId: MessageId): Promise<QueuedMessage | null> {
    const now = new Date();
    const lockToken = generateUlid();
    const lockedUntil = new Date(now.getTime() + lockDurationMs);

    const result = await messagesCollection.findOneAndUpdate(
      {
        messageId,
        status: 'pending',
        scheduledFor: { $lte: now },
      },
      {
        $set: {
          status: 'processing',
          lockToken,
          lockedUntil,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    );

    return result ?? null;
  }

  /**
   * Unlock a gated message back to pending when its run's gate is held,
   * without incrementing deliveryCount.
   */
  async function deferForGate(messageId: MessageId, lockToken: string): Promise<void> {
    const now = new Date();
    await messagesCollection.updateOne(
      { messageId, lockToken, status: 'processing' },
      {
        $set: {
          status: 'pending',
          scheduledFor: new Date(now.getTime() + GATE_HELD_RETRY_DELAY_MS),
          updatedAt: now,
        },
        $unset: { lockToken: '', lockedUntil: '' },
      }
    );
  }

  /**
   * Increments `deliveryCount` at delivery start (after gate admission).
   * A message the previous release stored has only `attempt`, the number of
   * its next delivery, so its counters start from the deliveries it made.
   */
  async function startDelivery(
    messageId: MessageId,
    lockToken: string
  ): Promise<QueuedMessage | null> {
    const earlierDeliveries = { $max: [{ $subtract: ['$attempt', 1] }, 0] };
    const result = await messagesCollection.findOneAndUpdate(
      { messageId, lockToken, status: 'processing' },
      [
        {
          $set: {
            deliveryCount: { $add: [{ $ifNull: ['$deliveryCount', earlierDeliveries] }, 1] },
            failures: { $ifNull: ['$failures', earlierDeliveries] },
            updatedAt: new Date(),
          },
        },
      ],
      { returnDocument: 'after' }
    );
    return result ?? null;
  }

  /**
   * Release lock on a message (for graceful shutdown).
   */
  async function releaseLock(messageId: MessageId, lockToken: string): Promise<void> {
    await messagesCollection.updateOne(
      { messageId, lockToken, status: 'processing' },
      {
        $set: {
          status: 'pending',
          updatedAt: new Date(),
        },
        $unset: { lockToken: '', lockedUntil: '' },
      }
    );
  }

  /**
   * Mark message as completed (verifying lock ownership).
   */
  async function completeMessage(messageId: MessageId, lockToken: string): Promise<boolean> {
    const now = new Date();
    const result = await messagesCollection.updateOne(
      {
        messageId,
        lockToken,
        status: 'processing',
        lockedUntil: { $gt: now },
      },
      {
        $set: { status: 'completed', updatedAt: now },
        $unset: { lockToken: '', lockedUntil: '', authRefusals: '' },
      }
    );
    return result.modifiedCount > 0;
  }

  /**
   * Mark message for retry with backoff or as failed.
   */
  async function failMessage(
    messageId: MessageId,
    lockToken: string,
    error: { message: string; status?: number },
    failures: number,
    backoff: number | 'give-up'
  ): Promise<void> {
    const now = new Date();

    if (backoff === 'give-up') {
      await messagesCollection.updateOne(
        { messageId, lockToken, status: 'processing' },
        {
          $set: {
            status: 'failed',
            failures,
            lastError: { ...error, timestamp: now },
            updatedAt: now,
          },
          $unset: { lockToken: '', lockedUntil: '', authRefusals: '' },
        }
      );
    } else {
      const scheduledFor = new Date(now.getTime() + backoff);

      await messagesCollection.updateOne(
        { messageId, lockToken, status: 'processing' },
        {
          $set: {
            status: 'pending',
            failures,
            scheduledFor,
            lastError: { ...error, timestamp: now },
            updatedAt: now,
          },
          $inc: { attempt: 1 },
          $unset: { lockToken: '', lockedUntil: '', authRefusals: '' },
        }
      );
    }
  }

  /**
   * Reschedule message after 503 with a delay (not counted as failure).
   */
  async function rescheduleMessage(
    messageId: MessageId,
    lockToken: string,
    delayMs: number
  ): Promise<void> {
    const now = new Date();
    const scheduledFor = new Date(now.getTime() + delayMs);

    await messagesCollection.updateOne(
      { messageId, lockToken, status: 'processing' },
      {
        $set: {
          status: 'pending',
          scheduledFor,
          updatedAt: now,
        },
        $unset: { lockToken: '', lockedUntil: '', authRefusals: '' },
      }
    );
  }

  async function rescheduleAuthRefusal(
    messageId: MessageId,
    lockToken: string,
    delayMs: number,
    authRefusals: number
  ): Promise<void> {
    const now = new Date();
    const scheduledFor = new Date(now.getTime() + delayMs);

    await messagesCollection.updateOne(
      { messageId, lockToken, status: 'processing' },
      {
        $set: {
          status: 'pending',
          scheduledFor,
          authRefusals,
          updatedAt: now,
        },
        $unset: { lockToken: '', lockedUntil: '' },
      }
    );
  }

  // =========================================================================
  // Message Processing
  // =========================================================================

  /**
   * Process a single locked message.
   */
  async function processMessage(msg: QueuedMessage, lockToken: string): Promise<void> {
    const abortController = new AbortController();
    const rawBody = payloadText(msg.payload);
    const cls = classifyMessage(parseQueueMessage(rawBody));
    const gateRunId = msg.gateRunId ?? (cls.kind === 'orchestrator9' ? cls.runId : undefined);

    // Track in-flight
    state.inflightMessages.set(msg.messageId, { lockToken, abortController, gateRunId });

    let gateAcquired = false;
    let gateRenewTimer: ReturnType<typeof setInterval> | null = null;

    try {
      if (gateRunId !== undefined) {
        gateAcquired = await acquireRunGate(gateRunId, msg.messageId, lockToken);
        if (!gateAcquired) {
          await deferForGate(msg.messageId, lockToken);
          return;
        }
        gateRenewTimer = setInterval(() => {
          renewRunGate(gateRunId, lockToken).catch((err) => {
            debug('Gate lease renewal error:', err);
          });
        }, GATE_RENEW_INTERVAL_MS);
        state.gateTimers.add(gateRenewTimer);
      }

      while (!state.isShuttingDown) {
        const current = await startDelivery(msg.messageId, lockToken);
        if (!current) {
          debug('Lock lost before delivery:', msg.messageId);
          return;
        }

        const deliveryCount = current.deliveryCount ?? 1;
        const handoffs = current.handoffs ?? 0;
        const attempt = attemptOf({ deliveryCount, handoffs });

        let handlerResult: HandlerResult;
        let authRefused = false;
        let failureError: { message: string; status?: number } = { message: 'Handler failed' };

        try {
          const response = await fetch(
            `${getBaseUrl(config.baseUrl)}${WORKFLOW_FLOW_ROUTE}`,
            {
              method: 'POST',
              redirect: 'error',
              headers: {
                'content-type': 'application/json',
                'x-vqs-queue-name': current.queueName,
                'x-vqs-message-id': current.messageId,
                'x-vqs-message-attempt': String(attempt),
                'x-vqs-message-delivery-count': String(deliveryCount),
                ...(await auth?.headers()),
              },
              body: rawBody,
              signal: abortController.signal,
            }
          );
          authRefused = (await auth?.onResponse(response)) ?? false;

          if (response.ok) {
            handlerResult = { ok: true };
          } else {
            const text = await response.text();
            if (response.status === 503) {
              const timeoutSeconds = parseTimeoutSecondsBody(text);
              if (timeoutSeconds !== undefined) {
                handlerResult = { ok: true, timeoutSeconds };
              } else {
                handlerResult = { ok: false };
                failureError = { message: text, status: response.status };
              }
            } else {
              handlerResult = { ok: false };
              failureError = { message: text, status: response.status };
            }
          }
        } catch (err: any) {
          if (err?.name === 'AbortError' || state.isShuttingDown) {
            await releaseLock(current.messageId, lockToken);
            return;
          }
          handlerResult = { ok: false };
          failureError = { message: err?.message || 'Network error' };
          debug('Network error:', err);
        }

        const outcome = interpretHandlerResult(cls, handlerResult);

        if (outcome.kind === 'ack') {
          const success = await completeMessage(current.messageId, lockToken);
          if (!success) {
            debug('Lock lost during completion:', current.messageId);
          }
          return;
        }

        if (outcome.kind === 'handoff') {
          const now = new Date();
          if (state.isShuttingDown) {
            await messagesCollection.updateOne(
              { messageId: current.messageId, lockToken, status: 'processing' },
              {
                $inc: { handoffs: 1 },
                $set: { status: 'pending', scheduledFor: now, updatedAt: now },
                $unset: { lockToken: '', lockedUntil: '', authRefusals: '' },
              }
            );
            return;
          }
          await messagesCollection.updateOne(
            { messageId: current.messageId, lockToken, status: 'processing' },
            {
              $inc: { handoffs: 1 },
              $set: { lockedUntil: new Date(now.getTime() + lockDurationMs), updatedAt: now },
              $unset: { authRefusals: '' },
            }
          );
          if (gateRunId !== undefined) {
            await renewRunGate(gateRunId, lockToken).catch(() => {});
          }
          continue;
        }

        if (outcome.kind === 'redeliver') {
          await rescheduleMessage(current.messageId, lockToken, outcome.delayMs);
          return;
        }

        if (authRefused) {
          const refusals = (current.authRefusals ?? 0) + 1;
          if (refusals >= QUEUE_AUTH_MAX_REFUSAL_RETRIES) {
            await failMessage(
              current.messageId,
              lockToken,
              failureError,
              current.failures ?? 0,
              'give-up'
            );
            debug('Max queue auth refusal retries reached for:', {
              messageId: current.messageId,
              queueName: current.queueName,
              refusals,
            });
            return;
          }
          await rescheduleAuthRefusal(
            current.messageId,
            lockToken,
            QUEUE_AUTH_REFUSAL_RETRY_DELAY_MS,
            refusals
          );
          return;
        }

        const nextFailures = (current.failures ?? 0) + 1;
        const backoff = failureBackoffMs(cls, nextFailures, current.maxRetries ?? maxRetries);
        await failMessage(current.messageId, lockToken, failureError, nextFailures, backoff);
        debug('Message processing failed:', {
          messageId: current.messageId,
          queueName: current.queueName,
          status: failureError.status,
          attempt,
          deliveryCount,
        });
        return;
      }

      // Shutdown began between iterations; release lock back to pending.
      await releaseLock(msg.messageId, lockToken);
    } finally {
      if (gateRenewTimer) {
        clearInterval(gateRenewTimer);
        state.gateTimers.delete(gateRenewTimer);
      }
      if (gateRunId !== undefined && gateAcquired) {
        await releaseRunGate(gateRunId, lockToken).catch((err) => {
          debug('Gate release error:', err);
        });
      }
      state.inflightMessages.delete(msg.messageId);
      releaseConcurrency();
    }
  }

  // =========================================================================
  // Stuck Message Recovery
  // =========================================================================

  /**
   * Recover messages with expired locks.
   */
  async function recoverStuckMessages(): Promise<void> {
    const now = new Date();
    const result = await messagesCollection.updateMany(
      {
        status: 'processing',
        lockedUntil: { $lt: now },
      },
      {
        $set: {
          status: 'pending',
          updatedAt: now,
        },
        $unset: { lockToken: '', lockedUntil: '' },
      }
    );

    if (result.modifiedCount > 0) {
      debug(`Recovered ${result.modifiedCount} stuck messages`);
    }
  }

  // =========================================================================
  // Watchers
  // =========================================================================

  /**
   * Create polling-based watcher.
   */
  function createPollingWatcher(): Watcher {
    let running = false;

    return {
      async start() {
        running = true;
        debug('Starting polling watcher');

        while (running && !state.isShuttingDown) {
          let dispatched = false;
          try {
            const now = new Date();

            // Find next pending message
            const msg = await messagesCollection.findOne(
              {
                status: 'pending',
                scheduledFor: { $lte: now },
              },
              { sort: { scheduledFor: 1, createdAt: 1 } }
            );

            if (msg) {
              const locked = await acquireLock(msg.messageId);
              if (locked && locked.lockToken) {
                await acquireConcurrency();
                dispatched = true;
                processMessage(locked, locked.lockToken).catch((err) => {
                  debug('Error processing message:', err);
                });
              }
            }
          } catch (err) {
            debug('Poll error:', err);
          }

          if (dispatched) continue;

          // Wait before next poll
          try {
            await sleep(pollIntervalMs, state.shutdownController?.signal);
          } catch {
            // Interrupted - check loop condition
          }
        }
      },

      async stop() {
        running = false;
      },
    };
  }

  /**
   * Create Change Stream-based watcher with polling fallback for scheduled messages.
   */
  function createChangeStreamWatcher(): Watcher {
    let stream: ChangeStream | null = null;
    let pollingForScheduled = false;

    return {
      async start() {
        debug('Starting Change Stream watcher');

        // Watch for new pending messages or status changes to pending
        stream = messagesCollection.watch(
          [
            {
              $match: {
                $or: [
                  { operationType: 'insert', 'fullDocument.status': 'pending' },
                  {
                    operationType: 'update',
                    'updateDescription.updatedFields.status': 'pending',
                  },
                ],
              },
            },
          ],
          { fullDocument: 'updateLookup' }
        );

        // Start polling for scheduled messages (handles scheduledFor time passing)
        pollingForScheduled = true;
        (async () => {
          while (pollingForScheduled && !state.isShuttingDown) {
            let dispatched = false;
            try {
              const now = new Date();
              const msg = await messagesCollection.findOne(
                {
                  status: 'pending',
                  scheduledFor: { $lte: now },
                },
                { sort: { scheduledFor: 1, createdAt: 1 } }
              );

              if (msg) {
                const locked = await acquireLock(msg.messageId);
                if (locked && locked.lockToken) {
                  await acquireConcurrency();
                  dispatched = true;
                  processMessage(locked, locked.lockToken).catch((err) => {
                    debug('Error processing message:', err);
                  });
                }
              }
            } catch (err) {
              debug('Scheduled poll error:', err);
            }

            if (dispatched) continue;

            await sleep(pollIntervalMs, state.shutdownController?.signal).catch(() => {});
          }
        })();

        // Process change stream events
        for await (const change of stream) {
          if (state.isShuttingDown) break;

          const doc = (change as any).fullDocument as QueuedMessage | undefined;
          if (!doc || doc.status !== 'pending') continue;

          // Check if scheduled for now
          const now = new Date();
          if (doc.scheduledFor <= now) {
            const locked = await acquireLock(doc.messageId);
            if (locked && locked.lockToken) {
              await acquireConcurrency();
              processMessage(locked, locked.lockToken).catch((err) => {
                debug('Error processing message:', err);
              });
            }
          }
        }
      },

      async stop() {
        pollingForScheduled = false;
        await stream?.close();
        stream = null;
      },
    };
  }

  /**
   * Create the appropriate watcher based on MongoDB capabilities.
   */
  async function createWatcher(): Promise<Watcher> {
    if (!useChangeStreams) {
      debug('Change Streams disabled via config/env - using polling mode');
      return createPollingWatcher();
    }

    const supportsChangeStreams = await detectChangeStreamSupport(messagesCollection);

    if (supportsChangeStreams) {
      debug('Change Streams supported - using hybrid mode');
      return createChangeStreamWatcher();
    }

    debug('Change Streams not supported - using polling mode');
    return createPollingWatcher();
  }

  // =========================================================================
  // Queue Interface
  // =========================================================================

  const queue: Queue = {
    async getDeploymentId(): Promise<string> {
      return process.env.DEPLOYMENT_ID ?? 'dpl_mongodb';
    },

    async queue(
      queueName: ValidQueueName,
      message: QueuePayload,
      opts?: QueueOptions
    ): Promise<{ messageId: MessageId }> {
      // Validate queue type
      if (!WORKFLOW_QUEUE_NAME.test(queueName)) {
        throw new Error(`Unknown queue prefix in: ${queueName}`);
      }

      const now = new Date();
      const messageId = `msg_${generateUlid()}` as MessageId;
      const serialized = stringifyQueueMessage(message);
      const cls = classifyMessage(message);
      const mode = dedupeMode(cls, opts?.idempotencyKey);
      const gateRunId = cls.kind === 'orchestrator9' ? cls.runId : undefined;
      // A wait continuation is an ordinary message delivered after a delay.
      const scheduledFor =
        opts?.delaySeconds && opts.delaySeconds > 0
          ? new Date(now.getTime() + opts.delaySeconds * 1000)
          : now;

      const baseDoc: QueuedMessage = {
        messageId,
        queueName,
        payload: serialized,
        status: 'pending',
        attempt: 1,
        deliveryCount: 0,
        handoffs: 0,
        failures: 0,
        maxRetries,
        createdAt: now,
        updatedAt: now,
        scheduledFor,
        ...(gateRunId !== undefined ? { gateRunId } : {}),
      };

      // Spec 9 keyed sends: dedupe while the first message is live (pending or processing)
      if (mode === 'while-live') {
        const liveKey = opts!.idempotencyKey!;
        for (let insertAttempt = 0; insertAttempt < 2; insertAttempt++) {
          try {
            await messagesCollection.insertOne({ ...baseDoc, liveKey });
            return { messageId };
          } catch (error) {
            if (isDuplicateKeyError(error)) {
              const existing = await messagesCollection.findOne({
                liveKey,
                status: { $in: ['pending', 'processing'] },
              });
              if (existing) {
                return { messageId: existing.messageId };
              }
              continue;
            }
            throw error;
          }
        }
      }

      // Spec <= 8 keyed sends: atomic upsert for TTL idempotency
      if (mode === 'ttl-5s') {
        const idempotencyKey = opts!.idempotencyKey!;
        const idempotencyCutoff = new Date(now.getTime() - IDEMPOTENCY_TTL_MS);

        try {
          const { updatedAt: _updatedAt, ...insertFields } = baseDoc;
          const result = await messagesCollection.findOneAndUpdate(
            {
              idempotencyKey,
              createdAt: { $gt: idempotencyCutoff },
            },
            {
              $setOnInsert: {
                ...insertFields,
                idempotencyKey,
              },
              $set: { updatedAt: now },
            },
            { upsert: true, returnDocument: 'after' }
          );

          if (result) {
            return { messageId: result.messageId };
          }
        } catch (error) {
          // Duplicate key on idempotencyKey - find existing
          if (isDuplicateKeyError(error)) {
            const existing = await messagesCollection.findOne({ idempotencyKey });
            if (existing) {
              return { messageId: existing.messageId };
            }
          }
          throw error;
        }
      }

      // No idempotency key - simple insert
      await messagesCollection.insertOne(baseDoc);

      return { messageId };
    },

    createQueueHandler(
      prefix: QueuePrefix,
      handler: (
        message: unknown,
        meta: {
          attempt: number;
          deliveryCount?: number;
          queueName: ValidQueueName;
          messageId: MessageId;
        }
      ) => Promise<unknown>
    ): (req: Request) => Promise<Response> {
      const HeaderParser = z.object({
        'x-vqs-queue-name': z.string(),
        'x-vqs-message-id': z.string(),
        'x-vqs-message-attempt': z.coerce.number(),
        'x-vqs-message-delivery-count': z.coerce.number().int().positive().optional(),
      });

      return async (req: Request): Promise<Response> => {
        const headers = HeaderParser.safeParse(Object.fromEntries(req.headers));

        if (!headers.success || !req.body) {
          return Response.json(
            {
              error: !req.body ? 'Missing request body' : 'Missing required headers',
            },
            { status: 400 }
          );
        }

        const queueName = headers.data['x-vqs-queue-name'] as ValidQueueName;
        const messageId = headers.data['x-vqs-message-id'] as MessageId;
        const attempt = headers.data['x-vqs-message-attempt'];
        const deliveryCount = headers.data['x-vqs-message-delivery-count'] ?? attempt;

        if (!queueName.startsWith(prefix)) {
          return Response.json({ error: 'Unhandled queue' }, { status: 400 });
        }

        const body = parseQueueMessage(await req.text());

        try {
          const result = await handler(body, {
            attempt,
            deliveryCount,
            queueName,
            messageId,
          });

          const timeoutSeconds = normalizeHandlerTimeoutSeconds(result);
          if (timeoutSeconds !== undefined) {
            return Response.json({ timeoutSeconds }, { status: 503 });
          }

          return Response.json({ ok: true });
        } catch (error) {
          debug('Handler error:', error);
          return Response.json(String(error), { status: 500 });
        }
      };
    },
  };

  // =========================================================================
  // Lifecycle
  // =========================================================================

  return {
    queue,
    client,

    async start(): Promise<void> {
      if (state.isRunning) {
        debug('Queue already running');
        return;
      }

      debug('Starting queue processing...');
      state.isRunning = true;
      state.isShuttingDown = false;
      state.shutdownController = new AbortController();

      // Recover any stuck messages first
      await recoverStuckMessages();

      // Start periodic recovery
      state.recoveryInterval = setInterval(() => {
        recoverStuckMessages().catch((err) => {
          debug('Recovery error:', err);
        });
      }, STUCK_RECOVERY_INTERVAL_MS);

      // Create and start watcher
      state.watcher = await createWatcher();
      state.watcher.start().catch((err) => {
        if (!state.isShuttingDown) {
          debug('Watcher error:', err);
        }
      });

      debug('Queue processing started');
    },

    async close(): Promise<void> {
      if (!state.isRunning) {
        return;
      }

      debug('Shutting down queue...');
      state.isShuttingDown = true;
      state.shutdownController?.abort();
      state.shutdownController = null;

      // Stop recovery interval
      if (state.recoveryInterval) {
        clearInterval(state.recoveryInterval);
        state.recoveryInterval = null;
      }

      // Stop watcher
      await state.watcher?.stop();
      state.watcher = null;

      // Wait for in-flight messages with timeout
      const deadline = Date.now() + shutdownTimeoutMs;
      while (state.inflightMessages.size > 0 && Date.now() < deadline) {
        debug(`Waiting for ${state.inflightMessages.size} in-flight messages...`);
        await sleep(100).catch(() => {});
      }

      // Clear any remaining gate renewal timers
      for (const timer of state.gateTimers) {
        clearInterval(timer);
      }
      state.gateTimers.clear();

      // Abort and release locks and gates for remaining messages
      for (const [messageId, ctx] of state.inflightMessages) {
        debug(`Force-releasing lock for: ${messageId}`);
        ctx.abortController.abort();
        await releaseLock(messageId as MessageId, ctx.lockToken).catch(() => {});
        if (ctx.gateRunId) {
          await releaseRunGate(ctx.gateRunId, ctx.lockToken).catch(() => {});
        }
      }
      state.inflightMessages.clear();

      state.isRunning = false;

      // Close client if we created it
      if (!config.client) {
        await client.close();
      }

      debug('Queue shutdown complete');
    },
  };
}
