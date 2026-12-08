/**
 * Shared test setup for Turso World
 *
 * This file is loaded by vitest's setupFiles config.
 * It manages the test database lifecycle and runs migrations.
 */

import { unlinkSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { beforeAll, afterAll } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Test database file paths
const testDbPath = join(__dirname, '..', 'test.db');
const extendedTestDbPath = join(__dirname, '..', 'test-extended.db');
const migrationsPath = join(__dirname, '..', 'src', 'drizzle', 'migrations');

let extendedClient: Client | undefined;
const secondClients: Client[] = [];

/**
 * Runs Drizzle migrations on a database client.
 */
async function runMigrations(client: Client): Promise<void> {
  await client.execute('PRAGMA journal_mode = WAL');
  await client.execute('PRAGMA busy_timeout = 5000');
  const db = drizzle(client);
  await migrate(db, {
    migrationsFolder: migrationsPath,
    migrationsTable: 'workflow_migrations',
  });
}

beforeAll(async () => {
  // Clean up any existing test databases
  if (existsSync(testDbPath)) {
    unlinkSync(testDbPath);
  }
  if (existsSync(extendedTestDbPath)) {
    unlinkSync(extendedTestDbPath);
  }

  // Set environment variables for the standard test
  process.env.WORKFLOW_TURSO_DATABASE_URL = `file:${testDbPath}`;

  // Run migrations on the main test database
  const client = createClient({ url: `file:${testDbPath}` });
  await runMigrations(client);
  await client.close();
}, 30_000);

afterAll(async () => {
  try {
    for (const client of secondClients.splice(0)) client.close();
    if (extendedClient) {
      extendedClient.close();
      extendedClient = undefined;
    }
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(extendedTestDbPath)) {
      unlinkSync(extendedTestDbPath);
    }
  } catch {
    // Ignore cleanup errors
  }
});

async function getExtendedClient(): Promise<Client> {
  if (!extendedClient) {
    extendedClient = createClient({
      url: `file:${extendedTestDbPath}`,
    });
    // Run migrations
    await runMigrations(extendedClient);
  }
  return extendedClient;
}

export const worldPath = join(__dirname, '..', 'dist', 'index.js');

export async function createStorage() {
  const mod = await import(join(__dirname, '..', 'dist', 'storage.js'));
  const client = await getExtendedClient();
  const storage = mod.createStorage({ client });
  return { storage };
}

/**
 * Storage on its own libSQL client for the extended database, so two storages
 * race across connections the way two processes would.
 */
export async function createSecondStorage() {
  await getExtendedClient();
  const mod = await import(join(__dirname, '..', 'dist', 'storage.js'));
  const client = createClient({ url: `file:${extendedTestDbPath}` });
  await client.execute('PRAGMA busy_timeout = 5000');
  secondClients.push(client);
  return { storage: mod.createStorage({ client }) };
}

export async function setRunSpecVersion(runId: string, specVersion: number) {
  const client = await getExtendedClient();
  await client.execute({
    sql: 'UPDATE workflow_runs SET spec_version = ? WHERE run_id = ?',
    args: [specVersion, runId],
  });
}

export async function createStreamer() {
  const mod = await import(join(__dirname, '..', 'dist', 'streamer.js'));
  const client = await getExtendedClient();
  const streamer = mod.createStreamer({ client });
  return { streamer };
}

/** The World itself, so the purge reaches the streamer the way it does in production. */
export async function createRetentionWorld() {
  const mod = await import(join(__dirname, '..', 'dist', 'index.js'));
  await getExtendedClient();
  const world = mod.createWorld({ databaseUrl: `file:${extendedTestDbPath}` });
  return { world, cleanup: () => world.close() };
}
