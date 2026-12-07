/**
 * MongoDB Streamer Implementation
 *
 * This file implements the Streamer interface using MongoDB for storage.
 * Readers poll for new chunks, and change streams or same-process writes
 * wake them early.
 */

import { EventEmitter } from 'node:events';
import type {
  GetChunksOptions,
  StreamChunksResponse,
  StreamInfoResponse,
  Streamer,
} from '@workflow/world';
import { MongoBulkWriteError, MongoClient } from 'mongodb';
import { debug, generateUlid } from './utils.js';

const POLL_INTERVAL_MS = 100;


/**
 * Represents a single chunk in a stream.
 */
interface StreamChunk {
  chunkId: string;
  streamName: string;
  /**
   * The chunk's position in its stream, from 1, claimed by the insert that
   * stores it. Chunks written before positions existed have none.
   */
  seq?: number;
  data: Uint8Array;
  eof: boolean;
  createdAt: Date;
}

interface StreamRun {
  runId: string;
  streamName: string;
  createdAt: Date;
}

/**
 * Configuration for the streamer.
 */
export interface StreamerConfig {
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
   * Whether to use MongoDB Change Streams for real-time updates.
   * Default: true (falls back to polling if change streams not available)
   */
  useChangeStreams?: boolean;
}

/**
 * Creates the Streamer implementation using MongoDB.
 */
