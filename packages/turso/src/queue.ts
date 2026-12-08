/**
 * Turso Queue Implementation
 *
 * Implements the Queue interface using Turso/libSQL for message persistence
 * and polling-based message processing, with spec 9 per-run orchestrator
 * serialization, lease-backed delivery counting, handoffs, backoff, and
 * live-message deduplication.
 *
 * Key behavior:
 * - queue() stores messages in the database
 * - start() begins polling and processing messages
 * - If start() is not called, messages are stored but not processed
 */

import type { Client, InValue } from '@libsql/client';
import {
  WORKFLOW_FLOW_ROUTE,
  type MessageId,
  type Queue,
  type QueueOptions,
  type QueuePayload,
  type QueuePrefix,
  type ValidQueueName,
} from '@workflow/world';
import { z } from 'zod';
import {
  QUEUE_AUTH_MAX_REFUSAL_RETRIES,
  QUEUE_AUTH_REFUSAL_RETRY_DELAY_MS,
  type QueueAuth,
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

const LEASE_DURATION_MS = 60_000;
const LEASE_RENEW_INTERVAL_MS = 20_000;

/**
 * Configuration for the queue.
 */
export interface QueueConfig {
  /**
   * Turso client instance.
   */
  client: Client;

  /** Authenticates the deliveries this queue sends. */
  auth?: QueueAuth;

  /**
   * Base URL for HTTP callbacks.
   * Default: http://localhost:3000
   */
  baseUrl?: string;

  /**
   * Maximum concurrent message processing.
   * Default: 20
   */
  concurrency?: number;

  /**
   * Idempotency TTL in milliseconds (spec <= 8 / unstamped keyed sends).
   * Default: 5000 (5 seconds)
   */
  idempotencyTtlMs?: number;

  /**
   * Maximum retry attempts for legacy (spec <= 8) messages.
   * Default: 3
   */
  maxRetries?: number;

  /**
   * Polling interval in milliseconds.
   * Default: 100
   */
  pollIntervalMs?: number;
}

/**
 * Gets the base URL for HTTP callbacks.
 */
function getBaseUrl(configBaseUrl?: string): string {
  if (configBaseUrl) {
    return configBaseUrl;
  }
  const serviceUrl = process.env.WORKFLOW_SERVICE_URL;
  if (serviceUrl) {
    return serviceUrl;
  }
  const port = process.env.PORT ?? '3000';
  return `http://localhost:${port}`;
}

/**
 * The queue auth key every process on this database shares: the first
 * process to get here stores its candidate, and every one reads that back.
 */
export async function storeQueueAuthKey(client: Client, candidate: string): Promise<string> {
  const [, , stored] = await client.batch(
    [
      'CREATE TABLE IF NOT EXISTS workflow_queue_auth (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL)',
      {
        sql: 'INSERT INTO workflow_queue_auth (id, key) VALUES (1, ?) ON CONFLICT (id) DO NOTHING',
        args: [candidate],
      },
      'SELECT key FROM workflow_queue_auth WHERE id = 1',
    ],
    'write'
  );
  return stored.rows[0]?.key as string;
}

/**
 * Creates the Queue implementation using Turso/libSQL.
 */
export function createQueue(config: QueueConfig): {
  queue: Queue;
  start: () => Promise<void>;
  close: () => Promise<void>;
} {
  const { client } = config;

  // Spec <= 8 / unstamped keyed sends: 5 s TTL dedupe in memory.
  const recentlyQueuedKeys = new Map<
    string,
    { messageId: MessageId; timestamp: number }
  >();
  const IDEMPOTENCY_TTL_MS = config.idempotencyTtlMs ?? 5000;
  const MAX_RETRIES = config.maxRetries ?? 3;
  const POLL_INTERVAL_MS = config.pollIntervalMs ?? 100;

  // Concurrency control
  const maxConcurrency = config.concurrency ?? 20;
  let currentConcurrency = 0;

  // Worker state
  let isRunning = false;
  let isShuttingDown = false;
  let pollTimeout: ReturnType<typeof setTimeout> | null = null;
  let repollRequested = false;
  const leaseIntervals = new Set<ReturnType<typeof setInterval>>();

  async function incrementAuthRefusals(messageId: MessageId): Promise<number> {
    const [, , result] = await client.batch(
      [
        'CREATE TABLE IF NOT EXISTS workflow_queue_auth_refusals (message_id TEXT PRIMARY KEY, refusals INTEGER NOT NULL)',
        {
          sql: 'INSERT INTO workflow_queue_auth_refusals (message_id, refusals) VALUES (?, 1) ON CONFLICT (message_id) DO UPDATE SET refusals = refusals + 1',
          args: [messageId],
        },
        {
          sql: 'SELECT refusals FROM workflow_queue_auth_refusals WHERE message_id = ?',
          args: [messageId],
        },
      ],
      'write'
    );
    return Number(result.rows[0]?.refusals ?? 1);
  }

  async function clearAuthRefusals(messageId: MessageId): Promise<void> {
    if (!config.auth) return;
    try {
      await client.execute({
        sql: 'DELETE FROM workflow_queue_auth_refusals WHERE message_id = ?',
        args: [messageId],
      });
    } catch {
      // Table does not exist until a delivery has been refused.
    }
  }

  function schedulePoll(delayMs: number): void {
    if (!isRunning || isShuttingDown) return;
    if (pollTimeout !== null) {
      clearTimeout(pollTimeout);
    }
    pollTimeout = setTimeout(() => {
      pollTimeout = null;
      void pollAndProcess();
    }, delayMs);
  }

  function kickPoll(): void {
    if (!isRunning || isShuttingDown) return;
    if (pollTimeout !== null) {
      schedulePoll(0);
    } else {
      repollRequested = true;
    }
  }

  /**
   * Process a single claimed message.
   */
  async function processMessage(
    messageId: MessageId,
    queueName: ValidQueueName,
    payload: string,
    failures: number,
    deliveryCount: number,
    handoffs: number
  ): Promise<void> {
    const cls = classifyMessage(parseQueueMessage(payload));
    const attempt = attemptOf({ deliveryCount, handoffs });

    const renewLease = setInterval(() => {
      if (isShuttingDown) return;
      const nextLease = new Date(Date.now() + LEASE_DURATION_MS).toISOString();
      void client
        .execute({
          sql: `UPDATE queue_messages
                SET lease_until = ?
                WHERE message_id = ? AND status = 'processing' AND delivery_count = ?`,
          args: [nextLease, messageId, deliveryCount],
        })
        .catch((err) => debug('Lease renewal error:', err));
    }, LEASE_RENEW_INTERVAL_MS);
    leaseIntervals.add(renewLease);

    let result: HandlerResult;
    let authRefused = false;
    try {
      const response = await fetch(
        `${getBaseUrl(config.baseUrl)}${WORKFLOW_FLOW_ROUTE}`,
        {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            'x-vqs-queue-name': queueName,
            'x-vqs-message-id': messageId,
            'x-vqs-message-attempt': String(attempt),
            'x-vqs-message-delivery-count': String(deliveryCount),
            ...(await config.auth?.headers()),
          },
          body: payload,
        }
      );
      authRefused = (await config.auth?.onResponse(response)) ?? false;

      if (response.ok) {
        result = { ok: true };
      } else {
        const text = await response.text();
        if (response.status === 503) {
          const timeoutSeconds = parseTimeoutSecondsBody(text);
          result =
            timeoutSeconds !== undefined ? { ok: true, timeoutSeconds } : { ok: false };
        } else {
          debug('Message processing failed:', {
            messageId,
            queueName,
            status: response.status,
            attempt,
            deliveryCount,
          });
          result = { ok: false };
        }
      }
    } catch (err) {
      debug('Network error:', err);
      result = { ok: false };
    } finally {
      clearInterval(renewLease);
      leaseIntervals.delete(renewLease);
    }

    const outcome = interpretHandlerResult(cls, result);

    if (outcome.kind === 'ack') {
      await clearAuthRefusals(messageId);
      await client.execute({
        sql: `UPDATE queue_messages
              SET status = 'completed', lease_until = NULL, processed_at = ?
              WHERE message_id = ? AND delivery_count = ?`,
        args: [new Date().toISOString(), messageId, deliveryCount],
      });
      return;
    }

    if (outcome.kind === 'handoff') {
      await clearAuthRefusals(messageId);
      await client.execute({
        sql: `UPDATE queue_messages
              SET status = 'pending', lease_until = NULL, not_before = ?, handoffs = handoffs + 1
              WHERE message_id = ? AND delivery_count = ?`,
        args: [new Date().toISOString(), messageId, deliveryCount],
      });
      return;
    }

    if (outcome.kind === 'redeliver') {
      await clearAuthRefusals(messageId);
      const notBefore = new Date(Date.now() + outcome.delayMs).toISOString();
      await client.execute({
        sql: `UPDATE queue_messages
              SET status = 'pending', lease_until = NULL, not_before = ?
              WHERE message_id = ? AND delivery_count = ?`,
        args: [notBefore, messageId, deliveryCount],
      });
      return;
    }

    if (authRefused) {
      const refusals = await incrementAuthRefusals(messageId);
      if (refusals >= QUEUE_AUTH_MAX_REFUSAL_RETRIES) {
        await clearAuthRefusals(messageId);
        await client.execute({
          sql: `UPDATE queue_messages
                SET status = 'failed', lease_until = NULL, processed_at = ?
                WHERE message_id = ? AND delivery_count = ?`,
          args: [new Date().toISOString(), messageId, deliveryCount],
        });
        debug('Max queue auth refusal retries reached for:', { messageId, queueName, refusals });
        return;
      }
      const notBefore = new Date(Date.now() + QUEUE_AUTH_REFUSAL_RETRY_DELAY_MS).toISOString();
      await client.execute({
        sql: `UPDATE queue_messages
              SET status = 'pending', lease_until = NULL, not_before = ?
              WHERE message_id = ? AND delivery_count = ?`,
        args: [notBefore, messageId, deliveryCount],
      });
      return;
    }

    await clearAuthRefusals(messageId);
    const nextFailures = failures + 1;
    const backoff = failureBackoffMs(cls, nextFailures, MAX_RETRIES);

    if (backoff === 'give-up') {
      await client.execute({
        sql: `UPDATE queue_messages
              SET status = 'failed', lease_until = NULL, processed_at = ?, attempt = ?
              WHERE message_id = ? AND delivery_count = ?`,
        args: [new Date().toISOString(), nextFailures, messageId, deliveryCount],
      });
      debug('Max retries reached for:', { messageId, queueName, failures: nextFailures });
      return;
    }

    const notBefore = new Date(Date.now() + backoff).toISOString();
    await client.execute({
      sql: `UPDATE queue_messages
            SET status = 'pending', lease_until = NULL, not_before = ?, attempt = ?
            WHERE message_id = ? AND delivery_count = ?`,
      args: [notBefore, nextFailures, messageId, deliveryCount],
    });
  }

  /**
   * Poll for and claim one ready message in a single atomic statement.
   * Enforces the per-run orchestrator gate and recovers expired leases.
   */
  async function pollAndProcess(): Promise<void> {
    if (!isRunning || isShuttingDown) {
      return;
    }
    repollRequested = false;

    if (currentConcurrency >= maxConcurrency) {
      schedulePoll(POLL_INTERVAL_MS);
      return;
    }

    let claimed = false;

    try {
      const nowMs = Date.now();
      const nowStr = new Date(nowMs).toISOString();
      const leaseUntil = new Date(nowMs + LEASE_DURATION_MS).toISOString();

      const result = await client.execute({
        sql: `UPDATE queue_messages
              SET status = 'processing',
                  delivery_count = delivery_count + 1,
                  lease_until = ?
              WHERE message_id = (
                SELECT m.message_id FROM queue_messages m
                WHERE (
                    (m.status = 'pending' AND (m.not_before IS NULL OR m.not_before <= ?))
                    OR (m.status = 'processing' AND m.lease_until IS NOT NULL AND m.lease_until < ?)
                  )
                  AND (
                    m.gate_run_id IS NULL
                    OR NOT EXISTS (
                      SELECT 1 FROM queue_messages p
                      WHERE p.gate_run_id = m.gate_run_id
                        AND p.message_id <> m.message_id
                        AND p.status = 'processing'
                        AND p.lease_until >= ?
                    )
                  )
                ORDER BY m.created_at ASC
                LIMIT 1
              )
              RETURNING message_id, queue_name, payload, attempt, delivery_count, handoffs`,
        args: [leaseUntil, nowStr, nowStr, nowStr],
      });

      if (result.rows.length > 0) {
        const row = result.rows[0];
        const messageId = row.message_id as MessageId;
        const queueName = row.queue_name as ValidQueueName;
        const payload = row.payload as string;
        const failures = Number(row.attempt ?? 0);
        const deliveryCount = Number(row.delivery_count ?? 1);
        const handoffs = Number(row.handoffs ?? 0);

        claimed = true;
        currentConcurrency += 1;
        void processMessage(messageId, queueName, payload, failures, deliveryCount, handoffs)
          .catch((err) => {
            debug('Error processing message:', err);
          })
          .finally(() => {
            currentConcurrency -= 1;
            kickPoll();
          });
      }
    } catch (err) {
      debug('Poll error:', err);
    }

    // Drain ready backlogs at the concurrency limit without waiting a full poll interval.
    if (isRunning && !isShuttingDown) {
      schedulePoll(claimed || repollRequested ? 0 : POLL_INTERVAL_MS);
    }
  }

  const queue: Queue = {
    async getDeploymentId(): Promise<string> {
      return process.env.DEPLOYMENT_ID ?? 'dpl_turso';
    },

    async queue(
      queueName: ValidQueueName,
      message: QueuePayload,
      opts?: QueueOptions
    ): Promise<{ messageId: MessageId }> {
      if (!WORKFLOW_QUEUE_NAME.test(queueName)) {
        throw new Error(`Unknown queue prefix in: ${queueName}`);
      }

      const cls = classifyMessage(message);
      const mode = dedupeMode(cls, opts?.idempotencyKey);
      const now = Date.now();

      if (mode === 'ttl-5s') {
        const existing = recentlyQueuedKeys.get(opts!.idempotencyKey!);
        if (existing && now - existing.timestamp < IDEMPOTENCY_TTL_MS) {
          return { messageId: existing.messageId };
        }
      }

      const messageId = `msg_${generateUlid()}` as MessageId;
      const serialized = stringifyQueueMessage(message);
      const nowStr = new Date(now).toISOString();
      const notBefore =
        opts?.delaySeconds && opts.delaySeconds > 0
          ? new Date(now + opts.delaySeconds * 1000).toISOString()
          : nowStr;
      const gateRunId = cls.kind === 'orchestrator9' ? cls.runId : null;
      const liveKey = mode === 'while-live' ? opts!.idempotencyKey! : null;

      if (mode === 'while-live') {
        for (let attempt = 0; attempt < 3; attempt++) {
          const inserted = await client.execute({
            sql: `INSERT INTO queue_messages
                  (message_id, queue_name, payload, idempotency_key, status, attempt, max_attempts, delivery_count, handoffs, gate_run_id, lease_until, live_key, not_before, created_at)
                  VALUES (?, ?, ?, ?, 'pending', 0, ?, 0, 0, ?, NULL, ?, ?, ?)
                  ON CONFLICT DO NOTHING
                  RETURNING message_id`,
            args: [
              messageId,
              queueName,
              serialized,
              opts?.idempotencyKey ?? null,
              MAX_RETRIES,
              gateRunId,
              liveKey,
              notBefore,
              nowStr,
            ] as InValue[],
          });
          if (inserted.rows.length > 0) {
            if (!opts?.delaySeconds || opts.delaySeconds <= 0) {
              kickPoll();
            }
            return { messageId };
          }
          const existing = await client.execute({
            sql: `SELECT message_id FROM queue_messages
                  WHERE live_key = ? AND status IN ('pending', 'processing')
                  LIMIT 1`,
            args: [liveKey],
          });
          if (existing.rows.length > 0) {
            return { messageId: existing.rows[0].message_id as MessageId };
          }
        }
      }

      await client.execute({
        sql: `INSERT INTO queue_messages
              (message_id, queue_name, payload, idempotency_key, status, attempt, max_attempts, delivery_count, handoffs, gate_run_id, lease_until, live_key, not_before, created_at)
              VALUES (?, ?, ?, ?, 'pending', 0, ?, 0, 0, ?, NULL, ?, ?, ?)`,
        args: [
          messageId,
          queueName,
          serialized,
          opts?.idempotencyKey ?? null,
          MAX_RETRIES,
          gateRunId,
          liveKey,
          notBefore,
          nowStr,
        ] as InValue[],
      });

      if (mode === 'ttl-5s') {
        recentlyQueuedKeys.set(opts!.idempotencyKey!, {
          messageId,
          timestamp: now,
        });
        if (recentlyQueuedKeys.size > 1000) {
          const cutoff = now - IDEMPOTENCY_TTL_MS;
          for (const [key, value] of recentlyQueuedKeys) {
            if (value.timestamp < cutoff) {
              recentlyQueuedKeys.delete(key);
            }
          }
        }
      }

      if (!opts?.delaySeconds || opts.delaySeconds <= 0) {
        kickPoll();
      }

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
        const headers = HeaderParser.safeParse(
          Object.fromEntries(req.headers)
        );

        if (!headers.success || !req.body) {
          return Response.json(
            {
              error: !req.body
                ? 'Missing request body'
                : 'Missing required headers',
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

  return {
    queue,

    async start(): Promise<void> {
      if (isRunning) {
        debug('Queue already running');
        return;
      }

      debug('Starting queue worker...');
      isRunning = true;
      isShuttingDown = false;

      void pollAndProcess();
      debug('Queue worker started');
    },

    async close(): Promise<void> {
      if (!isRunning) {
        return;
      }

      debug('Stopping queue worker...');
      isShuttingDown = true;

      if (pollTimeout !== null) {
        clearTimeout(pollTimeout);
        pollTimeout = null;
      }

      for (const interval of leaseIntervals) {
        clearInterval(interval);
      }
      leaseIntervals.clear();

      const deadline = Date.now() + 30_000;
      while (currentConcurrency > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      for (const interval of leaseIntervals) {
        clearInterval(interval);
      }
      leaseIntervals.clear();

      isRunning = false;
      debug('Queue worker stopped');
    },
  };
}
