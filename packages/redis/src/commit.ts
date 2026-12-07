/**
 * Guarded commits for the Redis World.
 *
 * Every `events.create()` ends in one call to `COMMIT_SCRIPT`: a Lua
 * script that checks a list of guards against the current entity state,
 * applies the entity writes, and appends the event, all inside one atomic
 * script execution. Redis runs a script to completion before any other
 * command, so nothing can interleave between the guards and the writes.
 *
 * The event's position is allocated by `INCR` on the run's sequence key in
 * the same script that stores the event, so a position is never handed out
 * without its event landing: the log stays dense, and a reader that has
 * passed position N can never see a new event appear below N.
 *
 * A failed guard writes nothing. The caller re-reads the state and decides
 * again, so a lost race surfaces as the right error (or succeeds) on the next
 * attempt rather than as a corrupted write.
 */

import type { Redis } from 'ioredis';

export type Guard =
  /** The hash's `status` field is one of the values (a missing hash fails). */
  | { t: 'status_in'; k: string; v: string[] }
  /** The hash exists and its `status` field is none of the values. */
  | { t: 'status_not_in'; k: string; v: string[] }
  | { t: 'exists'; k: string }
  | { t: 'absent'; k: string }
  /** A string key holds exactly this value (a missing or expired key fails). */
  | { t: 'key_eq'; k: string; v: string }
  /** A sorted set holds exactly this many members (0 matches a missing key). */
  | { t: 'zcard_eq'; k: string; v: number }
  /** A hash field holds exactly this value; `null` means the field is unset. */
  | { t: 'field_eq'; k: string; f: string; v: string | null }
  /** A hash field is unset or sorts at or before `v` (ISO timestamps). */
  | { t: 'field_le'; k: string; f: string; v: string };

export type Op =
  /** HSET of `fields`, a flat [field, value, ...] list. */
  | { o: 'hset'; k: string; fields: string[] }
  | { o: 'hdel'; k: string; fields: string[] }
  /** HSET only if the field is unset. */
  | { o: 'hsetnx'; k: string; f: string; v: string }
  | { o: 'hincrby'; k: string; f: string; by: number }
  | { o: 'del'; k: string }
  | { o: 'set'; k: string; v: string }
  | { o: 'zadd'; k: string; s: number; m: string }
  | { o: 'zrem'; k: string; m: string }
  | { o: 'sadd'; k: string; m: string }
  | { o: 'srem'; k: string; m: string }
  /** PEXPIREAT, epoch ms. */
  | { o: 'pexpireat'; k: string; at: number }
  /**
   * Releases every hook the run holds, with its token claim. A hook whose
   * `retainUntilMs` is still ahead is kept until then by PEXPIREAT on its
   * hash, its token key and the index; every other hook is deleted. Done in
   * the script rather than from a list read beforehand, so a hook created
   * concurrently cannot outlive its run.
   */
  | { o: 'drop_hooks'; idx: string; hookPrefix: string; tokenPrefix: string }
  /** Deletes every member key `${prefix}${member}` of a set, then the set. */
  | { o: 'drop_set'; idx: string; prefix: string }
  /** Runs `ops` only when `guard` holds; never refuses the commit. */
  | { o: 'if'; guard: Guard; ops: Op[] };

export interface EventAppend {
  /** INCR'd to allocate the position. */
  seq: string;
  /** Hash: eventId -> encoded event body. */
  hash: string;
  /** Sorted set: eventId scored by position. */
  idx: string;
  /** Per-correlation sorted set, when the event has a correlation ID. */
  corr?: string;
  prefix: string;
  width: number;
  body: string;
  /**
   * When `false`, the event is stored but does not advance the in-band count.
   * A resilient start's synthesized `run_created` sets this: a missing count
   * already is the creation count, and only `run_started` moves it.
   */
  band?: boolean;
}

export interface FencePlan {
  /** Per-run in-band count key (`ev:ib:{runId}`). */
  k: string;
  /** Per-run position counter key (`ev:seq:{runId}`). */
  seqK: string;
  /** Expected current in-band count. */
  expected: number;
}

export interface CommitPlan {
  guards: Guard[];
  ops: Op[];
  event?: EventAppend;
  events?: EventAppend[];
  fence?: FencePlan;
}

export type CommitResult =
  /** `eventIds` lists the appended events' IDs, in append order. */
  | { ok: true; eventIds: string[]; eventId?: string }
  | { ok: false; failedGuard: number }
  | { ok: false; superseded: { seq: number; seqInBand: number } };

