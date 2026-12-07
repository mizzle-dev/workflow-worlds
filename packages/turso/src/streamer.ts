/**
 * Turso Streamer Implementation
 *
 * Implements the Streamer interface using Turso/libSQL for chunk storage
 * and polls it for chunks other processes write. An EventEmitter wakes
 * readers early when the writer is in the same process.
 */

import { EventEmitter } from 'node:events';
import type { Client, Row } from '@libsql/client';
import type {
  GetChunksOptions,
  StreamChunksResponse,
  StreamInfoResponse,
  Streamer,
} from '@workflow/world';
import { generateUlid } from './utils.js';

const POLL_INTERVAL_MS = 100;


/**
 * Represents a single chunk in a stream.
 */
interface StreamChunk {
  chunkId: string;
  data: Uint8Array;
  eof: boolean;
}

/**
 * Configuration for the streamer.
 */
export interface StreamerConfig {
  /**
   * Turso client instance.
   */
  client: Client;
}

/**
 * Converts a database row to a StreamChunk object.
 */
function rowToChunk(row: Row): StreamChunk {
  let data: Uint8Array;

  // Handle different data types from the database
  const rawData = row.data;
  if (rawData === null || rawData === undefined) {
    data = new Uint8Array(0);
  } else if (rawData instanceof ArrayBuffer) {
    data = new Uint8Array(rawData);
  } else if (ArrayBuffer.isView(rawData)) {
    data = new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
  } else if (typeof rawData === 'string') {
    data = new TextEncoder().encode(rawData);
  } else {
    // Fallback for other types
    data = new Uint8Array(0);
  }

  return {
    chunkId: row.chunk_id as string,
    data,
    eof: (row.is_eof as number) === 1,
  };
}

/**
 * Creates the Streamer implementation using Turso/libSQL.
 */
