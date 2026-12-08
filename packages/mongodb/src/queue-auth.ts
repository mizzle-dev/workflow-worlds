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

/** Maximum deliveries to try when the app refuses them with a marked 401. */
export const QUEUE_AUTH_MAX_REFUSAL_RETRIES = 3;

/** Short delay before retrying after a marked 401 and key reload. */
export const QUEUE_AUTH_REFUSAL_RETRY_DELAY_MS = 500;

const MIN_SECRET_LENGTH = 32;

/** A forged delivery or refusal makes a process reload; this caps how often. */
const RELOAD_INTERVAL_MS = 250;

/**
 * Maximum age of a backend-stored key in memory before the process re-reads it
 * from storage. Bounds how long a deleted or rotated key stays accepted.
 */
const KEY_TTL_MS = 60_000;

/** Caps how long a caller waits on a backend key read. */
const STORE_TIMEOUT_MS = 5_000;

/**
 * Sentinel returned to `@workflow/utils` when no key is loaded.
 * Passing `undefined` to `isQueueAuthKey(value, expected)` triggers its
 * `expected = getQueueAuthKey()` default parameter; passing `null` fails its
 * `typeof expected !== 'string'` check and unconditionally rejects every value.
 */
const NO_KEY = null as unknown as string;

export interface QueueAuthConfig {
  /**
   * Shared secret every process of the app uses to authenticate queue
   * deliveries: at least 32 non-whitespace characters. Set the same value on the
   * app and on every worker. Default: `WORKFLOW_QUEUE_AUTH_SECRET`, then a key
   * generated and stored in the World's backend.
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
  /**
   * Reloads the key (rate-limited) when the app answered with a marked 401
   * queue auth refusal, and returns whether the response was such a refusal.
   */
  onResponse(response: Response): Promise<boolean>;
  close(): void;
}

class MalformedKeyError extends Error {}

interface KeyState {
  key: string | undefined;
  loadedAt: number;
  isFixed: boolean;
  loaders: Array<() => Promise<string>>;
  /** Whether a backend read is currently active; prevents overlapping reads across timeouts. */
  inFlight: boolean;
  /** Active bounded waiters; entries remove themselves on timeout so stalled reads cannot leak memory. */
  waiters: Set<(value: string | undefined) => void>;
  lastReloadAt: number;
}

const keyStates = () =>
  globalSingleton('@workflow-worlds/queueAuthKeys', 1, () => ({
    byId: new Map<string, KeyState>(),
  }));

function monotonicNow(): number {
  return performance.now();
}

function resolveSecret(config: QueueAuthConfig): string | undefined {
  const raw =
    config.queueAuthSecret !== undefined
      ? config.queueAuthSecret
      : process.env[QUEUE_AUTH_SECRET_ENV];
  if (raw === undefined) {
    return undefined;
  }
  if (raw.replace(/\s+/g, '').length < MIN_SECRET_LENGTH) {
    throw new Error(
      `The queue auth secret (queueAuthSecret or ${QUEUE_AUTH_SECRET_ENV}) must contain at least ${MIN_SECRET_LENGTH} non-whitespace characters`
    );
  }
  return raw;
}

function keyFromSecret(secret: string): string {
  return createHash('sha256')
    .update('workflow-worlds/queue-auth/v1\0')
    .update(secret)
    .digest('base64url');
}

function opaqueRegistryId(scope: string): string {
  return createHash('sha256')
    .update('workflow-worlds/queue-auth-id/v1\0')
    .update(scope)
    .digest('base64url');
}

function parseStoredKey(value: unknown): string {
  if (!isWellFormedQueueAuthKey(value as string)) {
    throw new MalformedKeyError(
      'The queue auth key stored in the backend is malformed; delete it and a new one is created'
    );
  }
  return value as string;
}

function isFresh(state: KeyState, now = monotonicNow()): boolean {
  return state.key !== undefined && (state.isFixed || now - state.loadedAt < KEY_TTL_MS);
}

