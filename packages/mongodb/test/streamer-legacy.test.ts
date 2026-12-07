import type { Streamer } from '@workflow/world';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createStreamer } from './setup.js';

const encoder = new TextEncoder();

async function readText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk);
  return text;
}

describe('streams written by 0.3.0, whose chunks have no position', () => {
  let streamer: Streamer;
  let client: MongoClient;

  beforeAll(async () => {
    ({ streamer } = await createStreamer());
    client = await new MongoClient(process.env.WORKFLOW_MONGODB_URI!).connect();
  });

  afterAll(async () => {
    await client.close();
  });

  const runPrefix = `chnk_0LEGACY${Date.now()}`;
  let legacyId = 0;
  async function insertLegacyChunk(streamName: string, text: string, eof = false) {
    await client
      .db('test-extended')
      .collection('stream_chunks')
      .insertOne({
        chunkId: `${runPrefix}${String(++legacyId).padStart(6, '0')}`,
        streamName,
        data: encoder.encode(text),
        eof,
        createdAt: new Date(),
      });
  }

  test('a reader receives chunks a 0.3.0 writer adds after it opened', async () => {
    const streamName = `test-stream-legacy-${Date.now()}`;
    await insertLegacyChunk(streamName, 'old;');
    const readPromise = readText(await streamer.streams.get('wrun_test-legacy', streamName));

    await insertLegacyChunk(streamName, 'late;');
    await insertLegacyChunk(streamName, '', true);

    expect(await readPromise).toBe('old;late;');
  }, 10_000);

  test('a 0.3.0 close keeps the positioned chunks written before it', async () => {
    const streamName = `test-stream-legacy-close-${Date.now()}`;
    const runId = 'wrun_test-legacy-close';
    const readPromise = readText(await streamer.streams.get(runId, streamName));
    await streamer.streams.write(runId, streamName, encoder.encode('new;'));
    await insertLegacyChunk(streamName, '', true);

    expect(await readPromise).toBe('new;');
    expect(await streamer.streams.getInfo(runId, streamName)).toEqual({ tailIndex: 0, done: true });
  }, 10_000);

  test('a stream mixing both kinds reads unpositioned chunks first', async () => {
    const streamName = `test-stream-mixed-${Date.now()}`;
    await insertLegacyChunk(streamName, 'old;');
    await streamer.streams.write('wrun_test-mixed', streamName, encoder.encode('new;'));
    await streamer.streams.close('wrun_test-mixed', streamName);

    const { data } = await streamer.streams.getChunks('wrun_test-mixed', streamName);
    expect(data.map(({ data }) => new TextDecoder().decode(data))).toEqual(['old;', 'new;']);
    expect(await readText(await streamer.streams.get('wrun_test-mixed', streamName))).toBe('old;new;');
  }, 10_000);
});