export async function createStreamer(config: StreamerConfig = {}): Promise<{
  streamer: Streamer;
  purgeRunStreams: (runId: string) => Promise<void>;
  client: MongoClient;
  close: () => Promise<void>;
}> {
  // Get or create MongoDB client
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
  const chunksCollection = db.collection<StreamChunk>('stream_chunks');
  const streamRunsCollection = db.collection<StreamRun>('stream_runs');
  const runsCollection = db.collection<{ runId: string; expiredAt?: Date }>('runs');

  // Create indexes
  await Promise.all([
    // Serves both cursors of a reader and the stream-order reads.
    chunksCollection.createIndex({ streamName: 1, seq: 1, chunkId: 1 }),
    chunksCollection.createIndex({ chunkId: 1 }, { unique: true }),
    chunksCollection.createIndex(
      { streamName: 1, seq: 1 },
      { unique: true, partialFilterExpression: { seq: { $exists: true } } }
    ),
    streamRunsCollection.createIndex({ runId: 1 }),
    streamRunsCollection.createIndex({ runId: 1, streamName: 1 }, { unique: true }),
  ]);

  // Wakes readers when this process, or a change stream, sees an append.
  // Readers poll for the rest, since a standalone server has no change streams.
  const emitter = new EventEmitter<{ [key: `append:${string}`]: [] }>();
  emitter.setMaxListeners(100);

  // Set up MongoDB change stream for real-time updates (if enabled)
  const useChangeStreams = config.useChangeStreams !== false;
  let changeStream: any;
  let changeStreamDisabled = false;

  if (useChangeStreams) {
    try {
      changeStream = chunksCollection.watch([], { fullDocument: 'updateLookup' });

      changeStream.on('change', (change: any) => {
        if (change.operationType === 'insert' && change.fullDocument) {
          emitter.emit(`append:${(change.fullDocument as StreamChunk).streamName}`);
        }
      });

      changeStream.on('error', async () => {
        // Only log once and disable change streams
        if (!changeStreamDisabled) {
          changeStreamDisabled = true;
          debug('Change streams not available (replica set required), polling for chunks');
          try {
            await changeStream.close();
          } catch {
            // Ignore close errors
          }
          changeStream = null;
        }
      });
    } catch {
      debug('Change streams not available, polling for chunks');
    }
  }

  async function registerStream(runId: string, streamName: string): Promise<void> {
    await streamRunsCollection.updateOne(
      { runId, streamName },
      {
        $setOnInsert: {
          runId,
          streamName,
          createdAt: new Date(),
        },
      },
      { upsert: true }
    );
  }

  /** Chunk data as bytes, whether it came back as BSON Binary or a Buffer. */
  function chunkBytes(data: unknown): Uint8Array {
    if (data instanceof Uint8Array) return data;
    if (data && typeof (data as { value?: unknown }).value === 'function') {
      return new Uint8Array((data as { value: () => Uint8Array }).value());
    }
    return new Uint8Array((data as { buffer?: ArrayBuffer })?.buffer ?? new ArrayBuffer(0));
  }

  /**
   * Appends chunks at the next free positions. The unique `(streamName, seq)`
   * index settles writers that race for a position: the loser re-reads the
   * last position and retries the chunks it has not stored. A position
   * therefore exists only once its chunk is stored, so positions have no
   * gaps and readers can wait for the next one.
   */
  async function appendChunks(name: string, parts: { data: Uint8Array; eof: boolean }[]): Promise<void> {
    let pending = parts;
    while (pending.length > 0) {
      const last = await chunksCollection.findOne(
        { streamName: name, seq: { $exists: true } },
        { sort: { seq: -1 }, projection: { seq: 1 } }
      );
      const next = (last?.seq ?? 0) + 1;
      const docs: StreamChunk[] = pending.map(({ data, eof }, i) => ({
        chunkId: `chnk_${generateUlid()}`,
        streamName: name,
        seq: next + i,
        data,
        eof,
        createdAt: new Date(),
      }));
      try {
        await chunksCollection.insertMany(docs, { ordered: true });
        pending = [];
      } catch (error) {
        if (!(error instanceof MongoBulkWriteError) || error.code !== 11000) throw error;
        pending = pending.slice(error.insertedCount);
      }
    }
    emitter.emit(`append:${name}`);
  }

  /**
   * Empties what a write stored for a run whose data was purged: a step still
   * running when its run ended must not leave data. The purge stamps the
   * run's `expiredAt` before its last pass over the streams, so either that
   * pass empties these or this check sees the stamp.
   */
  async function dropIfPurged(runId: string, name: string): Promise<void> {
    if (await runsCollection.findOne({ runId, expiredAt: { $exists: true } }, { projection: { _id: 1 } })) {
      await purgeStreams([name]);
    }
  }

  function toBytes(chunk: string | Uint8Array): Uint8Array {
    return typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
  }

  /**
   * Data chunks in stream order, and whether the stream is closed. A
   * positioned EOF ends the stream: a redelivered writer can append after it,
   * and readers ignore that. An EOF written by 0.3.0 has no position and sorts
   * before every positioned chunk, so it marks the stream closed without
   * cutting off the chunks after it.
   */
  async function loadDataChunks(name: string): Promise<{ chunks: Uint8Array[]; done: boolean }> {
    const docs = await chunksCollection
      .find({ streamName: name })
      .sort({ seq: 1, chunkId: 1 })
      .toArray();
    const chunks: Uint8Array[] = [];
    let done = false;
    for (const doc of docs) {
      if (!doc.eof) {
        chunks.push(chunkBytes(doc.data));
        continue;
      }
      done = true;
      if (doc.seq != null) break;
    }
    return { chunks, done };
  }

  const streams: Streamer['streams'] = {
    /**
     * Writes a chunk of data to a named stream.
     */
    async write(runId: string, name: string, chunk: string | Uint8Array): Promise<void> {
      // Await runId if it's a promise (ensures proper ordering)
      const resolvedRunId = await runId;
      await registerStream(resolvedRunId, name);
      await appendChunks(name, [{ data: toBytes(chunk), eof: false }]);
      await dropIfPurged(resolvedRunId, name);
    },

    /**
     * Writes several chunks to a named stream in one insert.
     */
    async writeMulti(
      runId: string,
      name: string,
      chunks: (string | Uint8Array)[]
    ): Promise<void> {
      const resolvedRunId = await runId;
      await registerStream(resolvedRunId, name);
      await appendChunks(name, chunks.map((chunk) => ({ data: toBytes(chunk), eof: false })));
      await dropIfPurged(resolvedRunId, name);
    },

    /**
     * Signals the end of a stream.
     */
    async close(runId: string, name: string): Promise<void> {
      await registerStream(await runId, name);
      await appendChunks(name, [{ data: new Uint8Array(0), eof: true }]);
    },

    async list(runId: string): Promise<string[]> {
      const streamRuns = await streamRunsCollection
        .find({ runId })
        .sort({ streamName: 1 })
        .toArray();
      return streamRuns.map((streamRun) => streamRun.streamName);
    },

    async getChunks(
      _runId: string,
      name: string,
      options?: GetChunksOptions
    ): Promise<StreamChunksResponse> {
      const limit = options?.limit ?? 100;
      const start = options?.cursor ? Number.parseInt(options.cursor, 10) || 0 : 0;
      const { chunks, done } = await loadDataChunks(name);
      const page = chunks.slice(start, start + limit);
      const hasMore = start + page.length < chunks.length;
      return {
        data: page.map((data, i) => ({ index: start + i, data })),
        cursor: hasMore ? String(start + page.length) : null,
        hasMore,
        done,
      };
    },

    async getInfo(_runId: string, name: string): Promise<StreamInfoResponse> {
      const { chunks, done } = await loadDataChunks(name);
      return { tailIndex: chunks.length - 1, done };
    },

    /**
     * Returns a ReadableStream for consuming stream data.
     */
    async get(
      _runId: string,
      name: string,
      requestedStartIndex = 0
    ): Promise<ReadableStream<Uint8Array>> {
      // A negative start counts back from the current end of the stream.
      let toSkip = requestedStartIndex;
      if (toSkip < 0) {
        const { chunks } = await loadDataChunks(name);
        toSkip = Math.max(0, chunks.length + toSkip);
      }

      // Chunks without a position, written by earlier versions, sort first by
      // chunk ID. The reader keeps a cursor for each kind, so it also sees
      // chunks that an earlier version writes while this reader is open.
      let lastSeq = 0;
      let lastLegacyChunkId = '';
      let appended = false;
      let finished = false;
      let wake: (() => void) | undefined;
      const onAppend = () => {
        appended = true;
        wake?.();
      };
      const finish = () => {
        finished = true;
        emitter.off(`append:${name}`, onAppend);
        wake?.();
      };
      emitter.on(`append:${name}`, onAppend);

      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            while (!finished) {
              appended = false;
              const rows = await chunksCollection
                .find({
                  streamName: name,
                  $or: [
                    { seq: { $gt: lastSeq } },
                    { seq: { $exists: false }, chunkId: { $gt: lastLegacyChunkId } },
                  ],
                })
                .sort({ seq: 1, chunkId: 1 })
                .toArray();
              let enqueued = false;
              let closed = false;
              for (const row of rows) {
                if (finished) return;
                if (row.seq == null) {
                  lastLegacyChunkId = row.chunkId;
                } else {
                  // The chunk before this one has not committed yet.
                  if (row.seq !== lastSeq + 1) break;
                  lastSeq = row.seq;
                }
                if (row.eof) {
                  // Every position before this one has been read.
                  if (row.seq != null) {
                    finish();
                    controller.close();
                    return;
                  }
                  closed = true;
                  continue;
                }
                const data = chunkBytes(row.data);
                if (toSkip > 0) {
                  toSkip--;
                } else if (data.byteLength > 0) {
                  controller.enqueue(Uint8Array.from(data));
                  enqueued = true;
                }
              }
              if (closed) {
                finish();
                controller.close();
                return;
              }
              if (enqueued) return;
              // Writers in another process can't signal this emitter, so poll.
              if (!appended && !finished) {
                await new Promise<void>((resolve) => {
                  const timer = setTimeout(resolve, POLL_INTERVAL_MS);
                  wake = () => {
                    clearTimeout(timer);
                    resolve();
                  };
                });
                wake = undefined;
              }
            }
          } catch (error) {
            finish();
            throw error;
          }
        },

        cancel() {
          finish();
        },
      });
    },
  };

  /**
   * Empties a purged run's streams and leaves each one closed. Each data
   * chunk becomes an end marker in place rather than being deleted: a reader
   * waits for the position after the last one it read, so deleting positions
   * would leave it waiting forever.
   */
  async function purgeRunStreams(runId: string): Promise<void> {
    await purgeStreams(await streams.list(runId));
  }

  async function purgeStreams(names: string[]): Promise<void> {
    for (const name of names) {
      await chunksCollection.updateMany(
        { streamName: name, eof: false },
        { $set: { data: new Uint8Array(0), eof: true } }
      );
      await appendChunks(name, [{ data: new Uint8Array(0), eof: true }]);
    }
  }

  return {
    streamer: { streams },
    purgeRunStreams,
    client,
    close: async () => {
      if (changeStream) {
        await changeStream.close();
      }
      if (!config.client) {
        await client.close();
      }
    },
  };
}
