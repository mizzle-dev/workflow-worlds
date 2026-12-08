/**
 * BullMQ Queue Implementation
 *
 * Implements the Queue interface using BullMQ for job processing, with spec 9
 * per-run orchestrator serialization, stored delivery and handoff counts,
 * handoff and redelivery outcomes, long-span backoff, and live-message
 * deduplication.
 */

import {
  DelayedError,
  Queue,
  UnrecoverableError,
  Worker,
  Job,
  type ConnectionOptions,
  type JobsOptions,
  type MinimalJob,
  type RedisClient,
} from 'bullmq';
import type { Redis } from 'ioredis';
import {
  WORKFLOW_FLOW_ROUTE,
  type MessageId,
  type Queue as WorkflowQueue,
  type QueueOptions,
  type QueuePayload,
  type QueuePrefix,
  type ValidQueueName,
} from '@workflow/world';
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
  type MessageClass,
} from './spec9.js';
import { debug, parseQueueMessage, stringifyQueueMessage, generateUlid } from './utils.js';

const COUNT_TTL_SECONDS = 604800; // 7 days
const GATE_LEASE_MS = 30_000;
const GATE_RENEW_INTERVAL_MS = 10_000;
const GATE_RETRY_BASE_MS = 250;
const GATE_RETRY_JITTER_MS = 50;
const SPEC9_MAX_ATTEMPTS = 48;
const WORKER_MAX_STALLED_COUNT = 10;

/** Release the per-run gate only when this delivery still holds it. */
export const RELEASE_GATE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/** Renew the per-run gate lease only when this delivery still holds it. */
export const RENEW_GATE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

/**
 * Drop delivery/handoff counts only when this delivery still owns the message.
 * A stale delivery that lost the message must not wipe a newer delivery's
 * counters (otherwise the next attempt reports 1 instead of continuing).
 */
export const CLEAR_COUNTS_IF_OWNER_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1], KEYS[2], KEYS[3])
end
return 0
`;

/**
 * Record a handoff only when this delivery still owns the message. Doing the
 * INCR before BullMQ accepts `moveToDelayed` let a stale delivery bump
 * handoffs after a newer delivery had already taken ownership.
 */
export const INCR_HANDOFF_IF_OWNER_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  local n = redis.call('INCR', KEYS[2])
  redis.call('EXPIRE', KEYS[2], ARGV[2])
  return n
end
return 0
`;

/** Clear a per-job key only when this delivery still holds the job lock. */
export const DEL_KEY_IF_OWNER_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[2])
end
return 0
`;

/** Increment the auth-refusal counter only while this delivery holds the BullMQ job lock. */
export const INCR_AUTH_REFUSAL_IF_LOCK_OWNER_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  local n = redis.call('INCR', KEYS[2])
  redis.call('EXPIRE', KEYS[2], ARGV[2])
  return n
end
return -1
`;

/**
 * A job carries its message pre-encoded: BullMQ stores job data as plain
 * JSON, which would turn a step dispatch's `Uint8Array` input into an object
 * of numbered keys.
 */
interface JobData {
  payload: string;
  cls?: MessageClass;
}

/**
 * Configuration for the queue.
 */
export interface QueueConfig extends QueueAuthConfig {
  /**
   * Key prefix for Redis keys.
   * Default: 'workflow'
   */
  keyPrefix?: string;

  /**
   * Base URL for HTTP callbacks.
   * Env: WORKFLOW_SERVICE_URL
   * Default: http://localhost:${PORT}
   */
  baseUrl?: string;

  /**
   * Maximum concurrent message processing.
   * Default: 20
   */
  concurrency?: number;

  /**
   * Maximum retry attempts for failed legacy (spec <= 8) jobs.
   * Default: 3
   */
  maxRetries?: number;

  /**
   * TTL for legacy (spec <= 8) idempotency deduplication in milliseconds.
   * Default: 5000 (5 seconds)
   */
  idempotencyTtlMs?: number;

  /**
   * Timeout for HTTP calls to workflow endpoints in milliseconds.
   * Default: 300000 (5 minutes)
   */
  httpTimeoutMs?: number;
}

