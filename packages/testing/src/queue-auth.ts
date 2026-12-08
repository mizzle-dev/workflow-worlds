/**
 * Queue Auth Contract Tests
 *
 * `createTestSuite()` covers a forged delivery to one app process. These
 * tests cover what it runs only against world-local: queue workers in other
 * processes, which share the app's key through the World's backend or a
 * shared secret. Each worker is a real child process that creates the World,
 * queues a message and starts its queue; the app side is a World in this
 * process, checked with `verifyQueueAuthKey`, the function the runtime's flow
 * route calls.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  getQueueAuthKey,
  QUEUE_AUTH_HEADER,
  QUEUE_AUTH_REFUSED_CODE,
  QUEUE_AUTH_REFUSED_HEADER,
  verifyQueueAuthKey,
} from '@workflow/utils';
import type { World } from '@workflow/world';
import { afterEach, describe, expect, it } from 'vitest';

export interface QueueAuthTestOptions {
  /** Absolute path to the built World module (default export `createWorld`). */
  worldPath: string;
  /**
   * Whether processes on one backend share a stored key. False for an
   * in-memory World, whose processes share nothing but a configured secret.
   */
  sharesStoredKey: boolean;
  /** Optional config passed to both app and worker `createWorld()` calls. */
  worldConfig?: Record<string, unknown>;
}

const SECRET = 'queue-auth-test-secret-0123456789abcdef';
const OTHER_SECRET = 'queue-auth-test-other-secret-0123456789';

const WORKER = `
const { default: createWorld } = await import(process.env.QUEUE_AUTH_WORLD_PATH);
const extra = process.env.QUEUE_AUTH_WORLD_CONFIG ? JSON.parse(process.env.QUEUE_AUTH_WORLD_CONFIG) : {};
const world = createWorld({ ...extra, baseUrl: process.env.QUEUE_AUTH_BASE_URL });
await world.queue(process.env.QUEUE_AUTH_QUEUE_NAME, { queueAuthTest: true });
await world.start?.();
`;

interface Delivery {
  queueName: string;
  accepted: boolean;
}

