/**
 * Queue callback URL tests for Redis World
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { World } from '@workflow/world';
import { afterEach, describe, expect, test } from 'vitest';
import { createWorld } from '../src/index.js';

interface FlowServer {
  url: string;
  received: Promise<string>;
  server: Server;
}

async function startFlowServer(): Promise<FlowServer> {
  let resolveReceived!: (path: string) => void;
  const received = new Promise<string>((resolve) => {
    resolveReceived = resolve;
  });
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200).end();
      resolveReceived(req.url ?? '');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, received, server };
}

function deliveredWithin(flow: FlowServer, ms: number): Promise<string | 'timeout'> {
  return Promise.race([
    flow.received,
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms)),
  ]);
}

describe('queue callback URL', () => {
  const servers: Server[] = [];
  let world: World | undefined;
  const savedServiceUrl = process.env.WORKFLOW_SERVICE_URL;

  afterEach(async () => {
    await world?.close?.();
    world = undefined;
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    if (savedServiceUrl === undefined) delete process.env.WORKFLOW_SERVICE_URL;
    else process.env.WORKFLOW_SERVICE_URL = savedServiceUrl;
  });

  async function enqueue(config: Parameters<typeof createWorld>[0]) {
    world = createWorld({ keyPrefix: `svcurl-${Date.now()}-${Math.random()}`, ...config });
    await world.start?.();
    await world.queue('__wkf_workflow_svcurl' as never, { runId: `wrun_svcurl-${Date.now()}` } as never, {
      idempotencyKey: `svcurl-${Date.now()}-${Math.random()}`,
    });
  }

  test('delivers to WORKFLOW_SERVICE_URL when baseUrl is not set', async () => {
    const flow = await startFlowServer();
    servers.push(flow.server);
    process.env.WORKFLOW_SERVICE_URL = flow.url;

    await enqueue({});

    expect(await deliveredWithin(flow, 10_000)).toBe('/.well-known/workflow/v1/flow');
  });

  test('delivers to baseUrl over WORKFLOW_SERVICE_URL', async () => {
    const fromConfig = await startFlowServer();
    const fromEnv = await startFlowServer();
    servers.push(fromConfig.server, fromEnv.server);
    process.env.WORKFLOW_SERVICE_URL = fromEnv.url;

    await enqueue({ baseUrl: fromConfig.url });

    expect(await deliveredWithin(fromConfig, 10_000)).toBe('/.well-known/workflow/v1/flow');
    expect(await deliveredWithin(fromEnv, 500)).toBe('timeout');
  });
});