const STORE_QUEUE_AUTH_KEY_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1], 'NX')
return redis.call('GET', KEYS[1])
`;

/**
 * The queue auth key every process on this Redis shares: the first process
 * to get here stores its candidate, and every one reads that back atomically.
 */
export async function storeQueueAuthKey(
  redis: Redis,
  keyPrefix: string,
  candidate: string
): Promise<string> {
  try {
    return (await redis.eval(
      STORE_QUEUE_AUTH_KEY_SCRIPT,
      1,
      `${keyPrefix}:queue-auth-key`,
      candidate
    )) as string;
  } catch (error) {
    // A non-string Redis value at the key slot is malformed storage, not a transient outage.
    if (/WRONGTYPE/i.test(String(error))) {
      return '';
    }
    throw error;
  }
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
 * Creates the Queue implementation using BullMQ.
 */
export async function createQueue(options: {
  redisUrl: string;
  redis?: Redis;
  config?: QueueConfig;
  auth?: QueueAuth;
}): Promise<{
  queue: WorkflowQueue;
  start: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const { redisUrl, config = {}, auth } = options;
  const prefix = config.keyPrefix ?? 'workflow';
  const bullPrefix = config.keyPrefix;
  const concurrency = config.concurrency ?? 20;
  const maxRetries = config.maxRetries ?? 3;
  const idempotencyTtlMs = config.idempotencyTtlMs ?? 5000;
  const httpTimeoutMs = config.httpTimeoutMs ?? 300000; // 5 minutes default

  const deliveryCountKey = (jobId: string) => `${prefix}:q:dc:${jobId}`;
  const handoffCountKey = (jobId: string) => `${prefix}:q:ho:${jobId}`;
  const authRefusalCountKey = (jobId: string) => `${prefix}:q:ar:${jobId}`;
  /** Current delivery owner for a message; used so a stale ack cannot wipe counts. */
  const ownerKey = (jobId: string) => `${prefix}:q:own:${jobId}`;
  const gateKey = (runId: string) => `${prefix}:q:gate:${runId}`;

  // BullMQ connection - requires maxRetriesPerRequest: null
  const connection: ConnectionOptions = {
    url: redisUrl,
    maxRetriesPerRequest: null,
  };

  // Create BullMQ queue for workflow and step execution
  const workflowQueue = new Queue<JobData>('__wkf_workflow', {
    connection,
    ...(bullPrefix ? { prefix: bullPrefix } : {}),
    defaultJobOptions: {
      attempts: maxRetries,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: true,
      removeOnFail: 1000, // Keep last 1000 failed jobs for debugging
    },
  });

  const getRedisClient = async (): Promise<RedisClient> =>
    options.redis ?? (await workflowQueue.client);

  // Track workers for shutdown
  let workflowWorker: Worker<JobData> | null = null;
  let isStarted = false;

  /**
   * Creates a worker processor function for the workflow queue.
   */
  function createProcessor() {
    return async (job: Job<JobData>, token?: string) => {
      const client = await getRedisClient();
      const jobId = job.id ?? `msg_${generateUlid()}`;
      // One token per processor invocation. The job ID is stable across
      // redeliveries, so using it as the gate/owner value let a stale
      // delivery release the gate or wipe counts that a newer delivery held.
      const deliveryToken = generateUlid();
      const cls = job.data.cls ?? classifyMessage(parseQueueMessage(job.data.payload));
      const gateRunId = cls.kind === 'orchestrator9' ? cls.runId : undefined;

      let renewTimer: ReturnType<typeof setInterval> | undefined;
      let gateHeld = false;

      const releaseGate = async () => {
        if (renewTimer !== undefined) {
          clearInterval(renewTimer);
          renewTimer = undefined;
        }
        if (gateHeld && gateRunId !== undefined) {
          gateHeld = false;
          await client
            .eval(RELEASE_GATE_SCRIPT, 1, gateKey(gateRunId), deliveryToken)
            .catch((err) => {
              debug(`Gate release failed for run ${gateRunId}:`, err);
            });
        }
      };

      // Per-run gate for spec 9 orchestrator messages, acquired before counting delivery.
      if (gateRunId !== undefined) {
        const gKey = gateKey(gateRunId);
        const acquired = await client.set(gKey, deliveryToken, 'PX', GATE_LEASE_MS, 'NX');
        if (acquired !== 'OK') {
          const delayMs = GATE_RETRY_BASE_MS + Math.floor(Math.random() * GATE_RETRY_JITTER_MS);
          await job.moveToDelayed(Date.now() + delayMs, token);
          throw new DelayedError();
        }
        gateHeld = true;
        renewTimer = setInterval(() => {
          void client
            .eval(RENEW_GATE_SCRIPT, 1, gKey, deliveryToken, String(GATE_LEASE_MS))
            .catch((err) => {
              debug(`Gate renewal failed for run ${gateRunId}:`, err);
            });
        }, GATE_RENEW_INTERVAL_MS);
        renewTimer.unref?.();
      }

      const dcKey = deliveryCountKey(jobId);
      const hoKey = handoffCountKey(jobId);
      const arKey = authRefusalCountKey(jobId);
      const ownKey = ownerKey(jobId);
      const lockKey = token ? workflowQueue.toKey(`${jobId}:lock`) : ownKey;
      const lockOwner = token ?? deliveryToken;

      try {
        // Claim ownership before counting so a later delivery can supersede us.
        await client.set(ownKey, deliveryToken);
        await client.expire(ownKey, COUNT_TTL_SECONDS);
        const deliveryCount = await client.incr(dcKey);
        await client.expire(dcKey, COUNT_TTL_SECONDS);
        const rawHandoffs = await client.get(hoKey);
        const handoffs = rawHandoffs ? Number(rawHandoffs) : 0;
        const attempt = attemptOf({ deliveryCount, handoffs });

        const baseUrl = getBaseUrl(config.baseUrl);
        const url = `${baseUrl}${WORKFLOW_FLOW_ROUTE}`;
        let handlerResult: HandlerResult;
        let authRefused = false;
        let failureDetail = '';

        try {
          const response = await fetch(url, {
            method: 'POST',
            redirect: 'error',
            headers: {
              'content-type': 'application/json',
              'x-vqs-queue-name': job.name,
              'x-vqs-message-id': jobId,
              'x-vqs-message-attempt': String(attempt),
              'x-vqs-message-delivery-count': String(deliveryCount),
              ...(await auth?.headers()),
            },
            body: job.data.payload,
            signal: AbortSignal.timeout(httpTimeoutMs),
          });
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
                failureDetail = `HTTP ${response.status}: ${text}`;
              }
            } else {
              handlerResult = { ok: false };
              failureDetail = `HTTP ${response.status}: ${text}`;
            }
          }
        } catch (err) {
          debug(`Job ${jobId} network error:`, err);
          handlerResult = { ok: false };
          failureDetail = err instanceof Error ? err.message : String(err);
        }

        const outcome = interpretHandlerResult(cls, handlerResult);

        if (outcome.kind === 'ack') {
          // Do not clear delivery counts here. BullMQ only records completion
          // after this processor returns; clearing first let a crash before
          // that record redeliver with attempt 1. Cleanup runs on `completed`.
          return;
        }

        if (outcome.kind === 'handoff') {
          // Clear any prior auth refusals on BullMQ's own client so lockKey matches.
          const queueClient = await workflowQueue.client;
          await queueClient.eval(DEL_KEY_IF_OWNER_SCRIPT, 2, lockKey, arKey, lockOwner);
          // BullMQ must accept the delay before we count a handoff. Incrementing
          // first let a lost lock bump handoffs even though moveToDelayed then
          // threw, so the next delivery kept the same attempt. Owner-gate the
          // writes so a successor that already claimed the message is untouched.
          await job.moveToDelayed(Date.now(), token);
          await client.eval(
            INCR_HANDOFF_IF_OWNER_SCRIPT,
            2,
            ownKey,
            hoKey,
            deliveryToken,
            String(COUNT_TTL_SECONDS)
          );
          await releaseGate();
          throw new DelayedError();
        }

        if (outcome.kind === 'redeliver') {
          const queueClient = await workflowQueue.client;
          await queueClient.eval(DEL_KEY_IF_OWNER_SCRIPT, 2, lockKey, arKey, lockOwner);
          await job.moveToDelayed(Date.now() + outcome.delayMs, token);
          await releaseGate();
          throw new DelayedError();
        }

        if (authRefused) {
          // Record the refusal on BullMQ's own client while holding its job lock,
          // before delaying, so a caller-supplied client with a different DB or
          // ioredis keyPrefix cannot miss the lock and a crash after moveToDelayed
          // cannot lose the count.
          const queueClient = await workflowQueue.client;
          const refusals = Number(
            await queueClient.eval(
              INCR_AUTH_REFUSAL_IF_LOCK_OWNER_SCRIPT,
              2,
              lockKey,
              arKey,
              lockOwner,
              String(COUNT_TTL_SECONDS)
            )
          );
          if (refusals < 0) {
            // Lost BullMQ's lock: throw rather than return (returning would mark the job completed).
            throw new Error(failureDetail || `Job ${jobId} lost lock during auth refusal`);
          }
          if (refusals >= QUEUE_AUTH_MAX_REFUSAL_RETRIES) {
            throw new UnrecoverableError(
              failureDetail || `Job ${jobId} delivery refused as unauthenticated`
            );
          }
          await job.moveToDelayed(Date.now() + QUEUE_AUTH_REFUSAL_RETRY_DELAY_MS, token);
          await releaseGate();
          throw new DelayedError();
        }

        const queueClient = await workflowQueue.client;
        await queueClient.eval(DEL_KEY_IF_OWNER_SCRIPT, 2, lockKey, arKey, lockOwner);
        throw new Error(failureDetail || `Job ${jobId} delivery failed`);
      } catch (err) {
        if (!(err instanceof DelayedError)) {
          debug(`Job ${jobId} failed:`, err);
        }
        throw err;
      } finally {
        await releaseGate();
      }
    };
  }

  const queue: WorkflowQueue = {
    /**
     * Returns a unique identifier for this deployment.
     */
    async getDeploymentId(): Promise<string> {
      return process.env.WORKFLOW_DEPLOYMENT_ID ?? process.env.DEPLOYMENT_ID ?? 'dpl_redis';
    },

    /**
     * Enqueues a message for processing using BullMQ.
     */
    async queue(
      queueName: ValidQueueName,
      message: QueuePayload,
      opts?: QueueOptions
    ): Promise<{ messageId: MessageId }> {
      const messageId = `msg_${generateUlid()}` as MessageId;
      const cls = classifyMessage(message);
      const mode = dedupeMode(cls, opts?.idempotencyKey);

      const jobOptions: JobsOptions = {};

      if (cls.kind !== 'legacy') {
        jobOptions.attempts = SPEC9_MAX_ATTEMPTS;
        jobOptions.backoff = { type: 'spec9' };
      }

      // A wait continuation is an ordinary message delivered after a delay.
      if (opts?.delaySeconds && opts.delaySeconds > 0) {
        jobOptions.delay = opts.delaySeconds * 1000;
      }

      if (mode === 'while-live') {
        // BullMQ simple mode holds the deduplication key until completion or final failure.
        jobOptions.deduplication = {
          id: opts!.idempotencyKey!,
        };
      } else if (mode === 'ttl-5s') {
        jobOptions.deduplication = {
          id: opts!.idempotencyKey!,
          ttl: idempotencyTtlMs,
        };
      }

      try {
        const job = await workflowQueue.add(
          queueName,
          { payload: stringifyQueueMessage(message), cls },
          {
            ...jobOptions,
            jobId: messageId,
          }
        );

        return { messageId: (job?.id ?? messageId) as MessageId };
      } catch (err) {
        // BullMQ may throw if job is deduplicated - still return the messageId
        debug('Queue add error:', err);
        return { messageId };
      }
    },

    /**
     * Creates an HTTP request handler for processing queued messages.
     */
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
      return async (req: Request): Promise<Response> => {
        const queueName = req.headers.get('x-vqs-queue-name') as ValidQueueName;
        const messageId = req.headers.get('x-vqs-message-id') as MessageId;
        const attemptStr = req.headers.get('x-vqs-message-attempt');

        if (!queueName || !messageId || !attemptStr || !req.body) {
          return Response.json(
            { error: 'Missing required headers or body' },
            { status: 400 }
          );
        }

        const attempt = parseInt(attemptStr, 10);
        if (!Number.isFinite(attempt)) {
          return Response.json({ error: 'Invalid attempt header' }, { status: 400 });
        }

        const deliveryCountStr = req.headers.get('x-vqs-message-delivery-count');
        const parsedDeliveryCount =
          deliveryCountStr !== null ? parseInt(deliveryCountStr, 10) : NaN;
        const deliveryCount =
          Number.isInteger(parsedDeliveryCount) && parsedDeliveryCount > 0
            ? parsedDeliveryCount
            : attempt;

        if (!queueName.startsWith(prefix)) {
          return Response.json({ error: 'Unhandled queue' }, { status: 400 });
        }

        try {
          const body = parseQueueMessage(await req.text());
          const result = await handler(body, { attempt, deliveryCount, queueName, messageId });

          const timeoutSeconds = normalizeHandlerTimeoutSeconds(result);
          if (timeoutSeconds !== undefined) {
            return Response.json({ timeoutSeconds }, { status: 503 });
          }

          return Response.json({ ok: true });
        } catch (error) {
          debug('Handler error:', error);
          return Response.json({ error: String(error) }, { status: 500 });
        }
      };
    },
  };

  /**
   * Starts the queue workers.
   */
  async function start(): Promise<void> {
    if (isStarted) {
      return;
    }

    debug('Starting queue workers...');

    // Workflow runs and queued steps share one queue: both are delivered to
    // the flow route, which tells them apart by the payload.
    workflowWorker = new Worker<JobData>('__wkf_workflow', createProcessor(), {
      connection,
      ...(bullPrefix ? { prefix: bullPrefix } : {}),
      concurrency,
      maxStalledCount: WORKER_MAX_STALLED_COUNT,
      settings: {
        backoffStrategy(attemptsMade: number, type?: string, _err?: Error, job?: MinimalJob) {
          if (type === 'spec9') {
            const cls: MessageClass =
              (job?.data as JobData | undefined)?.cls ?? { kind: 'step9' };
            const delay = failureBackoffMs(cls, attemptsMade);
            return delay === 'give-up' ? -1 : delay;
          }
          return 1000 * 2 ** Math.max(0, attemptsMade - 1);
        },
      },
    });

    const clearJobCounts = (jobId: string) => {
      void Promise.all([
        getRedisClient().then((client) =>
          client.del(deliveryCountKey(jobId), handoffCountKey(jobId), ownerKey(jobId))
        ),
        workflowQueue.client.then((queueClient) =>
          queueClient.del(authRefusalCountKey(jobId))
        ),
      ]).catch((err) => debug('Failed to clean up job counts:', err));
    };

    // Counts stay until BullMQ has accepted the terminal outcome. Clearing
    // earlier let a crash after ack wipe counters before completion landed.
    workflowWorker.on('completed', (job) => {
      if (job?.id) clearJobCounts(job.id);
    });

    workflowWorker.on('failed', (job) => {
      // Final failure: no further deliveries. Drop leftover counters and the
      // owner marker. A stale in-flight delivery cannot revive the job.
      if (job?.id && typeof job.finishedOn === 'number') {
        clearJobCounts(job.id);
      }
    });

    workflowWorker.on('error', (err) => {
      debug('Workflow worker error:', err);
    });

    await workflowWorker.waitUntilReady();

    isStarted = true;
    debug('Queue workers started');
  }

  /**
   * Gracefully closes the queue workers and connections.
   */
  async function close(): Promise<void> {
    debug('Closing queue workers...');

    await workflowWorker?.close();
    await workflowQueue.close();

    isStarted = false;
    debug('Queue workers closed');
  }

  return { queue, start, close };
}
