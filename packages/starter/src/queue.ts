/**
 * In-Memory Queue Implementation
 *
 * Implements the Queue interface using setTimeout for async processing, with
 * spec 9 per-run orchestrator serialization, delivery counting, handoffs,
 * backoff, and live-message deduplication.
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
import { monotonicFactory } from 'ulid';
import { z } from 'zod';
import {
  createQueueAuth,
  QUEUE_AUTH_MAX_REFUSAL_RETRIES,
  QUEUE_AUTH_REFUSAL_RETRY_DELAY_MS,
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
import { debug, parseQueueMessage, stringifyQueueMessage } from './utils.js';

const WORKFLOW_QUEUE_NAME = /^__(?:[a-z][a-z0-9]*_)?wkf_workflow_.+$/;

const generateUlid = monotonicFactory();

export interface QueueConfig extends QueueAuthConfig {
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
}

function getBaseUrl(configBaseUrl?: string): string {
  if (configBaseUrl) {
    return configBaseUrl;
  }
  const port = process.env.PORT ?? '3000';
  return `http://localhost:${port}`;
}

interface BufferedMessage {
  queueName: ValidQueueName;
  serialized: string;
  messageId: MessageId;
  cls: MessageClass;
  /** Earliest delivery time, for delaySeconds, redeliveries, or failure backoff. */
  notBefore: number;
  deliveryCount: number;
  handoffs: number;
  failures: number;
  authRefusals: number;
  liveKey?: string;
}

