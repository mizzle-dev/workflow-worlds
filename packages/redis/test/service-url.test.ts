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
  server: Server;
  deliveredRun(runId: string, ms: number): Promise<string | 'timeout'>;
}

// Every Redis World shares the BullMQ queue `__wkf_workflow`, so a worker
// from another test can deliver here too. Match on the run ID we enqueued.
async function startFlowServer(): Promise<FlowServer> {
  const deliveries: { path: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      res.writeHead(200).end();
      deliveries.push({ path: req.url ?? '', body });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    async deliveredRun(runId, ms) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const delivery = deliveries.find((d) => d.body.includes(runId));
        if (delivery) return delivery.path;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return 'timeout';
    },
  };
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

  async function enqueue(config: Parameters<typeof createWorld>[0]): Promise<string> {
    const runId = `wrun_svcurl-${Date.now()}-${Math.random()}`;
    world = createWorld(config);
    await world.start?.();
    await world.queue('__wkf_workflow_svcurl' as never, { runId } as never, {
      idempotencyKey: `svcurl-${runId}`,
    });
    return runId;
  }

  test('delivers to WORKFLOW_SERVICE_URL when baseUrl is not set', async () => {
    const flow = await startFlowServer();
    servers.push(flow.server);
    process.env.WORKFLOW_SERVICE_URL = flow.url;

    const runId = await enqueue({});

    expect(await flow.deliveredRun(runId, 10_000)).toBe('/.well-known/workflow/v1/flow');
  });

  test('delivers to baseUrl over WORKFLOW_SERVICE_URL', async () => {
    const fromConfig = await startFlowServer();
    const fromEnv = await startFlowServer();
    servers.push(fromConfig.server, fromEnv.server);
    process.env.WORKFLOW_SERVICE_URL = fromEnv.url;

    const runId = await enqueue({ baseUrl: fromConfig.url });

    expect(await fromConfig.deliveredRun(runId, 10_000)).toBe('/.well-known/workflow/v1/flow');
  });
});