export function createStreamer(config: StreamerConfig): Streamer & {
  purgeRunStreams(runId: string): Promise<void>;
} {
  const { client } = config;

  // Wakes this process's readers when it appends to a stream. Readers poll
  // for appends made by other processes.
  const emitter = new EventEmitter<{ [key: `append:${string}`]: [] }>();

  // Increase listener limit for high-concurrency scenarios
  emitter.setMaxListeners(100);

  async function registerStream(
    runId: string,
    streamName: string
  ): Promise<void> {
    await client.execute({
      sql: `INSERT OR IGNORE INTO stream_runs (run_id, stream_name, created_at)
            VALUES (?, ?, ?)`,
      args: [runId, streamName, new Date().toISOString()],
    });
  }

  function toBytes(chunk: string | Uint8Array): Uint8Array {
    return typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
  }

  async function insertChunks(runId: string, name: string, chunks: Uint8Array[]): Promise<void> {
    if (chunks.length === 0) return;
    const nowStr = new Date().toISOString();
    // Allocate every ID before writing so the batch keeps its order.
    const written = chunks.map((data) => ({ chunkId: `chnk_${generateUlid()}`, data }));
    // A chunk for a run whose data was purged is dropped: the guard and the
    // purge's `expired_at` commit in SQLite's single writer, so a chunk is
    // either refused here or written before the purge deletes it.
    const results = await client.batch(
      written.map(({ chunkId, data }) => ({
        sql: `INSERT INTO stream_chunks (chunk_id, stream_name, data, is_eof, created_at)
              SELECT ?, ?, ?, 0, ?
              WHERE NOT EXISTS (SELECT 1 FROM workflow_runs WHERE run_id = ? AND expired_at IS NOT NULL)`,
        args: [chunkId, name, data, nowStr, runId],
      })),
      'write'
    );
    if (results.some((result) => result.rowsAffected === 0)) return;
    emitter.emit(`append:${name}`);
  }

  /**
   * Data chunks only, in commit order, up to the first EOF marker. A producer that
   * retries its close can append rows after the first EOF; readers ignore them.
   */
  async function loadDataChunks(name: string): Promise<{ chunks: StreamChunk[]; done: boolean }> {
    const result = await client.execute({
      sql: `SELECT * FROM stream_chunks WHERE stream_name = ? ORDER BY rowid ASC`,
      args: [name],
    });
    const chunks: StreamChunk[] = [];
    for (const row of result.rows) {
      const chunk = rowToChunk(row);
      if (chunk.eof) return { chunks, done: true };
      chunks.push(chunk);
    }
    return { chunks, done: false };
  }

  const streams: Streamer['streams'] = {
    /**
     * Writes a chunk of data to a named stream.
     */
    async write(runId: string, name: string, chunk: string | Uint8Array): Promise<void> {
      const resolvedRunId = await runId;
      await registerStream(resolvedRunId, name);
      await insertChunks(resolvedRunId, name, [toBytes(chunk)]);
    },

    /**
     * Writes several chunks to a named stream in one batch.
     */
    async writeMulti(
      runId: string,
      name: string,
      chunks: (string | Uint8Array)[]
    ): Promise<void> {
      const resolvedRunId = await runId;
      await registerStream(resolvedRunId, name);
      await insertChunks(resolvedRunId, name, chunks.map(toBytes));
    },

    /**
     * Signals the end of a stream.
     */
    async close(runId: string, name: string): Promise<void> {
      await registerStream(await runId, name);

      const chunkId = `chnk_${generateUlid()}`;
      const nowStr = new Date().toISOString();

      // Store EOF marker
      await client.execute({
        sql: `INSERT INTO stream_chunks (chunk_id, stream_name, data, is_eof, created_at)
              VALUES (?, ?, NULL, 1, ?)`,
        args: [chunkId, name, nowStr],
      });

      emitter.emit(`append:${name}`);
    },

    async list(runId: string): Promise<string[]> {
      const result = await client.execute({
        sql: `SELECT stream_name FROM stream_runs
              WHERE run_id = ?
              ORDER BY stream_name ASC`,
        args: [runId],
      });
      return result.rows.map((row) => row.stream_name as string);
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
        data: page.map((chunk, i) => ({ index: start + i, data: Uint8Array.from(chunk.data) })),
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

      // SQLite assigns rowids in commit order, so a reader that resumes after
      // the last rowid it read can't miss a chunk that committed late.
      let cursor = 0;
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
              const { rows } = await client.execute({
                sql: `SELECT rowid, * FROM stream_chunks
                      WHERE stream_name = ? AND rowid > ?
                      ORDER BY rowid ASC`,
                args: [name, cursor],
              });
              let enqueued = false;
              for (const row of rows) {
                if (finished) return;
                const chunk = rowToChunk(row);
                cursor = Number(row.rowid);
                if (chunk.eof) {
                  finish();
                  controller.close();
                  return;
                }
                if (toSkip > 0) {
                  toSkip--;
                } else if (chunk.data.byteLength > 0) {
                  controller.enqueue(Uint8Array.from(chunk.data));
                  enqueued = true;
                }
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
   * Empties a purged run's streams and leaves each one closed. Each data row
   * becomes an end marker in place rather than being deleted: a reader
   * resumes after the last rowid it read, and freed rowids are reused, so a
   * marker written into the gap could sit behind it and never be seen.
   */
  async function purgeRunStreams(runId: string): Promise<void> {
    const names = await streams.list(runId);
    if (names.length === 0) return;
    const nowStr = new Date().toISOString();
    await client.batch(
      names.flatMap((name) => [
        {
          sql: 'UPDATE stream_chunks SET data = NULL, is_eof = 1 WHERE stream_name = ? AND is_eof = 0',
          args: [name],
        },
        {
          sql: `INSERT INTO stream_chunks (chunk_id, stream_name, data, is_eof, created_at)
                VALUES (?, ?, NULL, 1, ?)`,
          args: [`chnk_${generateUlid()}`, name, nowStr],
        },
      ]),
      'write'
    );
    for (const name of names) emitter.emit(`append:${name}`);
  }

  return { streams, purgeRunStreams };
}
