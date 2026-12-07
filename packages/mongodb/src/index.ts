/**
 * MongoDB World Implementation
 *
 * This is a complete MongoDB-backed World implementation.
 */

import { globalSingleton } from '@workflow/utils';
import { mintedSpecVersion, type Storage, type Streamer, type World } from '@workflow/world';
import { MongoClient } from 'mongodb';
import { createQueue, storeQueueAuthKey, type QueueConfig } from './queue.js';
import { createQueueAuth } from './queue-auth.js';
import { createStorage, type MongoStorageConfig } from './storage.js';
import { createStreamer, type StreamerConfig } from './streamer.js';
import { debug } from './utils.js';

// Process-wide client cache, shared across createWorld() calls and across
// every copy of this module a bundler produces.
const { clients: clientCache } = globalSingleton('@workflow-worlds/mongodb//connections', 1, () => ({
  clients: new Map<string, MongoClient>(),
}));

function getOrCreateClient(mongoUri: string): MongoClient {
  let client = clientCache.get(mongoUri);
  if (!client) {
    client = new MongoClient(mongoUri);
    clientCache.set(mongoUri, client);
  }
  return client;
}

/**
 * Configuration for the MongoDB world.
 */
export interface MongoDBWorldConfig extends QueueConfig, StreamerConfig, MongoStorageConfig {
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
}

/**
 * Decides synchronously whether this MongoDB World declares the spec 9
 * in-band writer fence capability. Multi-document transactions require a
 * replica set or sharded cluster; priority is config > env > URI inference.
 */
export function declaresInBandFence(
  config: Pick<MongoDBWorldConfig, 'inBandFence'>,
  uri: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (config.inBandFence !== undefined) return config.inBandFence;
  const envVal = env.WORKFLOW_MONGODB_IN_BAND_FENCE;
  if (envVal !== undefined) return envVal === 'true';
  return uri.startsWith('mongodb+srv://') || /[?&]replicaSet=/.test(uri);
}

/**
 * Creates a MongoDB World instance.
 *
 * This implementation uses MongoDB for:
 * - Storage: Runs, steps, events, and hooks
 * - Queue: TTL-based idempotency tracking
 * - Streaming: Real-time output via change streams
 */