export function createQueue(config: QueueConfig = {}): {
  queue: Queue;
  start: () => Promise<void>;
  close: () => Promise<void>;
} {
  debug('Creating queue with config:', {
    baseUrl: config.baseUrl ?? 'default',
    concurrency: config.concurrency ?? 20,
  });

  // Messages live in this process, so the key does too.
  // TODO: Store the key where every process that sends deliveries reads it.
  let storedKey: string | undefined;
  const auth = createQueueAuth(
    `starter:${generateUlid()}`,
    config,
    async (candidate) => (storedKey ??= candidate)
  );

  // Spec <= 8 / unstamped keyed sends: 5 s TTL dedupe.
  const recentlyQueuedKeys = new Map<string, { messageId: MessageId; timestamp: number }>();
  const IDEMPOTENCY_TTL_MS = 5000;

  // Spec 9 keyed sends: dedupe while the first message lives.
  const liveKeys = new Map<string, MessageId>();

  // Global concurrency limiter (matches world-local default).
  const maxConcurrency = config.concurrency ?? 20;
  let currentConcurrency = 0;
  const waitQueue: Array<() => void> = [];

  // Per-run gate for spec 9 orchestrator messages.
  const runGate = new Map<string, MessageId>();
  const runWaiting = new Map<string, Array<{ messageId: MessageId; wake: () => void }>>();

  const messageBuffer: BufferedMessage[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let isStarted = false;
  let isClosed = false;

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

  async function acquireRunGate(runId: string, messageId: MessageId): Promise<void> {
    if (!runGate.has(runId)) {
      runGate.set(runId, messageId);
      return;
    }
    return new Promise((resolve) => {
      let waiters = runWaiting.get(runId);
      if (!waiters) {
        waiters = [];
        runWaiting.set(runId, waiters);
      }
      waiters.push({ messageId, wake: resolve });
    });
  }

  function releaseRunGate(runId: string): void {
    const waiters = runWaiting.get(runId);
    const next = waiters?.shift();
    if (next) {
      runGate.set(runId, next.messageId);
      if (waiters && waiters.length === 0) {
        runWaiting.delete(runId);
      }
      next.wake();
    } else {
      runGate.delete(runId);
      runWaiting.delete(runId);
    }
  }

  function clearLiveKey(msg: BufferedMessage): void {
    if (msg.liveKey && liveKeys.get(msg.liveKey) === msg.messageId) {
      liveKeys.delete(msg.liveKey);
    }
  }

  function scheduleMessage(msg: BufferedMessage): void {
    if (isClosed) return;
    const wait = msg.notBefore - Date.now();
    if (wait <= 0) {
      void processMessage(msg);
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!isClosed) {
        void processMessage(msg);
      }
    }, wait);
    timers.add(timer);
  }

  async function deliverOnce(
    msg: BufferedMessage
  ): Promise<HandlerResult & { authRefused?: boolean }> {
    msg.deliveryCount += 1;
    const attempt = attemptOf(msg);
    try {
      const response = await fetch(`${getBaseUrl(config.baseUrl)}${WORKFLOW_FLOW_ROUTE}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-vqs-queue-name': msg.queueName,
          'x-vqs-message-id': msg.messageId,
          'x-vqs-message-attempt': String(attempt),
          'x-vqs-message-delivery-count': String(msg.deliveryCount),
          ...(await auth.headers()),
        },
        body: msg.serialized,
      });
      const authRefused = await auth.onResponse(response);

      if (response.ok) {
        return { ok: true };
      }

      const text = await response.text();
      if (response.status === 503) {
        const timeoutSeconds = parseTimeoutSecondsBody(text);
        if (timeoutSeconds !== undefined) {
          return { ok: true, timeoutSeconds };
        }
      }

      debug('Message processing failed:', {
        queueName: msg.queueName,
        status: response.status,
        text,
      });
      return { ok: false, authRefused };
    } catch (err) {
      debug('Network error:', err);
      return { ok: false };
    }
  }

  async function processMessage(msg: BufferedMessage): Promise<void> {
    if (isClosed) return;
    const gateRunId = msg.cls.kind === 'orchestrator9' ? msg.cls.runId : undefined;
    if (gateRunId !== undefined) {
      await acquireRunGate(gateRunId, msg.messageId);
    }
    await acquireConcurrency();

    let nextDelayMs: number | undefined;
    try {
      while (!isClosed) {
        const result = await deliverOnce(msg);
        const outcome = interpretHandlerResult(msg.cls, result);

        if (outcome.kind === 'ack') {
          msg.authRefusals = 0;
          clearLiveKey(msg);
          break;
        }

        if (outcome.kind === 'handoff') {
          msg.authRefusals = 0;
          msg.handoffs += 1;
          continue;
        }

        if (outcome.kind === 'redeliver') {
          msg.authRefusals = 0;
          nextDelayMs = outcome.delayMs;
          break;
        }

        if (result.authRefused) {
          msg.authRefusals += 1;
          if (msg.authRefusals >= QUEUE_AUTH_MAX_REFUSAL_RETRIES) {
            debug('Max queue auth refusal retries reached for:', msg.queueName);
            clearLiveKey(msg);
            break;
          }
          nextDelayMs = QUEUE_AUTH_REFUSAL_RETRY_DELAY_MS;
          break;
        }

        msg.authRefusals = 0;
        msg.failures += 1;
        const backoff = failureBackoffMs(msg.cls, msg.failures);
        if (backoff === 'give-up') {
          debug('Max retries reached for:', msg.queueName);
          clearLiveKey(msg);
          break;
        }
        nextDelayMs = backoff;
        break;
      }
    } finally {
      releaseConcurrency();
      if (gateRunId !== undefined) {
        releaseRunGate(gateRunId);
      }
    }

    if (nextDelayMs !== undefined && !isClosed) {
      msg.notBefore = Date.now() + nextDelayMs;
      scheduleMessage(msg);
    }
  }

  const queue: Queue = {
    queueAuthMode: 'loopback',

    async getDeploymentId(): Promise<string> {
      return process.env.DEPLOYMENT_ID ?? 'dpl_starter';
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

      if (mode === 'while-live') {
        const existing = liveKeys.get(opts!.idempotencyKey!);
        if (existing) {
          return { messageId: existing };
        }
      } else if (mode === 'ttl-5s') {
        const existing = recentlyQueuedKeys.get(opts!.idempotencyKey!);
        if (existing && Date.now() - existing.timestamp < IDEMPOTENCY_TTL_MS) {
          return { messageId: existing.messageId };
        }
      }

      const messageId = `msg_${generateUlid()}` as MessageId;

      if (mode === 'while-live') {
        liveKeys.set(opts!.idempotencyKey!, messageId);
      } else if (mode === 'ttl-5s') {
        recentlyQueuedKeys.set(opts!.idempotencyKey!, {
          messageId,
          timestamp: Date.now(),
        });
        if (recentlyQueuedKeys.size > 1000) {
          const cutoff = Date.now() - IDEMPOTENCY_TTL_MS;
          for (const [key, value] of recentlyQueuedKeys) {
            if (value.timestamp < cutoff) {
              recentlyQueuedKeys.delete(key);
            }
          }
        }
      }

      const bufferedMsg: BufferedMessage = {
        queueName,
        serialized: stringifyQueueMessage(message),
        messageId,
        cls,
        notBefore: Date.now() + (opts?.delaySeconds ?? 0) * 1000,
        deliveryCount: 0,
        handoffs: 0,
        failures: 0,
        authRefusals: 0,
        liveKey: mode === 'while-live' ? opts!.idempotencyKey : undefined,
      };

      if (isStarted) {
        scheduleMessage(bufferedMsg);
      } else {
        messageBuffer.push(bufferedMsg);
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

  async function start(): Promise<void> {
    if (isStarted) {
      return;
    }
    debug('Starting queue processor, processing', messageBuffer.length, 'buffered messages');
    isStarted = true;
    for (const msg of messageBuffer) {
      scheduleMessage(msg);
    }
    messageBuffer.length = 0;
  }

  async function close(): Promise<void> {
    auth.close();
    isClosed = true;
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.clear();
  }

  return { queue, start, close };
}
