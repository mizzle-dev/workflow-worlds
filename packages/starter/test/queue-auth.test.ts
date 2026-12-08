/**
 * Queue auth across processes plus unit tests for key-source security behavior.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateQueueAuthKey, getQueueAuthKey, verifyQueueAuthKey } from '@workflow/utils';
import { describe, expect, it, vi } from 'vitest';
import { queueAuthTests } from '@workflow-worlds/testing';
import { createQueueAuth } from '../src/queue-auth.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

queueAuthTests({ worldPath: join(__dirname, '..', 'dist', 'index.js'), sharesStoredKey: false });

describe('createQueueAuth security invariants', () => {
  it('never falls back to getQueueAuthKey when the store is cold or unreadable', async () => {
    const auth = createQueueAuth(`unit-fail-${Date.now()}`, {}, async () => {
      throw new Error('backend unavailable');
    });
    try {
      expect(await verifyQueueAuthKey(getQueueAuthKey())).toBe(false);
      await expect(auth.headers()).rejects.toThrow(/backend could not be read/);
    } finally {
      auth.close();
    }
  });

  it('drops the cached key when storage returns a malformed value on reload', async () => {
    const validKey = generateQueueAuthKey();
    let storedValue: string = validKey;
    const auth = createQueueAuth(`unit-malformed-${Date.now()}`, {}, async () => storedValue);
    try {
      expect(await verifyQueueAuthKey(validKey)).toBe(true);
      storedValue = 'corrupted';
      await new Promise((r) => setTimeout(r, 260));
      // Mismatch triggers reload, which sees the malformed value and clears the cache.
      expect(await verifyQueueAuthKey('A'.repeat(43))).toBe(false);
      expect(await verifyQueueAuthKey(validKey)).toBe(false);
      expect(await verifyQueueAuthKey(getQueueAuthKey())).toBe(false);
    } finally {
      auth.close();
    }
  });

  it('falls back to an older open World loader when a newer World closes', async () => {
    const storeId = `unit-loaders-${Date.now()}`;
    const key1 = generateQueueAuthKey();
    let loader2Closed = false;
    const auth1 = createQueueAuth(storeId, {}, async () => key1);
    const auth2 = createQueueAuth(storeId, {}, async () => {
      if (loader2Closed) throw new Error('newer client closed');
      return key1;
    });
    try {
      loader2Closed = true;
      auth2.close();
      expect(await verifyQueueAuthKey(key1)).toBe(true);
    } finally {
      auth1.close();
    }
  });

  it('does not start overlapping store lookups across the timeout boundary and discards late reads', async () => {
    vi.useFakeTimers();
    const validKey = generateQueueAuthKey();
    let calls = 0;
    let release!: (value: string) => void;
    const auth = createQueueAuth(`unit-inflight-${Date.now()}`, {}, () => {
      calls++;
      return new Promise<string>((resolve) => {
        release = resolve;
      });
    });
    try {
      const p1 = verifyQueueAuthKey(validKey);
      // Cross the 5 s caller timeout while the backend lookup is still pending.
      await vi.advanceTimersByTimeAsync(5_500);
      expect(await p1).toBe(false);
      expect(calls).toBe(1);

      // A second request after timeout must attach to the still-pending lookup, not start another.
      const p2 = verifyQueueAuthKey(validKey);
      expect(calls).toBe(1);

      // Advance past the 60 s revocation window before the stalled backend finally responds.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await p2).toBe(false);
      release(validKey);
      await vi.advanceTimersByTimeAsync(0);

      // The late read must not be cached past its 60 s start-time window.
      // Triggering verify now must start a fresh lookup (call #2) rather than matching cache.
      const p3 = verifyQueueAuthKey(validKey);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(2);
      release(validKey);
      expect(await p3).toBe(true);
    } finally {
      auth.close();
      vi.useRealTimers();
    }
  });
});