function waitForInFlight(state: KeyState, ms: number): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    const onSettle = (value: string | undefined) => {
      clearTimeout(timer);
      state.waiters.delete(onSettle);
      resolve(value);
    };
    const timer = setTimeout(() => {
      state.waiters.delete(onSettle);
      debug(`Timed out waiting for queue auth key after ${ms}ms`);
      if (!isFresh(state)) {
        state.key = undefined;
        state.loadedAt = Number.NEGATIVE_INFINITY;
        resolve(undefined);
      } else {
        resolve(state.key);
      }
    }, ms);
    timer.unref?.();
    state.waiters.add(onSettle);
  });
}

function settleWaiters(state: KeyState, value: string | undefined): void {
  const waiters = [...state.waiters];
  state.waiters.clear();
  for (const notify of waiters) {
    notify(value);
  }
}

function startReload(state: KeyState): Promise<string | undefined> {
  if (!state.inFlight) {
    state.inFlight = true;
    const startedAt = monotonicNow();
    void (async () => {
      const loader = state.loaders[state.loaders.length - 1];
      if (!loader) {
        state.key = undefined;
        state.loadedAt = Number.NEGATIVE_INFINITY;
        return undefined;
      }
      try {
        const key = await loader();
        if (!state.isFixed && monotonicNow() - startedAt >= KEY_TTL_MS) {
          // A read that outlived the revocation window may contain a rotated key; discard it.
          state.key = undefined;
          state.loadedAt = Number.NEGATIVE_INFINITY;
          return undefined;
        }
        state.key = key;
        state.loadedAt = state.isFixed ? Number.POSITIVE_INFINITY : startedAt;
        return key;
      } catch (error) {
        debug('Could not load the queue auth key:', String(error));
        if (error instanceof MalformedKeyError || !isFresh(state)) {
          state.key = undefined;
          state.loadedAt = Number.NEGATIVE_INFINITY;
          return undefined;
        }
        return state.key;
      }
    })().then((result) => {
      state.inFlight = false;
      settleWaiters(state, result);
    });
  }
  return waitForInFlight(state, STORE_TIMEOUT_MS);
}

function reloadRateLimited(state: KeyState): Promise<string | undefined> {
  if (state.isFixed) {
    return Promise.resolve(state.key);
  }
  if (state.inFlight) {
    return waitForInFlight(state, STORE_TIMEOUT_MS);
  }
  const now = monotonicNow();
  if (now - state.lastReloadAt < RELOAD_INTERVAL_MS) {
    return Promise.resolve(isFresh(state, now) ? state.key : undefined);
  }
  state.lastReloadAt = now;
  return startReload(state);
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
  const id = opaqueRegistryId(fixedKey === undefined ? `store:${storeId}` : `secret:${fixedKey}`);
  const load =
    fixedKey === undefined
      ? async () => parseStoredKey(await store(generateQueueAuthKey()))
      : async () => fixedKey;

  const { byId } = keyStates();
  let state = byId.get(id);
  if (!state) {
    const created: KeyState = {
      key: fixedKey,
      loadedAt: fixedKey === undefined ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY,
      isFixed: fixedKey !== undefined,
      loaders: [],
      inFlight: false,
      waiters: new Set(),
      lastReloadAt: Number.NEGATIVE_INFINITY,
    };
    byId.set(id, created);
    setQueueAuthKeySource(id, {
      current: () => (isFresh(created) ? created.key! : NO_KEY),
      reload: async () => (await reloadRateLimited(created)) ?? NO_KEY,
    });
    state = created;
  }
  state.loaders.push(load);
  const shared = state;
  let closed = false;

  return {
    async headers() {
      const key = isFresh(shared) ? shared.key : await startReload(shared);
      if (key === undefined) {
        throw new Error('No queue auth key: the backend could not be read');
      }
      return { [QUEUE_AUTH_HEADER]: key };
    },
    async onResponse(response) {
      if (!isQueueAuthRefusal(response)) {
        return false;
      }
      debug('The app refused a delivery as unauthenticated; reloading the queue auth key');
      await reloadRateLimited(shared);
      return true;
    },
    close() {
      if (closed) return;
      closed = true;
      const index = shared.loaders.lastIndexOf(load);
      if (index !== -1) {
        shared.loaders.splice(index, 1);
      }
      if (shared.loaders.length === 0) {
        byId.delete(id);
        setQueueAuthKeySource(id, undefined);
      }
    },
  };
}
