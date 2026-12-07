/**
 * MongoDB queue delivery rules that the shared suites cannot reach: the
 * queue's own `maxRetries`, messages persisted by the previous release, and
 * a message lock that expires while its run's orchestrator gate is held.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MongoClient } from 'mongodb';
import type { MessageId, ValidQueueName } from '@workflow/world';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { createQueue } from '../dist/queue.js';

interface Delivery {
  messageId: string;
  attempt: number;
  deliveryCount?: number;
}

type Respond = (delivery: Delivery, res: ServerResponse) => void;

let server: ReturnType<typeof createServer>;
let baseUrl: string;
let respond: Respond = (_delivery, res) => res.writeHead(200).end();
const deliveries: Delivery[] = [];
let client: MongoClient;
const databases: string[] = [];
const queues: Array<{ close: () => Promise<void> }> = [];

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const delivery: Delivery = {
      messageId: String(req.headers['x-vqs-message-id']),
      attempt: Number(req.headers['x-vqs-message-attempt']),
      ...(req.headers['x-vqs-message-delivery-count']
        ? { deliveryCount: Number(req.headers['x-vqs-message-delivery-count']) }
        : {}),
    };
    deliveries.push(delivery);
    req.resume();
    respond(delivery, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  client = new MongoClient(process.env.WORKFLOW_MONGODB_URI!);
  await client.connect();
});

afterEach(async () => {
  await Promise.all(queues.splice(0).map((queue) => queue.close()));
  deliveries.length = 0;
  respond = (_delivery, res) => res.writeHead(200).end();
});

afterAll(async () => {
  await Promise.all(databases.map((name) => client.db(name).dropDatabase().catch(() => {})));
  await client.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function openQueue(databaseName: string, options: { maxRetries?: number; lockDurationMs?: number } = {}) {
  const created = await createQueue({
    client,
    databaseName,
    baseUrl,
    useChangeStreams: false,
    pollIntervalMs: 10,
    ...options,
  });
  queues.push(created);
  return created;
}

function freshDatabase(): string {
  const name = `test-queue-delivery-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  databases.push(name);
  return name;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const messageStatus = async (databaseName: string, messageId: MessageId | null) =>
  (await client.db(databaseName).collection('queue_messages').findOne({ messageId }))?.status;

describe('MongoDB queue delivery', () => {
  test('a spec 8 message stops after the queue maxRetries', async () => {
    const databaseName = freshDatabase();
    respond = (_delivery, res) => res.writeHead(500).end();
    const { queue, start } = await openQueue(databaseName, { maxRetries: 1 });

    const { messageId } = await queue.queue('__wkf_workflow_retries' as ValidQueueName, {
      runId: 'wrun_retries',
      runSpecVersion: 8,
    } as never);
    await start();

    await waitFor(async () => (await messageStatus(databaseName, messageId)) === 'failed');
    expect(deliveries.map((delivery) => delivery.attempt)).toEqual([1]);
  });

  test('a message that failed before the upgrade keeps counting its attempts', async () => {
    const databaseName = freshDatabase();
    const { queue, start } = await openQueue(databaseName);
    const { messageId } = await queue.queue(
      '__wkf_workflow_upgrade' as ValidQueueName,
      { runId: 'wrun_upgrade', runSpecVersion: 8 } as never,
      { delaySeconds: 3600 }
    );
    // The previous release stored only `attempt`, the number of the next
    // delivery: 2 after one failed delivery.
    await client
      .db(databaseName)
      .collection('queue_messages')
      .updateOne(
        { messageId },
        {
          $set: { attempt: 2, scheduledFor: new Date() },
          $unset: { deliveryCount: '', handoffs: '', failures: '' },
        }
      );
    await start();

    await waitFor(() => deliveries.length === 1);
    expect(deliveries).toEqual([{ messageId, attempt: 2, deliveryCount: 2 }]);
  });

  test('a recovered orchestrator message waits while its run gate is held', async () => {
    const databaseName = freshDatabase();
    const pending: ServerResponse[] = [];
    respond = (_delivery, res) => {
      pending.push(res);
    };
    const holder = await openQueue(databaseName, { lockDurationMs: 200 });
    const replacement = await openQueue(databaseName, { lockDurationMs: 5_000 });

    const { messageId } = await holder.queue.queue('__wkf_workflow_gate' as ValidQueueName, {
      runId: 'wrun_gate_recovery',
      runSpecVersion: 9,
    } as never);
    await holder.start();
    await waitFor(() => pending.length === 1);
    // The holder's message lock has expired; its gate lease has not.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await replacement.start();

    try {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(pending).toHaveLength(1);
    } finally {
      respond = (_delivery, res) => res.writeHead(200).end();
      for (const res of pending.splice(0)) res.writeHead(200).end();
    }
    // The orchestrator message is delivered again once the gate frees.
    await waitFor(async () => (await messageStatus(databaseName, messageId)) === 'completed');
    expect(deliveries.every((delivery) => delivery.messageId === messageId)).toBe(true);
  });
});