export function queueAuthTests(options: QueueAuthTestOptions): void {
  describe('Queue Auth', () => {
    const cleanups: Array<() => Promise<unknown> | unknown> = [];
    const workerStderr: string[] = [];

    afterEach(async () => {
      workerStderr.length = 0;
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    });

    async function createApp(config: Record<string, unknown> = {}): Promise<World> {
      const { default: createWorld } = await import(options.worldPath);
      const world = createWorld({ ...options.worldConfig, ...config }) as World;
      cleanups.push(() => world.close?.());
      return world;
    }

    /** The app's flow route, as far as the key check goes. */
    async function startReceiver(
      options: { refuseUnauthorized?: boolean } = {}
    ): Promise<{ baseUrl: string; deliveries: Delivery[] }> {
      const deliveries: Delivery[] = [];
      const server: Server = createServer(async (req, res) => {
        const key = req.headers[QUEUE_AUTH_HEADER];
        const accepted = await verifyQueueAuthKey(typeof key === 'string' ? key : undefined);
        deliveries.push({
          queueName: String(req.headers['x-vqs-queue-name']),
          accepted,
        });
        req.resume();
        if (!accepted && options.refuseUnauthorized) {
          res
            .writeHead(401, {
              'content-type': 'application/json',
              [QUEUE_AUTH_REFUSED_HEADER]: '1',
            })
            .end(JSON.stringify({ error: 'Unauthorized queue delivery', code: QUEUE_AUTH_REFUSED_CODE }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => new Promise((resolve) => server.close(resolve)));
      const { port } = server.address() as AddressInfo;
      return { baseUrl: `http://127.0.0.1:${port}`, deliveries };
    }

    function startWorker(baseUrl: string, queueName: string, env: Record<string, string> = {}): ChildProcess {
      const child = spawn(process.execPath, ['--input-type=module', '-e', WORKER], {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          ...process.env,
          ...env,
          QUEUE_AUTH_WORLD_PATH: options.worldPath,
          QUEUE_AUTH_BASE_URL: baseUrl,
          QUEUE_AUTH_QUEUE_NAME: queueName,
          ...(options.worldConfig
            ? { QUEUE_AUTH_WORLD_CONFIG: JSON.stringify(options.worldConfig) }
            : {}),
        },
      });
      child.stderr?.on('data', (chunk) => workerStderr.push(String(chunk)));
      cleanups.push(() => child.kill('SIGKILL'));
      return child;
    }

    async function firstDelivery(deliveries: Delivery[], queueName: string): Promise<Delivery> {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const delivery = deliveries.find((d) => d.queueName === queueName);
        if (delivery) return delivery;
        if (Date.now() > deadline) {
          const detail = workerStderr.join('').trim();
          throw new Error(
            detail
              ? `No delivery on ${queueName}\nWorker stderr:\n${detail}`
              : `No delivery on ${queueName}`
          );
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    const queueName = (label: string) =>
      `__wkf_workflow_queueauth${label}${Date.now().toString(36)}`;

    it.skipIf(!options.sharesStoredKey)(
      'the app accepts deliveries from workers in other processes that share no secret',
      async () => {
        const previous = process.env.WORKFLOW_QUEUE_AUTH_SECRET;
        delete process.env.WORKFLOW_QUEUE_AUTH_SECRET;
        cleanups.push(() => {
          if (previous !== undefined) process.env.WORKFLOW_QUEUE_AUTH_SECRET = previous;
        });
        // The app has not touched the backend when the first delivery arrives.
        await createApp();
        const { baseUrl, deliveries } = await startReceiver();
        const names = [queueName('a'), queueName('b')];
        for (const name of names) startWorker(baseUrl, name);

        for (const name of names) {
          expect(await firstDelivery(deliveries, name)).toEqual({ queueName: name, accepted: true });
        }
        expect(await verifyQueueAuthKey('A'.repeat(43))).toBe(false);
        expect(await verifyQueueAuthKey(getQueueAuthKey())).toBe(false);
        expect(await verifyQueueAuthKey(undefined)).toBe(false);
      },
      60_000
    );

    it('the app accepts a worker holding its secret and refuses one holding another', async () => {
      await createApp({ queueAuthSecret: SECRET });
      const { baseUrl, deliveries } = await startReceiver({ refuseUnauthorized: true });
      const same = queueName('same');
      const other = queueName('other');
      // One at a time: workers on one backend deliver each other's messages.
      const worker = startWorker(baseUrl, same, { WORKFLOW_QUEUE_AUTH_SECRET: SECRET });
      expect(await firstDelivery(deliveries, same)).toEqual({ queueName: same, accepted: true });
      if (worker.exitCode === null && worker.signalCode === null) {
        const exited = new Promise((resolve) => worker.once('exit', resolve));
        worker.kill('SIGKILL');
        await exited;
      }

      startWorker(baseUrl, other, { WORKFLOW_QUEUE_AUTH_SECRET: OTHER_SECRET });
      expect(await firstDelivery(deliveries, other)).toEqual({ queueName: other, accepted: false });
      // Refusals are bounded to 3 attempts (~500 ms apart) rather than retrying indefinitely.
      const countAtGiveUp = async () => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const seen = deliveries.filter((d) => d.queueName === other);
          if (seen.length >= 3) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        await new Promise((r) => setTimeout(r, 1_500));
        return deliveries.filter((d) => d.queueName === other);
      };
      const refused = await countAtGiveUp();
      expect(refused.length).toBe(3);
      expect(refused.every((d) => !d.accepted)).toBe(true);
    }, 60_000);

    it('does not forward the queue auth header across HTTP redirects', async () => {
      let forwarded = 0;
      const target = createServer((req, res) => {
        forwarded++;
        req.resume();
        res.writeHead(200).end('{}');
      });
      await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => new Promise((resolve) => target.close(resolve)));
      const targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}/leak`;

      let hits = 0;
      const redirector = createServer((req, res) => {
        hits++;
        req.resume();
        res.writeHead(302, { location: targetUrl }).end();
      });
      await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => new Promise((resolve) => redirector.close(resolve)));
      const baseUrl = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`;

      startWorker(baseUrl, queueName('redir'), { WORKFLOW_QUEUE_AUTH_SECRET: SECRET });
      const deadline = Date.now() + 15_000;
      while (hits === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(hits).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 250));
      expect(forwarded).toBe(0);
    }, 30_000);

    it('refuses short, empty, or whitespace-only secrets', async () => {
      await expect(createApp({ queueAuthSecret: 'too-short' })).rejects.toThrow(/at least 32/);
      await expect(createApp({ queueAuthSecret: '' })).rejects.toThrow(/at least 32/);
      await expect(createApp({ queueAuthSecret: ' '.repeat(32) })).rejects.toThrow(/at least 32/);
      await expect(createApp({ queueAuthSecret: `a${' '.repeat(30)}b` })).rejects.toThrow(/at least 32/);

      const previous = process.env.WORKFLOW_QUEUE_AUTH_SECRET;
      process.env.WORKFLOW_QUEUE_AUTH_SECRET = '';
      cleanups.push(() => {
        if (previous === undefined) delete process.env.WORKFLOW_QUEUE_AUTH_SECRET;
        else process.env.WORKFLOW_QUEUE_AUTH_SECRET = previous;
      });
      await expect(createApp()).rejects.toThrow(/at least 32/);
    });
  });
}
