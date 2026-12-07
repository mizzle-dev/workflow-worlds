/**
 * Queue delivery authentication (`queueAuthMode: 'loopback'`).
 *
 * The runtime refuses a delivery to the flow route unless its
 * `QUEUE_AUTH_HEADER` matches a key registered with `setQueueAuthKeySource()`.
 * The queue workers that send deliveries often run in other processes, or on
 * other machines, so every process must arrive at the same key:
 *
 * 1. `queueAuthSecret` in the config, or
 * 2. the `WORKFLOW_QUEUE_AUTH_SECRET` environment variable, or
 * 3. a random key stored in the World's own backend, created by whichever
 *    process gets there first and read by every other one.
 *
 * A secret is hashed into a key, because the runtime only reloads keys of
 * `generateQueueAuthKey()`'s shape.
 */

import { createHash } from 'node:crypto';
import {
  generateQueueAuthKey,
  globalSingleton,
  isQueueAuthRefusal,
  isWellFormedQueueAuthKey,
  QUEUE_AUTH_HEADER,
  setQueueAuthKeySource,
} from '@workflow/utils';
import { debug } from './utils.js';

export const QUEUE_AUTH_SECRET_ENV = 'WORKFLOW_QUEUE_AUTH_SECRET';

const MIN_SECRET_LENGTH = 32;

/** A forged delivery makes the receiving side reload; this caps how often. */
const RELOAD_INTERVAL_MS = 250;

export interface QueueAuthConfig {
  /**
   * Shared secret every process of the app uses to authenticate queue
   * deliveries: at least 32 characters. Set the same value on the app and on
   * every worker. Default: `WORKFLOW_QUEUE_AUTH_SECRET`, then a key generated
   * and stored in the World's backend.
   */
  queueAuthSecret?: string;
}

/**
 * Returns the key stored in the backend, storing `candidate` first when there
 * is none. Concurrent callers in any process must all get the same key.
 */
export type QueueAuthKeyStore = (candidate: string) => Promise<string>;

export interface QueueAuth {
  /** The header every delivery to the flow route carries. */
  headers(): Promise<Record<string, string>>;
  /** Reloads the key after the app refused a delivery with it. */
  onResponse(response: Response): Promise<void>;
  close(): void;
}

interface KeyState {
  key: string | undefined;
  load: () => Promise<string>;
  loading: Promise<string | undefined> | undefined;
  lastReloadAt: number;
  users: number;
}

const keyStates = () =>
  globalSingleton('@workflow-worlds/queueAuthKeys', 1, () => ({
    byId: new Map<string, KeyState>(),
  }));

function resolveSecret(config: QueueAuthConfig): string | undefined {
  const secret =
    config.queueAuthSecret ?? (process.env[QUEUE_AUTH_SECRET_ENV] || undefined);
  if (secret !== undefined && secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `The queue auth secret (queueAuthSecret or ${QUEUE_AUTH_SECRET_ENV}) must be at least ${MIN_SECRET_LENGTH} characters`
    );
  }
  return secret;
}

function keyFromSecret(secret: string): string {
  return createHash('sha256')
    .update('workflow-worlds/queue-auth/v1\0')
    .update(secret)
    .digest('base64url');
}

function parseStoredKey(value: unknown): string {
  if (!isWellFormedQueueAuthKey(value as string)) {
    throw new Error(
      'The queue auth key stored in the backend is malformed; delete it and a new one is created'
    );
  }
  return value as string;
}

function reload(state: KeyState): Promise<string | undefined> {
  state.loading ??= state
    .load()
    .then(
      (key) => (state.key = key),
      (error) => {
        debug('Could not load the queue auth key:', String(error));
        return state.key;
      }
    )
    .finally(() => {
      state.loading = undefined;
    });
  return state.loading;
}

/**
 * Registers this process's key for the backend `storeId` and returns what
 * the sending side needs. Worlds on one backend in one process share a key.
 */
export function createQueueAuth(
  storeId: string,
  config: QueueAuthConfig,
  store: QueueAuthKeyStore
): QueueAuth {
  const secret = resolveSecret(config);
  const fixedKey = secret === undefined ? undefined : keyFromSecret(secret);
  const id = fixedKey === undefined ? storeId : `secret:${fixedKey}`;
  const load = fixedKey === undefined
    ? async () => parseStoredKey(await store(generateQueueAuthKey()))
    : async () => fixedKey;

  const { byId } = keyStates();
  let state = byId.get(id);
  if (!state) {
    const created: KeyState = {
      key: fixedKey,
      load,
      loading: undefined,
      lastReloadAt: Number.NEGATIVE_INFINITY,
      users: 0,
    };
    byId.set(id, created);
    setQueueAuthKeySource(id, {
      current: () => created.key,
      reload: async () => {
        const now = Date.now();
        if (!created.loading && now - created.lastReloadAt < RELOAD_INTERVAL_MS) {
          return created.key;
        }
        created.lastReloadAt = now;
        return reload(created);
      },
    });
    state = created;
  }
  // The newest World's backend client: an older World may have closed its own.
  state.load = load;
  state.users++;
  const shared = state;
  let closed = false;

  return {
    async headers() {
      const key = shared.key ?? (await reload(shared));
      if (key === undefined) {
        throw new Error('No queue auth key: the backend could not be read');
      }
      return { [QUEUE_AUTH_HEADER]: key };
    },
    async onResponse(response) {
      if (isQueueAuthRefusal(response)) {
        debug('The app refused a delivery as unauthenticated; reloading the queue auth key');
        await reload(shared);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (--shared.users === 0) {
        byId.delete(id);
        setQueueAuthKeySource(id, undefined);
      }
    },
  };
}