export function createWorld(config: MongoDBWorldConfig = {}): World {
  // Create a shared MongoDB client for all components
  const mongoUri = config.mongoUrl
    ?? process.env.WORKFLOW_MONGODB_URI
    ?? 'mongodb://localhost:27017';
  const databaseName = config.databaseName
    ?? process.env.WORKFLOW_MONGODB_DATABASE_NAME
    ?? 'workflow';

  // Determine useChangeStreams: config > env var > default (true)
  const useChangeStreams = config.useChangeStreams
    ?? (process.env.WORKFLOW_MONGODB_CHANGE_STREAMS !== undefined
      ? process.env.WORKFLOW_MONGODB_CHANGE_STREAMS === 'true'
      : true);

  const inBandFence = declaresInBandFence(config, mongoUri);
  // Rate limits, force claim and start Hook admission all need multi-document transactions (a replica set or sharded cluster).
  const capabilities = inBandFence
    ? ({
        inBandFence: true,
        maxConcurrency: true,
        rateLimits: true,
        hookRetention: { active: true },
        hookForceClaim: true,
        atomicStartHook: { active: true },
      } as const)
    : ({ maxConcurrency: true, hookRetention: { active: true } } as const);

  const client = getOrCreateClient(mongoUri);

  debug('Creating world with:', {
    mongoUri: mongoUri.replace(/\/\/[^:]+:[^@]+@/, '//***:***@'), // Hide credentials
    databaseName,
    useChangeStreams,
    inBandFence,
  });

  // Override config with resolved values
  const resolvedConfig = { ...config, useChangeStreams, inBandFence };

  // Registered now, not on first use: this process's flow route checks
  // deliveries before anything else touches the database. Kept independent of
  // ensureInitialized() so a transient outage on a forged request cannot poison
  // World initialization.
  const queueAuth = createQueueAuth(
    JSON.stringify(['mongodb', mongoUri, databaseName]),
    config,
    async (candidate) => {
      await client.connect();
      return storeQueueAuthKey(client, databaseName, candidate);
    }
  );

  // Track initialization
  let initPromise: Promise<{
    storage: Storage;
    queue: any;
    streamer: Streamer;
    startQueue: () => Promise<void>;
    closeQueue: () => Promise<void>;
  }> | null = null;

  // Lazy initialization
  function ensureInitialized() {
    if (!initPromise) {
      initPromise = (async () => {
        debug('Connecting to MongoDB...');
        await client.connect();
        debug('Connected. Initializing components...');

        const streamerResult = await createStreamer({ ...resolvedConfig, client, databaseName });
        let storageResult: Awaited<ReturnType<typeof createStorage>>;
        let queueResult: Awaited<ReturnType<typeof createQueue>>;
        try {
          [storageResult, queueResult] = await Promise.all([
            createStorage({
              ...resolvedConfig,
              client,
              databaseName,
              purgeRunStreams: streamerResult.purgeRunStreams,
            }),
            createQueue({ ...resolvedConfig, client, databaseName }, queueAuth),
          ]);
        } catch (error) {
          await streamerResult.close().catch(() => {});
          throw error;
        }

        debug('Initialization complete');

        return {
          storage: storageResult.storage,
          queue: queueResult.queue,
          streamer: streamerResult.streamer,
          startQueue: queueResult.start,
          closeQueue: queueResult.close,
        };
      })().catch((error) => {
        initPromise = null;
        throw error;
      });
    }
    return initPromise;
  }

  const storage = async (): Promise<Storage> => (await ensureInitialized()).storage;
  const streams = async () => (await ensureInitialized()).streamer.streams;

  return {
    specVersion: mintedSpecVersion(process.env, { inBandFence, rateLimits: inBandFence }),
    capabilities,

    // =========================================================================
    // STORAGE
    // =========================================================================
    runs: {
      get: (async (id: string, params?: any) =>
        (await storage()).runs.get(id, params)) as Storage['runs']['get'],
      list: (async (params?: any) =>
        (await storage()).runs.list(params)) as Storage['runs']['list'],
    },

    steps: {
      get: (async (runId: string, stepId: string, params?: any) =>
        (await storage()).steps.get(runId, stepId, params)) as Storage['steps']['get'],
      list: (async (params: any) =>
        (await storage()).steps.list(params)) as Storage['steps']['list'],
    },

    events: {
      create: (async (runId: string | null, data: any, params?: any) =>
        (await storage()).events.create(runId as string, data, params)) as Storage['events']['create'],
      get: async (runId, eventId, params) =>
        (await storage()).events.get(runId, eventId, params),
      list: async (params) => (await storage()).events.list(params),
      listByCorrelationId: async (params) =>
        (await storage()).events.listByCorrelationId(params),
    },

    hooks: {
      get: async (hookId, params) => (await storage()).hooks.get(hookId, params),
      getByToken: async (token, params) =>
        (await storage()).hooks.getByToken(token, params),
      list: async (params) => (await storage()).hooks.list(params),
    },

    // =========================================================================
    // QUEUE
    // =========================================================================
    queueAuthMode: 'loopback',

    async getDeploymentId() {
      const { queue } = await ensureInitialized();
      return queue.getDeploymentId();
    },

    async queue(queueName, message, opts) {
      const { queue } = await ensureInitialized();
      return queue.queue(queueName, message, opts);
    },

    createQueueHandler(prefix, handler) {
      // This needs to return synchronously, so we create the handler immediately
      // but it will initialize MongoDB on first use
      let queueHandler: ((req: Request) => Promise<Response>) | null = null;
      return async (req: Request) => {
        if (!queueHandler) {
          const { queue } = await ensureInitialized();
          queueHandler = queue.createQueueHandler(prefix, handler);
        }
        return queueHandler!(req);
      };
    },

    // =========================================================================
    // STREAMER
    // =========================================================================
    streams: {
      write: async (runId, name, chunk) => (await streams()).write(runId, name, chunk),
      writeMulti: async (runId, name, chunks) =>
        (await streams()).writeMulti!(runId, name, chunks),
      close: async (runId, name) => (await streams()).close(runId, name),
      get: async (runId, name, startIndex) => (await streams()).get(runId, name, startIndex),
      list: async (runId) => (await streams()).list(runId),
      getChunks: async (runId, name, options) =>
        (await streams()).getChunks(runId, name, options),
      getInfo: async (runId, name) => (await streams()).getInfo(runId, name),
    },

    /**
     * Start the World as a worker that processes queue messages.
     * Without calling start(), the World will only store data but not process anything.
     */
    async start(): Promise<void> {
      const { startQueue } = await ensureInitialized();
      await startQueue();
    },

    /**
     * Stops the queue worker. The MongoDB client is shared process-wide and
     * stays open for other World instances.
     */
    async close(): Promise<void> {
      queueAuth.close();
      if (!initPromise) return;
      const { closeQueue } = await initPromise;
      await closeQueue();
    },
  };
}

// Default export for WORKFLOW_TARGET_WORLD environment variable
export default createWorld;

// Re-export types for convenience
export { type QueueConfig } from './queue.js';
export { type StreamerConfig } from './streamer.js';
export { type MongoStorageConfig } from './storage.js';