export const COMMIT_SCRIPT = `
local plan = cjson.decode(ARGV[1])

local function contains(list, value)
  for _, item in ipairs(list) do
    if item == value then return true end
  end
  return false
end

local function checkGuard(g)
  if g.t == 'status_in' then
    local s = redis.call('HGET', g.k, 'status')
    return s and contains(g.v, s)
  elseif g.t == 'status_not_in' then
    local s = redis.call('HGET', g.k, 'status')
    return s and not contains(g.v, s)
  elseif g.t == 'exists' then
    return redis.call('EXISTS', g.k) == 1
  elseif g.t == 'absent' then
    return redis.call('EXISTS', g.k) == 0
  elseif g.t == 'key_eq' then
    return redis.call('GET', g.k) == g.v
  elseif g.t == 'zcard_eq' then
    return redis.call('ZCARD', g.k) == g.v
  elseif g.t == 'field_eq' then
    local value = redis.call('HGET', g.k, g.f)
    if g.v == cjson.null then
      return value == false
    else
      return value == g.v
    end
  elseif g.t == 'field_le' then
    local value = redis.call('HGET', g.k, g.f)
    return (not value) or value == '' or value <= g.v
  end
  return true
end

local function runOps(ops)
  for _, op in ipairs(ops) do
    if op.o == 'hset' then
      if #op.fields > 0 then redis.call('HSET', op.k, unpack(op.fields)) end
    elseif op.o == 'hdel' then
      if #op.fields > 0 then redis.call('HDEL', op.k, unpack(op.fields)) end
    elseif op.o == 'hsetnx' then
      redis.call('HSETNX', op.k, op.f, op.v)
    elseif op.o == 'hincrby' then
      redis.call('HINCRBY', op.k, op.f, op.by)
    elseif op.o == 'del' then
      redis.call('DEL', op.k)
    elseif op.o == 'set' then
      redis.call('SET', op.k, op.v)
    elseif op.o == 'zadd' then
      redis.call('ZADD', op.k, op.s, op.m)
    elseif op.o == 'zrem' then
      redis.call('ZREM', op.k, op.m)
    elseif op.o == 'sadd' then
      redis.call('SADD', op.k, op.m)
    elseif op.o == 'srem' then
      redis.call('SREM', op.k, op.m)
    elseif op.o == 'pexpireat' then
      redis.call('PEXPIREAT', op.k, op.at)
    elseif op.o == 'drop_hooks' then
      -- The server clock decides when a retained hook is released, since the
      -- server is what expires its keys.
      local time = redis.call('TIME')
      local nowMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
      local keepIdxUntil = 0
      for _, hookId in ipairs(redis.call('SMEMBERS', op.idx)) do
        local hookKey = op.hookPrefix .. hookId
        local token = redis.call('HGET', hookKey, 'token')
        local tokenKey = token and (op.tokenPrefix .. token)
        local ownsToken = token and redis.call('GET', tokenKey) == hookId
        local retainUntil = tonumber(redis.call('HGET', hookKey, 'retainUntilMs'))
        if retainUntil and retainUntil > nowMs then
          redis.call('PEXPIREAT', hookKey, retainUntil)
          if ownsToken then redis.call('PEXPIREAT', tokenKey, retainUntil) end
          if retainUntil > keepIdxUntil then keepIdxUntil = retainUntil end
        else
          if ownsToken then redis.call('DEL', tokenKey) end
          redis.call('DEL', hookKey)
          redis.call('SREM', op.idx, hookId)
        end
      end
      if keepIdxUntil > 0 then redis.call('PEXPIREAT', op.idx, keepIdxUntil) end
    elseif op.o == 'drop_set' then
      for _, member in ipairs(redis.call('SMEMBERS', op.idx)) do
        redis.call('DEL', op.prefix .. member)
      end
      redis.call('DEL', op.idx)
    elseif op.o == 'if' then
      if checkGuard(op.guard) then
        runOps(op.ops)
      end
    end
  end
end

local rawFence = nil
if plan.fence and plan.fence ~= cjson.null then
  rawFence = redis.call('GET', plan.fence.k)
  local cur = tonumber(rawFence or '1')
  if cur ~= plan.fence.expected then
    return {2, tonumber(redis.call('GET', plan.fence.seqK) or '0'), cur}
  end
end

for i, g in ipairs(plan.guards) do
  if not checkGuard(g) then
    return {0, i}
  end
end

runOps(plan.ops)

local reply = {1}
local band = 0
for _, ev in ipairs(plan.events) do
  local slot = redis.call('INCR', ev.seq)
  local eventId = ev.prefix .. string.format('%0' .. ev.width .. 'd', slot)
  redis.call('HSET', ev.hash, eventId, ev.body)
  redis.call('ZADD', ev.idx, slot, eventId)
  if ev.corr and ev.corr ~= cjson.null then
    redis.call('ZADD', ev.corr, slot, eventId)
  end
  -- band == false stores the event without moving the in-band count.
  -- A missing count already stands at the creation count (1).
  if ev.band ~= false then
    band = band + 1
  end
  table.insert(reply, eventId)
end

if plan.fence and plan.fence ~= cjson.null and band > 0 then
  if not rawFence then
    redis.call('SET', plan.fence.k, '1')
  end
  redis.call('INCRBY', plan.fence.k, band)
end

return reply
`;

/**
 * Runs one guarded commit. `events` are appended in order, each at the next
 * position, so several events written by one create stay contiguous.
 * `failedGuard` is the 1-based index of the first guard that did not hold.
 * When `fence` is set, the fence is checked before any guard or write and
 * returns `superseded` on mismatch without writing or allocating anything.
 * Each appended event advances that count unless `band` is false. A missing
 * count starts at 1 before the advance, so a synthesized `run_created`
 * (`band: false`) together with `run_started` lands the count at 2.
 */
export async function commit(
  redis: Redis,
  plan: CommitPlan
): Promise<CommitResult> {
  const events = [...(plan.events ?? []), ...(plan.event ? [plan.event] : [])];
  const encoded: Record<string, unknown> = {
    guards: plan.guards,
    ops: plan.ops,
    events,
  };
  if (plan.fence) {
    encoded.fence = plan.fence;
  }
  const reply = (await redis.eval(
    COMMIT_SCRIPT,
    0,
    JSON.stringify(encoded)
  )) as (number | string)[];
  if (reply[0] === 1) {
    const eventIds = reply.slice(1) as string[];
    return { ok: true, eventIds, eventId: eventIds[eventIds.length - 1] };
  }
  if (reply[0] === 2) {
    return {
      ok: false,
      superseded: {
        seq: Number(reply[1] ?? 0),
        seqInBand: Number(reply[2] ?? 0),
      },
    };
  }
  return { ok: false, failedGuard: Number(reply[1] ?? 0) };
}
