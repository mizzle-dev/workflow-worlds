/**
 * MongoDB Storage Implementation (Event-Sourced)
 *
 * An event's ID is its position in its run's log. The position is chosen by
 * the insert that appends the event: read the run's highest position, insert
 * at the next one, and let the unique `(runId, eventId)` index reject the
 * insert when another writer took that position first. The loser re-reads and
 * takes the next free one, so a position is never reserved ahead of its
 * event, the log stays dense, and a position N is only ever written after
 * N - 1 is committed.
 *
 * Entity changes are guarded updates (`findOneAndUpdate` with the state the
 * decision depended on in the filter). When the deployment supports
 * transactions (a replica set or a sharded cluster) the entity change and the
 * event commit in one transaction. On a standalone server they are two writes,
 * entity first, and a process that dies between them leaves the entity ahead
 * of the log.
 */

import {
  EntityConflictError,
  HookForceClaimedError,
  HookNotFoundError,
  RunExpiredError,
  RunNotSupportedError,
  START_HOOK_ADMISSION_DISABLED,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  ATTRIBUTE_MAX_PER_RUN,
  AttributeValidationError,
  applyAttributeChanges,
  EVENT_ID_PREFIX,
  entityResolveData,
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  IN_BAND_SEQ_AT_RUN_CREATION,
  isChildEntityCreationEvent,
  isRateEventType,
  isTerminalRunEventType,
  isTerminalStepStatus,
  isTerminalWorkflowRunStatus,
  purgesUserDataOnFinish,
  requiresNewerWorld,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  slotToEventId,
  stripEventDataRefs,
  TERMINAL_STEP_STATUSES,
  TERMINAL_WORKFLOW_RUN_STATUSES,
  validateAttributeChanges,
  validateUlidTimestamp,
  type AnyEventRequest,
  type CreateEventParams,
  type Event,
  type EventLogSnapshot,
  type EventResult,
  type EventsResolveData,
  type GetHookParams,
  type GetStepParams,
  type GetWorkflowRunParams,
  type Hook,
  type ListEventsByCorrelationIdParams,
  type ListEventsParams,
  type ListHooksParams,
  type ListWorkflowRunStepsParams,
  type ListWorkflowRunsParams,
  type PaginatedResponse,
  type ResolveData,
  type StartHook,
  type Step,
  type Storage,
  type Wait,
  type WorkflowRun,
} from '@workflow/world';
import { MongoClient, type ClientSession, type Collection, type Document } from 'mongodb';
import {
  eventTime,
  fenceFor,
  isFencedRunModel,
  isStepOrWaitEvent,
  parseFence,
  refuseStaleFirst,
  resilientStartRefusal,
  runModel,
  SPEC9_NEEDS_LIVE_RUN,
  spec9AppendRefusal,
  stepStartAttempt,
  supersededError,
  type Fence,
} from './spec9.js';
import { decideRateWrite, planRateWrite } from './spec10.js';
import { purgedEventData, purgedHook, purgedRun, purgedStep, purgesOnFinish } from './retention.js';
import {
  decideHookCreate,
  forceClaimedBy,
  HOOK_CLAIM_MAX_ATTEMPTS,
  lostRoundBackoff,
  type TokenHolder,
} from './hook-claim.js';
import {
  decideStartHookAdmission,
  hookRetentionLimitMs,
  refuseStartHookCreate,
  startHookDecisionExpiresAt,
  type StartHookDecision,
  type StartHookEcho,
} from './start-hook.js';
import { generateUlid } from './utils.js';


/** Inserts one event tries before giving up under sustained contention. */
const SLOT_INSERT_MAX_ATTEMPTS = 40;
/** Collisions retried immediately before backing off with jitter. */
const SLOT_INSERT_IMMEDIATE_ATTEMPTS = 8;
/** Attribute writes retried after losing their compare-and-set. */
const ATTR_SET_MAX_ATTEMPTS = 60;

const OUT_OF_BAND: Fence = { kind: 'out-of-band' };

const TERMINAL_RUN = [...TERMINAL_WORKFLOW_RUN_STATUSES];
const TERMINAL_STEP = [...TERMINAL_STEP_STATUSES];

type WorkflowRunDocument = WorkflowRun & Document;
type StepDocument = Step & Document;
/**
 * `releaseAt` is set by the terminal sweep on a hook it retains, so it is
 * unset exactly while the hook's run is alive. `receiveWrites` exists only so
 * a delivery, or a start Hook refusal naming the hook's run, writes the hook
 * and write-conflicts with a takeover or sweep that deletes or retains it.
 */
type HookDocument = Hook & Document & { releaseAt?: Date; receiveWrites?: number };
type WaitDocument = Wait & Document;
/** A start Hook candidate's decision; the TTL monitor drops it once nothing reads it. */
type StartHookDecisionDocument = StartHookDecision & Document & { runId: string; expireAt: Date };
type RunCreatedRequest = Extract<AnyEventRequest, { eventType: 'run_created' }>;
interface EventDocument extends Document {
  runId: string;
  eventId: string;
  eventType: string;
  correlationId?: string;
  eventData?: unknown;
  specVersion?: number;
  seqInBand?: number;
  createdAt: Date;
}

/** An event for `commitWith` to append: to the commit's run unless `runId` names another. */
type EventInsert = Omit<EventDocument, 'runId' | 'eventId'> & { runId?: string };

/** A rate limit key's next free slot, shared by every run. */
interface RateLimitDocument {
  _id: string;
  tatUs: number;
}

interface Tail {
  slot: number | null;
  seqInBand: number;
}

/**
 * Thrown when the position an insert computed was taken first, or another
 * reservation moved a rate limit key's `tat` first: the commit starts over.
 */
class SlotTaken extends Error {}

/** Thrown when a run ended between the read that admitted a write and its commit. */
class RunEnded extends Error {}

/** Another writer created the run before this resilient start could. */
class ResilientLostRace extends Error {}

function isMongoBinaryLike(value: unknown): value is { _bsontype: string; value: () => Buffer } {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_bsontype' in value &&
    (value as { _bsontype?: unknown })._bsontype === 'Binary' &&
    'value' in value &&
    typeof (value as { value?: unknown }).value === 'function'
  );
}

function isMongoDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 11000
  );
}

function stripUndefined<T>(doc: T): T {
  if (doc === null || doc === undefined) return doc;
  if (typeof doc !== 'object') return doc;
  if (ArrayBuffer.isView(doc)) return doc;
  if (isMongoBinaryLike(doc)) return doc.value() as T;
  if (Array.isArray(doc)) return doc.map(stripUndefined) as T;
  if (doc instanceof Date) return doc as T;

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc as object)) {
    if (value === undefined) continue;
    result[key] =
      typeof value === 'object' && value !== null && !(value instanceof Date)
        ? stripUndefined(value)
        : value;
  }
  return result as T;
}

/** A plain `Uint8Array` view of a Buffer, which not every consumer has. */
function toUint8Array(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Converts a stored document back to its entity: drops `_id`, and turns BSON
 * Binary back into bytes. `Uint8Array` values (serialized payloads) are
 * stored as Binary.
 */
function cleanMongoDoc<T>(doc: T, topLevel = true): T {
  if (doc === null || doc === undefined) return doc;
  if (typeof doc !== 'object') return doc;
  if (ArrayBuffer.isView(doc)) return doc;
  if (isMongoBinaryLike(doc)) return toUint8Array(doc.value()) as T;
  if (Array.isArray(doc)) return doc.map((item) => cleanMongoDoc(item, false)) as T;
  if (doc instanceof Date) return doc;

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc as object)) {
    if (key === '_id') continue;
    // Bookkeeping fields live on the stored document only. Nested maps such as
    // `attributes` hold user keys and must keep every one of them.
    if (
      topLevel &&
      (key === 'attributesVersion' || key === 'entityWrites' || key === 'seqInBand')
    ) {
      continue;
    }
    result[key] =
      typeof value === 'object' && value !== null && !(value instanceof Date)
        ? cleanMongoDoc(value, false)
        : value;
  }
  return result as T;
}

function filterRun(run: WorkflowRun, resolveData: ResolveData = 'all'): WorkflowRun {
  const base = { ...run, attributes: run.attributes ?? {} } as WorkflowRun;
  if (resolveData === 'none') {
    return { ...base, input: undefined, output: undefined } as WorkflowRun;
  }
  return base;
}

function filterStep(step: Step, resolveData: ResolveData = 'all'): Step {
  if (resolveData === 'none') {
    return { ...step, input: undefined, output: undefined } as Step;
  }
  return step;
}

function filterHook(stored: Hook, resolveData: ResolveData = 'all'): Hook {
  const { releaseAt: _releaseAt, receiveWrites: _receiveWrites, ...hook } = stored as HookDocument;
  if (resolveData === 'none') {
    const { metadata: _metadata, ...rest } = hook;
    return rest as Hook;
  }
  return hook as Hook;
}

/** Matches hooks that still hold their token: run alive, or retention not yet over. */
function holdingToken(now: Date): Document {
  return { $or: [{ releaseAt: { $exists: false } }, { releaseAt: { $gt: now } }] };
}

function filterEvent(event: Event, resolveData: EventsResolveData = 'all'): Event {
  return stripEventDataRefs(event, resolveData);
}

export interface MongoStorageConfig {
  mongoUrl?: string;
  databaseName?: string;
  client?: MongoClient;
  /**
   * Whether the spec 9 in-band writer fence was declared for this World.
   * Requires a replica set or sharded cluster (transactions).
   */
  inBandFence?: boolean;
}

/**
 * Replaces the pre-positional `eventId` indexes. Event IDs are only unique
 * within their run now, so a collection-wide unique index on `eventId` would
 * reject the second run's first event.
 */
async function migrateEventIndexes(events: Collection<EventDocument>): Promise<void> {
  let existing: Document[] = [];
  try {
    existing = await events.listIndexes().toArray();
  } catch {
    // The collection does not exist yet.
  }
  for (const index of existing) {
    const key = JSON.stringify(index.key);
    const isGlobalEventId = key === JSON.stringify({ eventId: 1 });
    const isNonUniqueRunEventId =
      key === JSON.stringify({ runId: 1, eventId: 1 }) && !index.unique;
    const isGlobalCorrelation = key === JSON.stringify({ correlationId: 1 });
    if (isGlobalEventId || isNonUniqueRunEventId || isGlobalCorrelation) {
      await events.dropIndex(index.name as string).catch(() => undefined);
    }
  }
}

export interface StorageOptions {
  /** Deletes a purged run's stream chunks, which live in the streamer. */
  purgeRunStreams?: (runId: string) => Promise<void>;
}

export async function createStorage(config: MongoStorageConfig & StorageOptions = {}): Promise<{
  storage: Storage;
  client: MongoClient;
  close: () => Promise<void>;
}> {
  const client =
    config.client ??
    new MongoClient(
      config.mongoUrl ?? process.env.WORKFLOW_MONGODB_URI ?? 'mongodb://localhost:27017'
    );

  if (!config.client) {
    await client.connect();
  }

  const db = client.db(
    config.databaseName ?? process.env.WORKFLOW_MONGODB_DATABASE_NAME ?? 'workflow'
  );

  const runsCollection = db.collection<WorkflowRunDocument>('runs');
  const stepsCollection = db.collection<StepDocument>('steps');
  const eventsCollection = db.collection<EventDocument>('events');
  const hooksCollection = db.collection<HookDocument>('hooks');
  const waitsCollection = db.collection<WaitDocument>('waits');
  const rateLimitsCollection = db.collection<RateLimitDocument>('rate_limits');
  const startHookDecisionsCollection = db.collection<StartHookDecisionDocument>('startHookDecisions');
  const retentionLimitMs = hookRetentionLimitMs(process.env.WORKFLOW_MONGODB_HOOK_RETENTION_LIMIT_DAYS);

  await migrateEventIndexes(eventsCollection);

  await Promise.all([
    runsCollection.createIndex({ runId: 1 }, { unique: true }),
    runsCollection.createIndex({ workflowName: 1 }),
    runsCollection.createIndex({ status: 1 }),
    runsCollection.createIndex({ createdAt: -1 }),

    stepsCollection.createIndex({ runId: 1, stepId: 1 }, { unique: true }),
    stepsCollection.createIndex({ runId: 1, createdAt: 1 }),

    // The position arbiter: two writers cannot both commit one position.
    eventsCollection.createIndex({ runId: 1, eventId: 1 }, { unique: true }),
    eventsCollection.createIndex({ runId: 1, correlationId: 1, eventId: 1 }),

    hooksCollection.createIndex({ hookId: 1 }, { unique: true }),
    hooksCollection.createIndex({ token: 1 }, { unique: true }),
    hooksCollection.createIndex({ runId: 1 }),
    hooksCollection.createIndex({ releaseAt: 1 }, { expireAfterSeconds: 0 }),

    waitsCollection.createIndex({ runId: 1, waitId: 1 }, { unique: true }),

    startHookDecisionsCollection.createIndex({ runId: 1 }, { unique: true }),
    startHookDecisionsCollection.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
  ]);

  // Transactions need a replica set or a sharded cluster.
  const hello = await db.admin().command({ hello: 1 }).catch(() => ({}) as Document);
  const supportsTransactions = Boolean(hello.setName) || hello.msg === 'isdbgrid';
  const declaredInBandFence = config.inBandFence === true;
  const fenceActive = supportsTransactions && config.inBandFence !== false;

  function standaloneFenceError(): WorkflowWorldError {
    const message = declaredInBandFence
      ? 'WORKFLOW_MONGODB_IN_BAND_FENCE is enabled, but this MongoDB server is standalone and does not support transactions. Use a replica set (a single-node replica set works), or set WORKFLOW_MONGODB_IN_BAND_FENCE=false to create spec 8 runs.'
      : 'This MongoDB server is standalone and does not support transactions, which spec 9 runs and in-band writes require. Use a replica set (a single-node replica set works), or create spec 8 runs.';
    return new WorkflowWorldError(message, { status: 500 });
  }

  /**
   * Runs `fn` in a transaction where the deployment supports one, and
   * directly otherwise. `fn` receives the session to pass to every write.
   */
  async function atomically<T>(fn: (session?: ClientSession) => Promise<T>): Promise<T> {
    if (!supportsTransactions) return fn(undefined);
    const session = client.startSession();
    try {
      let result: T | undefined;
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result as T;
    } finally {
      await session.endSession();
    }
  }

  async function getRunById(runId: string): Promise<WorkflowRun | null> {
    const run = await runsCollection.findOne({ runId });
    return run ? (cleanMongoDoc(run) as WorkflowRun) : null;
  }

  /**
   * A finished zero-retention run with no `expiredAt` lost its purge: the
   * process stopped between the terminal commit and the purge. Reading it
   * finishes the purge, so its data never outlives the first read.
   */
  async function purgedOnRead(run: WorkflowRun): Promise<WorkflowRun | undefined> {
    if (run.expiredAt || !purgesOnFinish(run)) return undefined;
    return purgeRunIfRequested(run.runId);
  }

  /**
   * Deletes a finished run's user data when it asked for zero retention (see
   * retention.ts), in one transaction where the deployment allows. Idempotent,
   * so it also runs after a step write lands on an ended run, and after a
   * redelivered terminal event, which covers a crash before the first purge.
   */
  async function purgeRunIfRequested(runId: string): Promise<WorkflowRun | undefined> {
    const before = await getRunById(runId);
    if (!before || !purgesOnFinish(before)) return undefined;
    // Streams go before the run is stamped, so a crash between the two leaves
    // a run `purgedOnRead` repairs, and again after, for chunks a step wrote
    // in between (writes are refused only once the stamp lands).
    await config.purgeRunStreams?.(runId);
    const purged = await atomically(async (session) => {
      const doc = await runsCollection.findOne({ runId }, { session });
      const current = doc ? (cleanMongoDoc(doc) as WorkflowRun) : null;
      if (!current || !purgesOnFinish(current)) return undefined;
      const { run, stub } = purgedRun(current, new Date());
      const steps = await stepsCollection.find({ runId }, { session }).toArray();
      if (steps.length > 0) {
        await stepsCollection.bulkWrite(
          steps.map((step) => {
            const { input, output, error } = purgedStep(cleanMongoDoc(step) as Step, stub);
            return {
              updateOne: {
                filter: { _id: step._id },
                update: { $set: stripUndefined({ input, output, error }) },
              },
            };
          }),
          { session }
        );
      }
      const events = await eventsCollection.find({ runId }, { session }).toArray();
      const eventUpdates = events
        .filter((event) => event.eventData && typeof event.eventData === 'object')
        .map((event) => ({
          updateOne: {
            filter: { _id: event._id },
            update: {
              $set: {
                eventData: stripUndefined(
                  purgedEventData(
                    event.eventType,
                    cleanMongoDoc(event.eventData as Record<string, unknown>, false),
                    stub
                  )
                ),
              },
            },
          },
        }));
      if (eventUpdates.length > 0) await eventsCollection.bulkWrite(eventUpdates, { session });
      const hooks = await hooksCollection.find({ runId }, { session }).toArray();
      const hookUpdates = hooks
        .map((hook) => ({
          _id: hook._id,
          metadata: purgedHook(cleanMongoDoc(hook) as Hook, stub).metadata,
        }))
        .filter((item) => item.metadata !== undefined);
      if (hookUpdates.length > 0) {
        await hooksCollection.bulkWrite(
          hookUpdates.map(({ _id, metadata }) => ({
            updateOne: {
              filter: { _id },
              update: { $set: { metadata } },
            },
          })),
          { session }
        );
      }
      // Last, so that on a standalone server a purge cut short leaves the run
      // unstamped and the next read of it (`purgedOnRead`) finishes the job.
      await runsCollection.updateOne(
        { runId },
        {
          $set: stripUndefined<Record<string, unknown>>({
            input: run.input,
            output: run.output,
            error: run.error,
            startHook: run.startHook,
            expiredAt: run.expiredAt,
          }),
          $unset: { dynamicWorkflowCode: '' },
        },
        { session }
      );
      return run;
    });
    if (purged) await config.purgeRunStreams?.(runId);
    return purged;
  }

  async function getStepById(runId: string, stepId: string): Promise<Step | null> {
    const step = await stepsCollection.findOne({ runId, stepId });
    return step ? (cleanMongoDoc(step) as Step) : null;
  }

  function toEvent(doc: EventDocument): Event {
    return cleanMongoDoc(doc) as unknown as Event;
  }

  /** Reads the run's tail event doc: highest position and cumulative in-band count. */
  async function readTail(runId: string, session?: ClientSession): Promise<Tail> {
    const last = await eventsCollection.findOne(
      { runId },
      { sort: { eventId: -1 }, projection: { eventId: 1, seqInBand: 1 }, session }
    );
    if (!last) {
      return { slot: FIRST_EVENT_SLOT - 1, seqInBand: 0 };
    }
    return {
      slot: eventIdToSlot(last.eventId),
      seqInBand: last.seqInBand ?? IN_BAND_SEQ_AT_RUN_CREATION,
    };
  }

  /**
   * Reads a consistent `(seq, seqInBand)` snapshot from one tail document for
   * slot-numbered runs when the fence is active.
   */
  async function readSnapshot(runId: string): Promise<EventLogSnapshot | undefined> {
    if (!fenceActive) return undefined;
    const [run, tailDoc] = await Promise.all([
      runsCollection.findOne({ runId }, { projection: { specVersion: 1 } }),
      eventsCollection.findOne(
        { runId },
        { sort: { eventId: -1 }, projection: { eventId: 1, seqInBand: 1 } }
      ),
    ]);
    if (!run || !isFencedRunModel(runModel(run.specVersion))) return undefined;
    if (!tailDoc) return undefined;
    const slot = eventIdToSlot(tailDoc.eventId);
    if (slot === null) return undefined;
    return {
      seq: slot,
      seqInBand: tailDoc.seqInBand ?? IN_BAND_SEQ_AT_RUN_CREATION,
    };
  }

  /**
   * Inserts a contiguous block of events starting at `tail.slot + 1` with
   * cumulative `seqInBand`. Throws {@link SlotTaken} when another writer
   * committed the next position first.
   */
  async function insertBlock(
    runId: string,
    tail: Tail,
    bodies: Omit<EventDocument, 'runId' | 'eventId'>[],
    fence: Fence,
    session?: ClientSession
  ): Promise<Event[]> {
    if (bodies.length === 0) return [];
    if (tail.slot === null) {
      throw new EntityConflictError(
        `Run "${runId}" predates positional event IDs; finish or cancel it on the World version that created it`
      );
    }
    const inBand = fence.kind === 'in-band';
    const docs = bodies.map(
      (body, i) =>
        stripUndefined({
          ...body,
          runId,
          eventId: slotToEventId(tail.slot! + i + 1),
          seqInBand: tail.seqInBand + (inBand ? i + 1 : 0),
        }) as EventDocument
    );
    try {
      if (docs.length === 1) {
        await eventsCollection.insertOne(docs[0], { session });
      } else {
        await eventsCollection.insertMany(docs, { session });
      }
    } catch (error) {
      if (isMongoDuplicateKeyError(error)) throw new SlotTaken();
      throw error;
    }
    return docs.map(toEvent);
  }

  /** Appends one out-of-band event outside any transaction, retrying lost positions. */
  async function appendEvent(
    runId: string,
    body: Omit<EventDocument, 'runId' | 'eventId'>
  ): Promise<Event> {
    for (let attempt = 0; attempt < SLOT_INSERT_MAX_ATTEMPTS; attempt++) {
      try {
        const tail = await readTail(runId);
        const [event] = await insertBlock(runId, tail, [body], OUT_OF_BAND);
        return event;
      } catch (error) {
        if (!(error instanceof SlotTaken)) throw error;
        if (attempt >= SLOT_INSERT_IMMEDIATE_ATTEMPTS) {
          const delay = Math.min(40, 2 * 2 ** (attempt - SLOT_INSERT_IMMEDIATE_ATTEMPTS));
          await new Promise((resolve) => setTimeout(resolve, Math.random() * delay));
        }
      }
    }
    throw new WorkflowWorldError(
      `Could not allocate an event slot for run "${runId}" after ${SLOT_INSERT_MAX_ATTEMPTS} attempts`,
      { status: 503 }
    );
  }

  function assertFence(runId: string, fence: Fence, tail: Tail): void {
    if (fence.kind === 'in-band' && tail.seqInBand !== fence.expectedSeqInBand) {
      throw supersededError(runId, fence.expectedSeqInBand, {
        seq: tail.slot ?? 0,
        seqInBand: tail.seqInBand,
      });
    }
  }

  /**
   * Checks the in-band fence (when fenced), applies `mutate`, and appends the
   * events it returns, atomically where the deployment allows. Inside a
   * transaction a lost position aborts the whole attempt and starts over;
   * without one, only out-of-band writes are permitted.
   */
  async function commitWith<T>(
    runId: string,
    fence: Fence,
    mutate: (
      session?: ClientSession
    ) => Promise<{ value: T; events: EventInsert[] }>
  ): Promise<{ value: T; events: Event[] }> {
    if (!supportsTransactions) {
      if (fence.kind === 'in-band') throw standaloneFenceError();
      const { value, events } = await mutate(undefined);
      const appended: Event[] = [];
      for (const { runId: target = runId, ...body } of events) {
        appended.push(await appendEvent(target, body));
      }
      return { value, events: appended };
    }
    for (let attempt = 0; attempt < SLOT_INSERT_MAX_ATTEMPTS; attempt++) {
      try {
        return await atomically(async (session) => {
          const tail = await readTail(runId, session);
          assertFence(runId, fence, tail);
          const { value, events } = await mutate(session);
          const otherEvents = events.filter((e) => e.runId && e.runId !== runId);
          const ownEvents = events
            .filter((e) => !e.runId || e.runId === runId)
            .map(({ runId: _r, ...rest }) => rest);
          const appended: Event[] = [];
          for (const { runId: target, ...body } of otherEvents) {
            const otherTail = await readTail(target!, session);
            appended.push(...(await insertBlock(target!, otherTail, [body], OUT_OF_BAND, session)));
          }
          appended.push(...(await insertBlock(runId, tail, ownEvents, fence, session)));
          return { value, events: appended };
        });
      } catch (error) {
        if (!(error instanceof SlotTaken)) throw error;
        if (attempt >= SLOT_INSERT_IMMEDIATE_ATTEMPTS) {
          const delay = Math.min(40, 2 * 2 ** (attempt - SLOT_INSERT_IMMEDIATE_ATTEMPTS));
          await new Promise((resolve) => setTimeout(resolve, Math.random() * delay));
        }
      }
    }
    throw new WorkflowWorldError(
      `Could not allocate an event slot for run "${runId}" after ${SLOT_INSERT_MAX_ATTEMPTS} attempts`,
      { status: 503 }
    );
  }

  /**
   * Refuses a run-scoped write once its run has ended, so nothing a run owns
   * lands after the terminal transition that sweeps its hooks and waits.
   * Call it inside `commitWith`, after the write. In a transaction the guarded
   * update on the run write-conflicts with that transition. Without one, the
   * transition writes the run before it sweeps, so a write this re-read finds
   * the run alive for gets swept, and one it finds ended is undone here.
   */
  async function ensureRunAlive(
    runId: string,
    session: ClientSession | undefined,
    undo: () => Promise<unknown>
  ): Promise<void> {
    if (session) {
      const { matchedCount } = await runsCollection.updateOne(
        { runId, status: { $nin: TERMINAL_RUN } },
        { $inc: { entityWrites: 1 } },
        { session }
      );
      if (matchedCount === 0) throw new RunEnded();
      return;
    }
    const run = await runsCollection.findOne({ runId }, { projection: { status: 1 } });
    if (run && !isTerminalWorkflowRunStatus(run.status)) return;
    await undo();
    throw new RunEnded();
  }

  /**
   * Releases the hooks of a run that just ended: deletes each one, except a
   * hook whose `tokenRetentionUntil` is still ahead, which keeps its token
   * until then. Call it in the write that makes the run terminal.
   */
  async function sweepRunHooks(runId: string, now: Date, session?: ClientSession): Promise<void> {
    await hooksCollection.deleteMany(
      { runId, tokenRetentionUntil: { $not: { $gt: now } } },
      { session }
    );
    await hooksCollection.updateMany(
      { runId },
      [{ $set: { releaseAt: '$tokenRetentionUntil' } }],
      { session }
    );
  }

  /** The hook holding `token`, with what `decideHookCreate` needs from its run. */
  async function readTokenHolder(token: string, now: Date): Promise<TokenHolder | null> {
    const hook = await hooksCollection.findOne(
      { token, ...holdingToken(now) },
      { projection: { runId: 1, hookId: 1 } }
    );
    if (!hook) return null;
    const run = await runsCollection.findOne(
      { runId: hook.runId },
      { projection: { status: 1, specVersion: 1, workflowName: 1, deploymentId: 1 } }
    );
    return {
      runId: hook.runId,
      hookId: hook.hookId,
      run: {
        live: run !== null && !isTerminalWorkflowRunStatus(run.status),
        status: run?.status,
        specVersion: run?.specVersion,
        workflowName: run?.workflowName,
        deploymentId: run?.deploymentId,
      },
    };
  }

  /**
   * Refuses a delivery to a hook its run no longer holds. When a takeover
   * disposed the hook, the error names the token's current holder, so a
   * caller resuming the hook follows the chain to its end.
   */
  async function refuseReceive(runId: string, hookId: string, token?: string): Promise<never> {
    const disposals = await eventsCollection
      .find({ runId, correlationId: hookId, eventType: 'hook_disposed' })
      .toArray();
    const by = forceClaimedBy(disposals.map(toEvent));
    if (!by) throw new HookNotFoundError(hookId);
    const claimedToken = token ?? by.token ?? '';
    const holder = await readTokenHolder(claimedToken, new Date());
    throw new HookForceClaimedError(
      claimedToken,
      holder?.runId ?? by.runId,
      holder?.hookId ?? by.hookId
    );
  }

  /**
   * The report half of bump-and-report: the events occupying the positions
   * between the one the writer expected (`eventCount + 1`) and the one its
   * write landed on. A position is only written once the one below it is
   * committed, so the span is complete when this reads it.
   */
  async function reportSkipped(
    runId: string,
    committedEventId: string,
    eventCount: number | undefined,
    resolveData: EventsResolveData
  ): Promise<{ events: Event[]; cursor: null; hasMore: false } | undefined> {
    if (eventCount === undefined) return undefined;
    const committedSlot = eventIdToSlot(committedEventId);
    if (committedSlot === null || committedSlot <= eventCount + 1) return undefined;
    const lower = eventCount >= FIRST_EVENT_SLOT ? slotToEventId(eventCount) : '';
    const docs = await eventsCollection
      .find({ runId, eventId: { $gt: lower, $lt: committedEventId } })
      .sort({ eventId: 1 })
      .toArray();
    return {
      events: docs.map((doc) => filterEvent(toEvent(doc), resolveData)),
      cursor: null,
      hasMore: false,
    };
  }

  /**
   * Pre-event-sourcing runs (spec version 1) accept only the events an old
   * runtime may still send them: cancellation and wake-ups.
   */
  async function handleLegacyEvent(
    runId: string,
    data: AnyEventRequest,
    resolveData: EventsResolveData
  ): Promise<EventResult> {
    const now = new Date();
    if (data.eventType === 'run_cancelled') {
      await runsCollection.updateOne(
        { runId },
        { $set: { status: 'cancelled', completedAt: now, updatedAt: now } }
      );
      await sweepRunHooks(runId, now);
      const run = await getRunById(runId);
      return { run: run ? filterRun(run, entityResolveData(resolveData)) : undefined };
    }
    if (data.eventType === 'wait_completed' || data.eventType === 'hook_received') {
      const doc = stripUndefined({
        runId,
        eventId: `${EVENT_ID_PREFIX}${generateUlid()}`,
        eventType: data.eventType,
        correlationId: data.correlationId,
        eventData: 'eventData' in data ? data.eventData : undefined,
        specVersion: data.specVersion ?? SPEC_VERSION_CURRENT,
        createdAt: now,
      }) as EventDocument;
      await eventsCollection.insertOne(doc);
      return { event: filterEvent(toEvent(doc), resolveData) };
    }
    throw new EntityConflictError(`Event '${data.eventType}' is not supported for legacy runs`);
  }

  /** The run a `run_created` creates and its event at slot 1, carrying the start Hook echo when admitted. */
  function newRun(
    runId: string,
    data: RunCreatedRequest,
    now: Date,
    startHook?: StartHookEcho
  ): { run: WorkflowRun; eventDoc: EventDocument } {
    const specVersion = data.specVersion ?? SPEC_VERSION_CURRENT;
    const {
      dynamicWorkflowCode: _dynamicWorkflowCode,
      dynamicWorkflowCodeRef: _dynamicWorkflowCodeRef,
      startHook: _requested,
      ...eventData
    } = data.eventData;
    const run = {
      runId,
      deploymentId: eventData.deploymentId,
      workflowName: eventData.workflowName,
      status: 'pending',
      specVersion,
      executionContext: eventData.executionContext,
      input: eventData.input,
      attributes: eventData.attributes ?? {},
      ...(startHook && { startHook }),
      createdAt: now,
      updatedAt: now,
    } as WorkflowRun;
    const eventDoc = stripUndefined({
      runId,
      eventId: slotToEventId(FIRST_EVENT_SLOT),
      eventType: 'run_created',
      correlationId: data.correlationId,
      eventData: startHook ? { ...eventData, startHook } : eventData,
      specVersion,
      seqInBand: isFencedRunModel(runModel(specVersion))
        ? IN_BAND_SEQ_AT_RUN_CREATION
        : undefined,
      createdAt: now,
    }) as EventDocument;
    return { run, eventDoc };
  }

  type Admission =
    | { kind: 'existing' }
    | { kind: 'reject'; error: Error }
    | { kind: 'accept'; run: WorkflowRun; event: Event };

  /**
   * Admits a `start({ experimental_hook })` candidate in one transaction that
   * writes its decision and, when accepted, its run, its start Hook and
   * `run_created`. Two copies of one candidate collide on the decision's
   * unique runId, two candidates for one token on the hooks' unique token.
   * Returns the candidate's run and its `run_created`.
   */
  async function admitStartHook(
    runId: string,
    path: 'run_created' | 'run_started',
    data: RunCreatedRequest,
    startHook: StartHook
  ): Promise<{ run: WorkflowRun; event: Event; allocated: 0 | 1 }> {
    if (!supportsTransactions) {
      throw new WorkflowWorldError(
        'Start Hooks need a MongoDB replica set or sharded cluster, where admission is one transaction',
        { status: 503, code: START_HOOK_ADMISSION_DISABLED, reason: 'disabled' }
      );
    }
    const { token } = startHook;
    for (let attempt = 0; attempt < HOOK_CLAIM_MAX_ATTEMPTS; attempt++) {
      const now = new Date();
      let admission: Admission;
      try {
        admission = await atomically(async (session): Promise<Admission> => {
          const recorded = await startHookDecisionsCollection.findOne(
            { runId },
            { projection: { _id: 0, outcome: 1, token: 1, conflictingRunId: 1 }, session }
          );
          const run = await runsCollection.findOne({ runId }, { projection: { _id: 1 }, session });
          const holder = await hooksCollection.findOne(
            { token, ...holdingToken(now) },
            { projection: { _id: 0, runId: 1, hookId: 1 }, session }
          );
          const verdict = decideStartHookAdmission({
            path,
            runId,
            startHook,
            now: now.getTime(),
            retentionLimitMs,
            state: { recorded, runExists: run !== null, holder },
          });
          if (verdict.kind === 'existing') return verdict;
          const decision = {
            runId,
            ...verdict.decision,
            expireAt: new Date(startHookDecisionExpiresAt(runId)),
          } as StartHookDecisionDocument;
          if (verdict.kind === 'reject') {
            // Written, not only read, so the holder's end or takeover
            // write-conflicts with this refusal instead of committing past it.
            await hooksCollection.updateOne(
              { hookId: holder!.hookId },
              { $inc: { receiveWrites: 1 } },
              { session }
            );
            await startHookDecisionsCollection.insertOne(decision, { session });
            return { kind: 'reject', error: verdict.error };
          }
          // A retained hook whose retention ran out still occupies the unique
          // token index until this, or the TTL monitor, deletes it.
          await hooksCollection.deleteOne({ token, releaseAt: { $lte: now } }, { session });
          await startHookDecisionsCollection.insertOne(decision, { session });
          const created = newRun(runId, data, now, verdict.echo);
          await runsCollection.insertOne(stripUndefined(created.run) as WorkflowRunDocument, { session });
          const hook: Hook = {
            ...verdict.hook,
            ownerId: 'mongodb-owner',
            projectId: 'mongodb-project',
            environment: 'development',
            createdAt: now,
            specVersion: created.run.specVersion,
          };
          await hooksCollection.insertOne(stripUndefined(hook) as HookDocument, { session });
          await eventsCollection.insertOne(created.eventDoc, { session });
          return { kind: 'accept', run: created.run, event: toEvent(created.eventDoc) };
        });
      } catch (error) {
        // Another writer took the decision, the run or the token first: decide again.
        if (isMongoDuplicateKeyError(error)) continue;
        throw error;
      }
      if (admission.kind === 'accept') return { ...admission, allocated: 1 };
      if (admission.kind === 'reject') throw admission.error;
      const [run, first] = await Promise.all([
        getRunById(runId),
        eventsCollection.findOne({ runId, eventId: slotToEventId(FIRST_EVENT_SLOT) }),
      ]);
      if (!run || !first) throw new WorkflowRunNotFoundError(runId);
      return { run, event: toEvent(first), allocated: 0 };
    }
    throw new WorkflowWorldError(
      `Could not admit run "${runId}" with its start Hook under contention`,
      { status: 503 }
    );
  }

  async function createRunEvent(
    runId: string | null,
    data: RunCreatedRequest,
    resolveData: EventsResolveData,
    path: 'run_created' | 'run_started' = 'run_created'
  ): Promise<EventResult> {
    const effectiveRunId = runId || `wrun_${generateUlid()}`;
    const { startHook } = data.eventData;
    // A start Hook candidate's age is judged by its admission, which refuses
    // it with a code that stops the queued copy retrying.
    if (runId && !startHook) {
      const validationError = validateUlidTimestamp(effectiveRunId, 'wrun_');
      if (validationError) throw new WorkflowWorldError(validationError, { status: 400 });
    }
    validateAttributeChanges(
      Object.entries(data.eventData.attributes ?? {}).map(([key, value]) => ({ key, value })),
      { allowReservedAttributes: data.eventData.allowReservedAttributes === true }
    );
    if (startHook) {
      const { run, event, allocated } = await admitStartHook(effectiveRunId, path, data, startHook);
      return {
        event: filterEvent(event, resolveData),
        run: filterRun(run, entityResolveData(resolveData)),
        allocated,
      };
    }
    const { run, eventDoc } = newRun(effectiveRunId, data, new Date());
    if (
      declaredInBandFence &&
      !supportsTransactions &&
      (run.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
    ) {
      throw standaloneFenceError();
    }
    try {
      await atomically(async (session) => {
        await runsCollection.insertOne(stripUndefined(run) as WorkflowRunDocument, { session });
        await eventsCollection.insertOne(eventDoc, { session });
      });
    } catch (error) {
      if (isMongoDuplicateKeyError(error)) {
        throw new EntityConflictError(`Workflow run "${effectiveRunId}" already exists`);
      }
      throw error;
    }
    return {
      event: filterEvent(toEvent(eventDoc), resolveData),
      run: filterRun(run, entityResolveData(resolveData)),
      allocated: 1,
    };
  }

  async function appendStepOrWait9(
    currentRun: WorkflowRun,
    data: AnyEventRequest,
    fence: Fence,
    at: Date,
    specVersion: number,
    resolveData: EventsResolveData,
    eventCount: number | undefined
  ): Promise<EventResult> {
    const refusal = spec9AppendRefusal(currentRun, data, fence);
    if (refusal) throw refusal;

    const runId = currentRun.runId;
    const correlationId = data.correlationId!;
    const body: Omit<EventDocument, 'runId' | 'eventId'> = {
      eventType: data.eventType,
      correlationId,
      eventData: 'eventData' in data ? data.eventData : undefined,
      specVersion,
      createdAt: at,
    };

    const { events } = await commitWith(runId, fence, async (session) => {
      if (isStepOrWaitEvent(data.eventType) && SPEC9_NEEDS_LIVE_RUN.has(data.eventType)) {
        await ensureRunAlive(runId, session, async () => {});
      }

      switch (data.eventType) {
        case 'step_created': {
          await stepsCollection.updateOne(
            { runId, stepId: correlationId },
            {
              $setOnInsert: stripUndefined({
                runId,
                stepId: correlationId,
                stepName: data.eventData.stepName,
                status: 'pending',
                input: data.eventData.input,
                attempt: 0,
                createdAt: at,
                updatedAt: at,
                specVersion,
              }),
            },
            { upsert: true, session }
          );
          break;
        }

        case 'step_started': {
          const existing = await stepsCollection.findOne(
            { runId, stepId: correlationId },
            { session }
          );
          const ed = (data.eventData ?? {}) as Record<string, unknown>;
          const attempt =
            stepStartAttempt(data) ?? (existing ? (existing.attempt ?? 0) + 1 : 1);
          if (!existing) {
            await stepsCollection.updateOne(
              { runId, stepId: correlationId },
              {
                $setOnInsert: stripUndefined({
                  runId,
                  stepId: correlationId,
                  stepName: typeof ed.stepName === 'string' ? ed.stepName : '',
                  status: 'running',
                  input: ed.input,
                  attempt,
                  startedAt: at,
                  createdAt: at,
                  updatedAt: at,
                  specVersion,
                }),
              },
              { upsert: true, session }
            );
          } else if (!isTerminalStepStatus(existing.status)) {
            const set: Record<string, unknown> = {
              status: 'running',
              attempt,
              startedAt: existing.startedAt ?? at,
              updatedAt: at,
            };
            if (!existing.stepName && typeof ed.stepName === 'string') {
              set.stepName = ed.stepName;
            }
            if (existing.input === undefined && ed.input !== undefined) {
              set.input = ed.input;
            }
            await stepsCollection.updateOne(
              { runId, stepId: correlationId, status: { $nin: TERMINAL_STEP } },
              { $set: stripUndefined(set), $unset: { retryAfter: '' } },
              { session }
            );
          }
          break;
        }

        case 'step_retrying': {
          const set: Record<string, unknown> = {
            status: 'pending',
            error: data.eventData.error,
            updatedAt: at,
          };
          const unset: Record<string, ''> = {};
          if (data.eventData.retryAfter) set.retryAfter = data.eventData.retryAfter;
          else unset.retryAfter = '';
          await stepsCollection.updateOne(
            { runId, stepId: correlationId, status: { $nin: TERMINAL_STEP } },
            {
              $set: stripUndefined(set),
              ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
            },
            { session }
          );
          break;
        }

        case 'step_completed': {
          await stepsCollection.updateOne(
            { runId, stepId: correlationId, status: { $nin: TERMINAL_STEP } },
            {
              $set: stripUndefined({
                status: 'completed',
                output: data.eventData.result,
                completedAt: at,
                updatedAt: at,
              }),
            },
            { session }
          );
          break;
        }

        case 'step_failed': {
          await stepsCollection.updateOne(
            { runId, stepId: correlationId, status: { $nin: TERMINAL_STEP } },
            {
              $set: stripUndefined({
                status: 'failed',
                error: data.eventData.error,
                completedAt: at,
                updatedAt: at,
              }),
            },
            { session }
          );
          break;
        }

        case 'wait_created': {
          await waitsCollection.updateOne(
            { runId, waitId: correlationId },
            {
              $setOnInsert: stripUndefined({
                waitId: correlationId,
                runId,
                status: 'waiting',
                resumeAt: data.eventData.resumeAt,
                createdAt: at,
                updatedAt: at,
                specVersion,
              }),
            },
            { upsert: true, session }
          );
          break;
        }

        case 'wait_completed': {
          await waitsCollection.updateOne(
            { runId, waitId: correlationId },
            {
              $set: {
                status: 'completed',
                completedAt: at,
                updatedAt: at,
              },
            },
            { session }
          );
          break;
        }
      }

      return { value: undefined, events: [body] };
    });

    // An outcome may settle after its run ended. The purge re-reads the run
    // after this commit, so a run that ended after `currentRun` was read is
    // caught too.
    if (
      !(isStepOrWaitEvent(data.eventType) && SPEC9_NEEDS_LIVE_RUN.has(data.eventType)) &&
      (isTerminalWorkflowRunStatus(currentRun.status) ||
        purgesUserDataOnFinish(currentRun.attributes))
    ) {
      await purgeRunIfRequested(runId);
    }

    const skipped = await reportSkipped(runId, events[0].eventId, eventCount, resolveData);
    return {
      event: filterEvent(events[0], resolveData),
      allocated: events.length,
      ...(skipped ?? {}),
    } as EventResult;
  }

  /**
   * A spec 10 rate write. Inside the write's transaction the slot is decided
   * from the key's `tat`, and the new one stored with the event only if the
   * key still holds the one read; otherwise the commit starts over and
   * decides again.
   */
  async function appendRate(
    currentRun: WorkflowRun,
    data: AnyEventRequest,
    fence: Fence,
    at: Date,
    specVersion: number,
    resolveData: EventsResolveData,
    eventCount: number | undefined
  ): Promise<EventResult> {
    const runId = currentRun.runId;
    const correlationId = data.correlationId;
    const callEvents = correlationId
      ? (await eventsCollection.find({ runId, correlationId }).toArray()).map(toEvent)
      : [];
    const plan = planRateWrite(currentRun, data, fence, callEvents, Date.now());

    const { events } = await commitWith(runId, fence, async (session) => {
      await ensureRunAlive(runId, session, async () => {});
      const stored =
        plan.kind === 'reserve'
          ? await rateLimitsCollection.findOne({ _id: plan.call.key }, { session })
          : null;
      const { event: rate, reserved } = decideRateWrite(plan, stored?.tatUs, Date.now(), at);
      if (reserved) {
        try {
          if (stored) {
            const { matchedCount } = await rateLimitsCollection.updateOne(
              { _id: reserved.key, tatUs: stored.tatUs },
              { $set: { tatUs: reserved.tatUs } },
              { session }
            );
            if (matchedCount === 0) throw new SlotTaken();
          } else {
            await rateLimitsCollection.insertOne({ _id: reserved.key, tatUs: reserved.tatUs }, { session });
          }
        } catch (error) {
          if (isMongoDuplicateKeyError(error)) throw new SlotTaken();
          throw error;
        }
      }
      return {
        value: undefined,
        events: [{ ...rate, correlationId, specVersion, createdAt: at }],
      };
    });

    const event = events[0];
    const skipped = await reportSkipped(runId, event.eventId, eventCount, resolveData);
    return {
      event: filterEvent(event, resolveData),
      allocated: 1,
      ...(skipped ?? {}),
    } as EventResult;
  }

  async function createEvent(
    runId: string | null,
    data: AnyEventRequest,
    params?: CreateEventParams
  ): Promise<EventResult> {
    const fence = parseFence(data, params);
    const resolveData: EventsResolveData = params?.resolveData ?? 'all';
    if (data.eventType === 'run_created') {
      return createRunEvent(runId, data, resolveData);
    }
    if (!runId) {
      throw new WorkflowWorldError('runId is required for non-run_created events', { status: 400 });
    }
    if (
      (data.eventType.startsWith('step_') ||
        data.eventType.startsWith('hook_') ||
        data.eventType.startsWith('wait_')) &&
      !data.correlationId
    ) {
      throw new WorkflowWorldError(`${data.eventType} requires a correlationId`, { status: 400 });
    }
    if (!supportsTransactions && fence.kind === 'in-band') {
      throw standaloneFenceError();
    }

    const now = new Date();
    return refuseStaleFirst(runId, fence, () => readSnapshot(runId), async () => {
      try {
        return await applyEvent(runId, data, fence, now, params);
      } catch (error) {
        if (!(error instanceof RunEnded)) throw error;
        // Replayed against the ended run, the write is refused the way the
        // read that admitted it would have refused it.
        return applyEvent(runId, data, fence, now, params);
      }
    });
  }

  async function applyEvent(
    runId: string,
    data: AnyEventRequest,
    fence: Fence,
    now: Date,
    params?: CreateEventParams
  ): Promise<EventResult> {
    const resolveData: EventsResolveData = params?.resolveData ?? 'all';
    const entityRD = entityResolveData(resolveData);
    const specVersion = data.specVersion ?? SPEC_VERSION_CURRENT;
    let currentRun = await getRunById(runId);

    // Resilient start: a run_started for a run whose run_created never landed
    // carries what it takes to create the run here. Create and start in one
    // transaction so a 412 cannot leave run_created behind. A standalone
    // server has no transaction, so an in-band start is refused before any
    // write; an unfenced start still undoes a partial insert.
    if (data.eventType === 'run_started' && !currentRun && data.eventData) {
      const startData = data.eventData;
      if (startData.deploymentId && startData.workflowName && startData.input !== undefined) {
        const refusal = resilientStartRefusal(runId, specVersion, fence);
        if (refusal) throw refusal;
        // A start Hook candidate's age is judged by its admission, which
        // refuses it with a code that stops the queued copy retrying.
        const validationError = !startData.startHook && validateUlidTimestamp(runId, 'wrun_');
        if (validationError) throw new WorkflowWorldError(validationError, { status: 400 });
        validateAttributeChanges(
          Object.entries(startData.attributes ?? {}).map(([key, value]) => ({ key, value })),
          { allowReservedAttributes: startData.allowReservedAttributes === true }
        );
        if (requiresNewerWorld(specVersion)) {
          throw new RunNotSupportedError(specVersion, SPEC_VERSION_CURRENT);
        }
        const model = runModel(specVersion);
        const fence9 = fenceFor(model, fence);
        if (!supportsTransactions && fence9.kind === 'in-band') {
          throw standaloneFenceError();
        }
        const at = eventTime(fence9, params, now);
        const fenced = isFencedRunModel(model);
        const createdEventData = {
          deploymentId: startData.deploymentId,
          workflowName: startData.workflowName,
          input: startData.input,
          executionContext: startData.executionContext,
          attributes: startData.attributes,
          allowReservedAttributes: startData.allowReservedAttributes,
          encryptionPublicKey: startData.encryptionPublicKey,
        };
        if (startData.startHook) {
          // A start Hook candidate's admission commits its run and run_created
          // on their own, since its decision is final; the start is the ordinary
          // one below.
          await createRunEvent(
            runId,
            {
              eventType: 'run_created',
              specVersion,
              eventData: { ...createdEventData, startHook: startData.startHook },
            },
            resolveData,
            'run_started'
          );
          currentRun = await getRunById(runId);
        } else {
          const run = {
            runId,
            deploymentId: startData.deploymentId,
            workflowName: startData.workflowName,
            status: 'running',
            specVersion,
            executionContext: startData.executionContext,
            input: startData.input,
            attributes: startData.attributes ?? {},
            createdAt: now,
            updatedAt: at,
            startedAt: at,
          } as WorkflowRun;
          const createdDoc = stripUndefined({
            runId,
            eventId: slotToEventId(FIRST_EVENT_SLOT),
            eventType: 'run_created',
            eventData: createdEventData,
            specVersion,
            seqInBand: fenced ? IN_BAND_SEQ_AT_RUN_CREATION : undefined,
            createdAt: at,
          }) as EventDocument;
          const startedDoc = stripUndefined({
            runId,
            eventId: slotToEventId(FIRST_EVENT_SLOT + 1),
            eventType: 'run_started',
            specVersion,
            seqInBand: fenced
              ? IN_BAND_SEQ_AT_RUN_CREATION + (fence9.kind === 'in-band' ? 1 : 0)
              : undefined,
            createdAt: at,
          }) as EventDocument;
          const runDoc = stripUndefined({ ...run }) as WorkflowRunDocument;

          const assertOpen = async (session?: ClientSession): Promise<void> => {
            const existing = await runsCollection.findOne({ runId }, { session });
            if (existing) throw new ResilientLostRace();
            if (fence9.kind !== 'in-band') return;
            const tail = await readTail(runId, session);
            const hasEvents = tail.slot !== null && tail.slot >= FIRST_EVENT_SLOT;
            const currentIb = hasEvents ? tail.seqInBand : IN_BAND_SEQ_AT_RUN_CREATION;
            if (currentIb !== fence9.expectedSeqInBand) {
              throw supersededError(runId, fence9.expectedSeqInBand, {
                seq: hasEvents ? (tail.slot as number) : 0,
                seqInBand: currentIb,
              });
            }
          };

          try {
            if (supportsTransactions) {
              await atomically(async (session) => {
                await assertOpen(session);
                // Fresh copies: withTransaction may run the callback again, and
                // insertOne stamps `_id` onto the document it is given.
                await runsCollection.insertOne(stripUndefined({ ...run }) as WorkflowRunDocument, {
                  session,
                });
                await eventsCollection.insertOne(stripUndefined({ ...createdDoc }), { session });
                await eventsCollection.insertOne(stripUndefined({ ...startedDoc }), { session });
              });
            } else {
              let runInserted = false;
              let createdInserted = false;
              try {
                await assertOpen();
                await runsCollection.insertOne(runDoc);
                runInserted = true;
                await eventsCollection.insertOne(createdDoc);
                createdInserted = true;
                await eventsCollection.insertOne(startedDoc);
              } catch (error) {
                if (runInserted) {
                  if (createdInserted) {
                    await eventsCollection.deleteOne({ runId, eventId: createdDoc.eventId });
                  }
                  await runsCollection.deleteOne({ runId });
                }
                throw error;
              }
            }
            const event = toEvent(startedDoc);
            const skipped = await reportSkipped(
              runId,
              event.eventId,
              params?.eventCount,
              resolveData
            );
            // Creation is synthesized for the missing run; allocated counts only
            // the run_started this request appended (matches starter).
            return {
              event: filterEvent(event, resolveData),
              run: filterRun(run, entityRD),
              allocated: 1,
              ...(skipped ?? {}),
            } as EventResult;
          } catch (error) {
            if (!(error instanceof ResilientLostRace) && !isMongoDuplicateKeyError(error)) {
              throw error;
            }
            currentRun = await getRunById(runId);
          }
        }
      }
    }

    if (!currentRun) throw new WorkflowRunNotFoundError(runId);
    if (requiresNewerWorld(currentRun.specVersion)) {
      throw new RunNotSupportedError(currentRun.specVersion as number, SPEC_VERSION_CURRENT);
    }

    const model = runModel(currentRun.specVersion);
    if (model === 'legacy') {
      return handleLegacyEvent(runId, data, resolveData);
    }
    if (model === 'pre-slot') {
      // Written before positional event IDs: its log cannot be extended.
      if (data.eventType === 'run_cancelled') {
        if (currentRun.status === 'cancelled') {
          return { run: filterRun(currentRun, entityRD) };
        }
        if (isTerminalWorkflowRunStatus(currentRun.status)) {
          throw new EntityConflictError(
            `Cannot transition run from terminal state "${currentRun.status}"`
          );
        }
        return handleLegacyEvent(runId, data, resolveData);
      }
      throw new EntityConflictError(
        `Run "${runId}" predates positional event IDs; finish or cancel it on the World version that created it`
      );
    }

    const fence9 = fenceFor(model, fence);
    const at = eventTime(fence9, params, now);

    if (isRateEventType(data.eventType)) {
      return appendRate(currentRun, data, fence9, at, specVersion, resolveData, params?.eventCount);
    }

    if (model === 'single-orchestrator' && isStepOrWaitEvent(data.eventType)) {
      return appendStepOrWait9(
        currentRun,
        data,
        fence9,
        at,
        specVersion,
        resolveData,
        params?.eventCount
      );
    }

    const runIsTerminal = isTerminalWorkflowRunStatus(currentRun.status);
    const lazyStepStart =
      data.eventType === 'step_started' && isChildEntityCreationEvent(data);

    const body: Omit<EventDocument, 'runId' | 'eventId'> = {
      eventType: data.eventType,
      correlationId: data.correlationId,
      eventData: 'eventData' in data ? data.eventData : undefined,
      specVersion,
      createdAt: at,
    };

    const finish = async (
      event: Event,
      entities: Omit<EventResult, 'event'> = {},
      allocated = 1
    ): Promise<EventResult> => {
      const skipped = await reportSkipped(runId, event.eventId, params?.eventCount, resolveData);
      return {
        ...entities,
        event: filterEvent(event, resolveData),
        allocated,
        ...(skipped ?? {}),
      } as EventResult;
    };

    // =========================================================================
    // Terminal run guards
    // =========================================================================
    if (runIsTerminal) {
      const purged = isTerminalRunEventType(data.eventType)
        ? await purgeRunIfRequested(runId)
        : undefined;
      if (data.eventType === 'run_cancelled' && currentRun.status === 'cancelled') {
        const { events } = await commitWith(runId, fence9, async () => ({
          value: undefined,
          events: [body],
        }));
        return finish(events[0], { run: filterRun(purged ?? currentRun, entityRD) }, events.length);
      }
      if (data.eventType === 'run_started') {
        throw new RunExpiredError(
          `Workflow run "${runId}" is already in terminal state "${currentRun.status}"`,
          runId,
          currentRun.status
        );
      }
      if (isTerminalRunEventType(data.eventType)) {
        throw new EntityConflictError(
          `Cannot transition run from terminal state "${currentRun.status}"`
        );
      }
      if (
        data.eventType === 'step_created' ||
        data.eventType === 'hook_created' ||
        data.eventType === 'wait_created' ||
        lazyStepStart
      ) {
        throw new EntityConflictError(
          `Cannot create new entities on terminal run in state "${currentRun.status}"`
        );
      }
      if (data.eventType === 'attr_set') {
        throw new EntityConflictError(
          `Cannot set attributes on run in terminal state "${currentRun.status}"`
        );
      }
    }

    const stepNotUpdated = async (stepId: string): Promise<never> => {
      const existing = await getStepById(runId, stepId);
      if (!existing) {
        throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
      }
      if (isTerminalStepStatus(existing.status)) {
        throw new EntityConflictError(`Cannot modify step in terminal state "${existing.status}"`);
      }
      if (existing.retryAfter && existing.retryAfter.getTime() > Date.now()) {
        throw new TooEarlyError(
          `Cannot start step "${stepId}": retryAfter timestamp has not been reached yet`,
          { retryAfter: Math.ceil((existing.retryAfter.getTime() - Date.now()) / 1000) }
        );
      }
      throw new EntityConflictError(`Step "${stepId}" could not be updated`);
    };

    switch (data.eventType) {
      // =======================================================================
      // Run lifecycle
      // =======================================================================
      case 'run_started': {
        if (currentRun.status === 'running') {
          if (fence9.kind === 'in-band') {
            assertFence(runId, fence9, await readTail(runId));
          }
          return { run: filterRun(currentRun, entityRD), allocated: 0 } as EventResult;
        }
        const { value: run, events } = await commitWith(runId, fence9, async (session) => {
          const updated = await runsCollection.findOneAndUpdate(
            { runId, status: 'pending' },
            [{ $set: { status: 'running', startedAt: { $ifNull: ['$startedAt', at] }, updatedAt: at } }],
            { returnDocument: 'after', session }
          );
          return {
            value: updated ? (cleanMongoDoc(updated) as WorkflowRun) : null,
            events: updated ? [{ ...body, eventData: undefined }] : [],
          };
        });
        if (!run) {
          const latest = (await getRunById(runId))!;
          if (isTerminalWorkflowRunStatus(latest.status)) {
            throw new RunExpiredError(
              `Workflow run "${runId}" is already in terminal state "${latest.status}"`,
              runId,
              latest.status
            );
          }
          if (fence9.kind === 'in-band') {
            assertFence(runId, fence9, await readTail(runId));
          }
          return { run: filterRun(latest, entityRD), allocated: 0 } as EventResult;
        }
        return finish(events[0], { run: filterRun(run, entityRD) }, events.length);
      }

      case 'run_completed':
      case 'run_failed':
      case 'run_cancelled': {
        const changes: Record<string, unknown> = { completedAt: at, updatedAt: at };
        if (data.eventType === 'run_completed') {
          Object.assign(changes, { status: 'completed', output: data.eventData.output });
        } else if (data.eventType === 'run_failed') {
          Object.assign(changes, {
            status: 'failed',
            error: data.eventData.error,
            errorCode: data.eventData.errorCode,
          });
        } else {
          changes.status = 'cancelled';
        }
        const { value: run, events } = await commitWith(runId, fence9, async (session) => {
          const updated = await runsCollection.findOneAndUpdate(
            { runId, status: { $nin: TERMINAL_RUN } },
            { $set: stripUndefined(changes) },
            { returnDocument: 'after', session }
          );
          if (updated) {
            // A run that ended releases its hook tokens and its waits.
            await sweepRunHooks(runId, new Date(), session);
            await waitsCollection.deleteMany({ runId }, { session });
          }
          return {
            value: updated ? (cleanMongoDoc(updated) as WorkflowRun) : null,
            events: updated ? [body] : [],
          };
        });
        if (!run) {
          const latest = (await getRunById(runId))!;
          if (data.eventType === 'run_cancelled' && latest.status === 'cancelled') {
            return applyEvent(runId, data, fence, now, params);
          }
          throw new EntityConflictError(
            `Cannot transition run from terminal state "${latest.status}"`
          );
        }
        const purged = await purgeRunIfRequested(runId);
        return finish(events[0], { run: filterRun(purged ?? run, entityRD) }, events.length);
      }

      case 'attr_set': {
        const { changes, allowReservedAttributes } = data.eventData;
        if (data.correlationId && data.eventData.writer.type === 'workflow') {
          const duplicate = await eventsCollection.findOne({
            runId,
            correlationId: data.correlationId,
            eventType: 'attr_set',
          });
          if (duplicate) {
            throw new EntityConflictError(
              `attr_set for correlationId "${data.correlationId}" already exists in run "${runId}"`
            );
          }
        }
        for (let attempt = 0; attempt < ATTR_SET_MAX_ATTEMPTS; attempt++) {
          // Compare-and-set on a version counter, so two writers cannot both
          // apply their changes to the same starting set.
          const { value: run, events } = await commitWith(runId, fence9, async (session) => {
            const version = await runsCollection.findOne(
              { runId },
              { projection: { attributesVersion: 1, attributes: 1, status: 1 }, session }
            );
            if (!version) throw new WorkflowRunNotFoundError(runId);
            if (isTerminalWorkflowRunStatus(version.status)) {
              throw new EntityConflictError(
                `Cannot set attributes on run in terminal state "${version.status}"`
              );
            }
            const existing = (version.attributes as Record<string, string> | undefined) ?? {};
            validateAttributeChanges(changes, {
              existingKeys: Object.keys(existing),
              allowReservedAttributes: allowReservedAttributes === true,
            });
            const attributes = applyAttributeChanges(existing, changes);
            if (Object.keys(attributes).length > ATTRIBUTE_MAX_PER_RUN) {
              throw new AttributeValidationError(
                `Run attribute count would exceed limit ${ATTRIBUTE_MAX_PER_RUN}`
              );
            }
            const updated = await runsCollection.findOneAndUpdate(
              {
                runId,
                status: { $nin: TERMINAL_RUN },
                attributesVersion:
                  version.attributesVersion === undefined
                    ? { $exists: false }
                    : version.attributesVersion,
              },
              { $set: { attributes, updatedAt: at }, $inc: { attributesVersion: 1 } },
              { returnDocument: 'after', session }
            );
            return {
              value: updated ? (cleanMongoDoc(updated) as WorkflowRun) : null,
              events: updated ? [body] : [],
            };
          });
          if (run) return finish(events[0], { run: filterRun(run, entityRD) }, events.length);
        }
        throw new WorkflowWorldError(
          `Could not apply attributes to run "${runId}" under contention`,
          { status: 503 }
        );
      }

      // =======================================================================
      // Step lifecycle
      // =======================================================================
      case 'step_created': {
        const stepId = data.correlationId;
        const step: Step = {
          runId,
          stepId,
          stepName: data.eventData.stepName,
          status: 'pending',
          input: data.eventData.input,
          attempt: 0,
          createdAt: at,
          updatedAt: at,
          specVersion,
        };
        try {
          const { events } = await commitWith(runId, fence9, async (session) => {
            await stepsCollection.insertOne(stripUndefined(step) as StepDocument, { session });
            await ensureRunAlive(runId, session, () => stepsCollection.deleteOne({ runId, stepId }));
            return { value: undefined, events: [body] };
          });
          return finish(events[0], { step: filterStep(step, entityRD) }, events.length);
        } catch (error) {
          if (isMongoDuplicateKeyError(error)) {
            throw new EntityConflictError(`Step "${stepId}" already exists`);
          }
          throw error;
        }
      }

      case 'step_started': {
        const stepId = data.correlationId;
        const existing = await getStepById(runId, stepId);
        if (lazyStepStart && existing) {
          throw new EntityConflictError(`Step "${stepId}" already created`);
        }
        if (!lazyStepStart && !existing) {
          throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
        }
        if (existing) {
          if (isTerminalStepStatus(existing.status)) {
            throw new EntityConflictError(`Cannot modify step in terminal state "${existing.status}"`);
          }
          // A start on an ended run is refused even when the step reads
          // `running`: that is a redelivery of a start an earlier delivery
          // already claimed, and its outcome would never be read.
          if (runIsTerminal) {
            throw new RunExpiredError(
              `Cannot start step on run in terminal state "${currentRun.status}"`,
              runId,
              currentRun.status as 'completed' | 'failed' | 'cancelled'
            );
          }
          if (existing.retryAfter && existing.retryAfter.getTime() > Date.now()) {
            throw new TooEarlyError(
              `Cannot start step "${stepId}": retryAfter timestamp has not been reached yet`,
              { retryAfter: Math.ceil((existing.retryAfter.getTime() - Date.now()) / 1000) }
            );
          }
        }

        // The step's input belongs on step_created, not on step_started.
        const { input: lazyInput, ...startEventData } = (data.eventData ?? {}) as {
          input?: unknown;
        } & Record<string, unknown>;
        const startedBody = { ...body, eventData: data.eventData ? startEventData : undefined };

        if (lazyStepStart) {
          // Lazy start: the step insert is the ownership claim. Only the
          // caller whose insert lands runs the step body.
          const step: Step = {
            runId,
            stepId,
            stepName: String(startEventData.stepName),
            status: 'running',
            input: lazyInput,
            attempt: 1,
            startedAt: at,
            createdAt: at,
            updatedAt: at,
            specVersion,
          };
          try {
            const { events } = await commitWith(runId, fence9, async (session) => {
              await stepsCollection.insertOne(stripUndefined(step) as StepDocument, { session });
              await ensureRunAlive(runId, session, () => stepsCollection.deleteOne({ runId, stepId }));
              return {
                value: undefined,
                events: [
                  {
                    ...body,
                    eventType: 'step_created',
                    eventData: { stepName: startEventData.stepName, input: lazyInput },
                  },
                  startedBody,
                ],
              };
            });
            return finish(events[1], { step: filterStep(step, entityRD), stepCreated: true }, events.length);
          } catch (error) {
            if (isMongoDuplicateKeyError(error)) {
              throw new EntityConflictError(`Step "${stepId}" already created`);
            }
            throw error;
          }
        }

        const { value: step, events } = await commitWith(runId, fence9, async (session) => {
          const before = await stepsCollection.findOneAndUpdate(
            {
              runId,
              stepId,
              status: { $nin: TERMINAL_STEP },
              $or: [{ retryAfter: { $exists: false } }, { retryAfter: { $lte: now } }],
            },
            [
              {
                $set: {
                  status: 'running',
                  attempt: { $add: [{ $ifNull: ['$attempt', 0] }, 1] },
                  startedAt: { $ifNull: ['$startedAt', at] },
                  updatedAt: at,
                },
              },
              { $unset: 'retryAfter' },
            ],
            { returnDocument: 'before', session }
          );
          if (!before) return { value: null, events: [] };
          const { retryAfter: _retryAfter, ...kept } = cleanMongoDoc(before) as Step;
          const started: Step = {
            ...kept,
            status: 'running',
            attempt: (kept.attempt ?? 0) + 1,
            startedAt: kept.startedAt ?? at,
            updatedAt: at,
          };
          // Another delivery may have started the step since `existing` was
          // read, so the undo takes back only this update: its attempt, and
          // the fields it set while no later write has replaced them. When two
          // refused deliveries undo out of order, the attempt is right but the
          // status stays `running`; the run has ended, so nothing reads it.
          const ours = {
            $and: [{ $eq: ['$status', 'running'] }, { $eq: ['$attempt', started.attempt] }],
          };
          const restore = (field: string, value: unknown) => ({
            $cond: [ours, value == null ? '$$REMOVE' : { $literal: value }, `$${field}`],
          });
          await ensureRunAlive(runId, session, () =>
            stepsCollection.updateOne({ runId, stepId }, [
              {
                $set: {
                  attempt: { $subtract: ['$attempt', 1] },
                  status: restore('status', before.status),
                  startedAt: restore('startedAt', before.startedAt),
                  retryAfter: restore('retryAfter', before.retryAfter),
                },
              },
            ])
          );
          return { value: started, events: [startedBody] };
        });
        if (!step) return stepNotUpdated(stepId);
        return finish(events[0], { step: filterStep(step, entityRD) }, events.length);
      }

      case 'step_completed':
      case 'step_failed':
      case 'step_retrying': {
        const stepId = data.correlationId;
        const set: Record<string, unknown> = { updatedAt: at };
        const unset: Record<string, ''> = {};
        const filter: Document = { runId, stepId, status: { $nin: TERMINAL_STEP } };
        if (data.eventType === 'step_completed') {
          Object.assign(set, { status: 'completed', output: data.eventData.result, completedAt: at });
        } else if (data.eventType === 'step_failed') {
          Object.assign(set, { status: 'failed', error: data.eventData.error, completedAt: at });
        } else {
          Object.assign(set, { status: 'pending', error: data.eventData.error });
          if (data.eventData.retryAfter) set.retryAfter = data.eventData.retryAfter;
          else unset.retryAfter = '';
          // A step in flight may still record its outcome on an ended run,
          // but a retry schedules more work, which an ended run never runs.
          if (runIsTerminal) filter.status = 'running';
        }
        const { value: step, events } = await commitWith(runId, fence9, async (session) => {
          const updated = await stepsCollection.findOneAndUpdate(
            filter,
            {
              $set: stripUndefined(set),
              ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
            },
            { returnDocument: 'after', session }
          );
          return {
            value: updated ? (cleanMongoDoc(updated) as Step) : null,
            events: updated ? [body] : [],
          };
        });
        if (!step) {
          if (data.eventType === 'step_retrying' && runIsTerminal) {
            const latest = await getStepById(runId, stepId);
            if (latest && !isTerminalStepStatus(latest.status)) {
              throw new RunExpiredError(
                `Cannot modify non-running step on run in terminal state "${currentRun.status}"`,
                runId,
                currentRun.status as 'completed' | 'failed' | 'cancelled'
              );
            }
          }
          return stepNotUpdated(stepId);
        }
        // A step still running when its run ended may settle afterwards. The
        // purge re-reads the run, so a run that ended after `currentRun` was
        // read is caught too.
        if (
          (runIsTerminal || purgesUserDataOnFinish(currentRun.attributes)) &&
          (await purgeRunIfRequested(runId))
        ) {
          return finish(
            events[0],
            { step: filterStep((await getStepById(runId, stepId))!, entityRD) },
            events.length
          );
        }
        return finish(events[0], { step: filterStep(step, entityRD) }, events.length);
      }

      // =======================================================================
      // Hooks
      // =======================================================================
      case 'hook_created': {
        const hookId = data.correlationId;
        refuseStartHookCreate(runId, hookId);
        const { token } = data.eventData;
        if (data.eventData.force === true && declaredInBandFence && !supportsTransactions) {
          throw standaloneFenceError();
        }
        // Without a transaction a takeover cannot be ordered against a
        // delivery to the victim, so a forced create is an ordinary one.
        const force = data.eventData.force === true && supportsTransactions;
        const { tokenRetentionUntil } = data.eventData;
        // A replay whose hook another run has since taken over must not take
        // the token back.
        if (
          await eventsCollection.findOne(
            { runId, correlationId: hookId, eventType: 'hook_created' },
            { projection: { _id: 1 } }
          )
        ) {
          throw new EntityConflictError(`Hook "${hookId}" already created`);
        }
        for (let attempt = 0; attempt < HOOK_CLAIM_MAX_ATTEMPTS; attempt++) {
          const wallNow = new Date();
          const holder = await readTokenHolder(token, wallNow);
          const decision = decideHookCreate({ runId, hookId, force }, holder);
          if (decision.kind === 'duplicate') {
            throw new EntityConflictError(`Hook "${hookId}" already created`);
          }
          if (decision.kind === 'conflict') {
            const { value: committed, events } = await commitWith(runId, fence9, async (session) => {
              if (
                await eventsCollection.findOne(
                  { runId, correlationId: hookId, eventType: 'hook_created' },
                  { projection: { _id: 1 }, session }
                )
              ) {
                throw new EntityConflictError(`Hook "${hookId}" already created`);
              }
              const stillHeld = await hooksCollection.findOne(
                { hookId: holder!.hookId, token, ...holdingToken(wallNow) },
                { projection: { _id: 1 }, session }
              );
              if (!stillHeld) return { value: false, events: [] };
              await ensureRunAlive(runId, session, async () => undefined);
              return {
                value: true,
                events: [
                  {
                    ...body,
                    eventType: 'hook_conflict',
                    eventData: {
                      token,
                      conflictingRunId: decision.conflictingRunId,
                      ...(decision.forceRefusedReason && {
                        forceRefusedReason: decision.forceRefusedReason,
                      }),
                    },
                  },
                ],
              };
            });
            if (committed) return finish(events[0], {}, events.length);
            await lostRoundBackoff(attempt);
            continue;
          }
          const hook: Hook = {
            runId,
            hookId,
            token,
            metadata: data.eventData.metadata,
            ownerId: 'mongodb-owner',
            projectId: 'mongodb-project',
            environment: 'development',
            createdAt: at,
            specVersion,
            isWebhook: data.eventData.isWebhook,
            isSystem: data.eventData.isSystem,
            // Stored as a Date: the sweep and reads compare it with $gt, which
            // never matches a string.
            tokenRetentionUntil: tokenRetentionUntil && new Date(tokenRetentionUntil),
            ...(decision.kind === 'takeover' && { claimedFrom: decision.claimedFrom }),
          };
          const events: EventInsert[] = [];
          if (decision.kind === 'takeover') {
            const { victim, claimedFrom } = decision;
            if (victim.live) {
              events.push({
                runId: victim.runId,
                eventType: 'hook_disposed',
                correlationId: victim.hookId,
                eventData: { token, forceClaimedBy: { runId, hookId } },
                specVersion: holder?.run.specVersion ?? specVersion,
                createdAt: at,
              });
            }
            events.push({
              ...body,
              eventData: { ...data.eventData, forceClaimedFrom: claimedFrom },
            });
          } else {
            events.push(body);
          }
          try {
            const { value: committed, events: appended } = await commitWith(
              runId,
              fence9,
              async (session) => {
                if (
                  await eventsCollection.findOne(
                    { runId, correlationId: hookId, eventType: 'hook_created' },
                    { projection: { _id: 1 }, session }
                  )
                ) {
                  throw new EntityConflictError(`Hook "${hookId}" already created`);
                }
                if (decision.kind === 'takeover') {
                  // The victim still holds the token, and has neither ended
                  // (if it was live) nor lapsed (if it was retained).
                  const { victim } = decision;
                  const removed = await hooksCollection.findOneAndDelete(
                    {
                      hookId: victim.hookId,
                      runId: victim.runId,
                      token,
                      ...(victim.live
                        ? { releaseAt: { $exists: false } }
                        : holdingToken(wallNow)),
                    },
                    { session }
                  );
                  if (!removed) return { value: false, events: [] };
                } else {
                  // A retained hook whose retention ran out still occupies the
                  // unique token index until this, or the TTL monitor, deletes it.
                  await hooksCollection.deleteOne(
                    { token, releaseAt: { $lte: wallNow } },
                    { session }
                  );
                }
                await hooksCollection.insertOne(stripUndefined(hook) as HookDocument, { session });
                await ensureRunAlive(runId, session, () =>
                  hooksCollection.deleteOne({ hookId, runId })
                );
                return { value: true, events };
              }
            );
            if (committed) {
              const allocated = appended.filter((event) => event.runId === runId).length;
              return finish(appended.at(-1)!, { hook: filterHook(hook, entityRD) }, allocated);
            }
          } catch (error) {
            // Another create took the token or this hookId first: decide again.
            if (!isMongoDuplicateKeyError(error)) throw error;
          }
          await lostRoundBackoff(attempt);
        }
        throw new WorkflowWorldError(
          `Could not create hook "${hookId}" for token under contention`,
          { status: 503 }
        );
      }

      case 'hook_received': {
        const hookId = data.correlationId;
        // Without a transaction this is check-then-append: a delivery can
        // land after a concurrent terminal transition.
        if (runIsTerminal) return refuseReceive(runId, hookId, data.eventData.token);
        const { value: held, events } = await commitWith(runId, fence9, async (session) => {
          if (!session) {
            const hook = await hooksCollection.findOne(
              { hookId, runId },
              { projection: { _id: 1 } }
            );
            return { value: hook !== null, events: hook ? [body] : [] };
          }
          // A write, not a read: a takeover or sweep that deletes or retains
          // this hook write-conflicts with it, so the delivery lands before
          // the disposal or is refused after it.
          const { matchedCount } = await hooksCollection.updateOne(
            { hookId, runId },
            { $inc: { receiveWrites: 1 } },
            { session }
          );
          if (matchedCount === 0) return { value: false, events: [] };
          await ensureRunAlive(runId, session, async () => undefined);
          return { value: true, events: [body] };
        });
        if (!held) return refuseReceive(runId, hookId, data.eventData.token);
        return finish(events[0], {}, events.length);
      }

      case 'hook_disposed': {
        if (runIsTerminal) throw new HookNotFoundError(data.correlationId);
        const { value: removed, events } = await commitWith(runId, fence9, async (session) => {
          // A retained hook belongs to an ended run, which disposes nothing.
          const deleted = await hooksCollection.findOneAndDelete(
            { hookId: data.correlationId, runId, releaseAt: { $exists: false } },
            { session }
          );
          return { value: deleted, events: deleted ? [body] : [] };
        });
        if (!removed) throw new HookNotFoundError(data.correlationId);
        return finish(events[0], {}, events.length);
      }

      // =======================================================================
      // Waits
      // =======================================================================
      case 'wait_created': {
        const waitId = data.correlationId;
        const wait: Wait = {
          waitId,
          runId,
          status: 'waiting',
          resumeAt: data.eventData.resumeAt,
          createdAt: at,
          updatedAt: at,
          specVersion,
        };
        try {
          const { events } = await commitWith(runId, fence9, async (session) => {
            await waitsCollection.insertOne(stripUndefined(wait) as WaitDocument, { session });
            await ensureRunAlive(runId, session, () => waitsCollection.deleteOne({ runId, waitId }));
            return { value: undefined, events: [body] };
          });
          return finish(events[0], { wait }, events.length);
        } catch (error) {
          if (isMongoDuplicateKeyError(error)) {
            throw new EntityConflictError(`Wait "${waitId}" already exists`);
          }
          throw error;
        }
      }

      case 'wait_completed': {
        const waitId = data.correlationId;
        const { value: wait, events } = await commitWith(runId, fence9, async (session) => {
          const updated = await waitsCollection.findOneAndUpdate(
            { runId, waitId, status: 'waiting' },
            { $set: { status: 'completed', completedAt: at, updatedAt: at } },
            { returnDocument: 'after', session }
          );
          return {
            value: updated ? (cleanMongoDoc(updated) as Wait) : null,
            events: updated ? [body] : [],
          };
        });
        if (!wait) {
          const existing = await waitsCollection.findOne({ runId, waitId });
          if (!existing) {
            throw new WorkflowWorldError(`Wait "${waitId}" not found`, { status: 404 });
          }
          throw new EntityConflictError(`Wait "${waitId}" already completed`);
        }
        return finish(events[0], { wait }, events.length);
      }

      default:
        throw new WorkflowWorldError(
          `Unsupported event type: ${(data as { eventType: string }).eventType}`,
          { status: 400 }
        );
    }
  }

  async function listEventPage(
    filter: Document,
    params: ListEventsParams | ListEventsByCorrelationIdParams,
    defaultLimit: number
  ): Promise<PaginatedResponse<Event>> {
    const sortOrder = params.pagination?.sortOrder ?? 'asc';
    const limit = params.pagination?.limit ?? defaultLimit;
    const cursor = params.pagination?.cursor;
    const query: Document = { ...filter };
    if (cursor) {
      query.eventId = sortOrder === 'asc' ? { $gt: cursor } : { $lt: cursor };
    }
    const docs = await eventsCollection
      .find(query)
      .sort({ eventId: sortOrder === 'asc' ? 1 : -1 })
      .limit(limit + 1)
      .toArray();
    const hasMore = docs.length > limit;
    const data = docs.slice(0, limit).map((doc) => filterEvent(toEvent(doc), params.resolveData));
    return {
      data,
      cursor: hasMore ? (data[data.length - 1]?.eventId ?? null) : null,
      hasMore,
    };
  }

  const storage: Storage = {
    runs: {
      async get(id: string, params?: GetWorkflowRunParams) {
        const run = await getRunById(id);
        if (!run) throw new WorkflowRunNotFoundError(id);
        return filterRun((await purgedOnRead(run)) ?? run, params?.resolveData) as any;
      },

      async list(params?: ListWorkflowRunsParams) {
        const filter: Document = {};
        if (params?.workflowName) filter.workflowName = params.workflowName;
        if (params?.status !== undefined) {
          filter.status = Array.isArray(params.status) ? { $in: params.status } : params.status;
        }
        const sortOrder = params?.pagination?.sortOrder ?? 'desc';
        const cursor = params?.pagination?.cursor;
        if (cursor) {
          filter.runId = sortOrder === 'desc' ? { $lt: cursor } : { $gt: cursor };
        }
        const limit = params?.pagination?.limit ?? 100;
        const results = await runsCollection
          .find(filter)
          .sort({ runId: sortOrder === 'desc' ? -1 : 1 })
          .limit(limit + 1)
          .toArray();
        const hasMore = results.length > limit;
        const data = results
          .slice(0, limit)
          .map((row) => filterRun(cleanMongoDoc(row) as WorkflowRun, params?.resolveData));
        return {
          data,
          cursor: hasMore && data.length > 0 ? data[data.length - 1].runId : null,
          hasMore,
        } as any;
      },
    } as Storage['runs'],

    steps: {
      async get(runId: string, stepId: string, params?: GetStepParams) {
        const step = await getStepById(runId, stepId);
        if (!step) throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
        return filterStep(step, params?.resolveData) as any;
      },

      async list(params: ListWorkflowRunStepsParams) {
        const sortOrder = params.pagination?.sortOrder ?? 'desc';
        const limit = params.pagination?.limit ?? 100;
        const cursor = params.pagination?.cursor;
        const filter: Document = { runId: params.runId };
        if (cursor) {
          filter.stepId = sortOrder === 'desc' ? { $lt: cursor } : { $gt: cursor };
        }
        const results = await stepsCollection
          .find(filter)
          .sort({ stepId: sortOrder === 'desc' ? -1 : 1 })
          .limit(limit + 1)
          .toArray();
        const hasMore = results.length > limit;
        const data = results
          .slice(0, limit)
          .map((row) => filterStep(cleanMongoDoc(row) as Step, params.resolveData));
        return {
          data,
          cursor: hasMore && data.length > 0 ? data[data.length - 1].stepId : null,
          hasMore,
        } as any;
      },
    } as Storage['steps'],

    events: {
      create: createEvent as Storage['events']['create'],

      async get(runId, eventId, params) {
        const doc = await eventsCollection.findOne({ runId, eventId });
        if (!doc) {
          throw new WorkflowWorldError(`Event "${eventId}" not found in run "${runId}"`, {
            status: 404,
          });
        }
        return filterEvent(toEvent(doc), params?.resolveData);
      },

      async list(params: ListEventsParams) {
        const snapshot = await readSnapshot(params.runId);
        const page = await listEventPage({ runId: params.runId }, params, 10000);
        return {
          ...page,
          ...(snapshot ? { snapshot } : {}),
        };
      },

      async listByCorrelationId(params: ListEventsByCorrelationIdParams) {
        return listEventPage(
          { runId: params.runId, correlationId: params.correlationId },
          params,
          100
        );
      },
    },

    hooks: {
      async get(hookId: string, params?: GetHookParams) {
        const hook = await hooksCollection.findOne({ hookId, ...holdingToken(new Date()) });
        if (!hook) throw new HookNotFoundError(hookId);
        return filterHook(cleanMongoDoc(hook) as Hook, params?.resolveData);
      },

      async getByToken(token: string, params?: GetHookParams) {
        const hook = await hooksCollection.findOne({ token, ...holdingToken(new Date()) });
        if (!hook) throw new HookNotFoundError(token);
        return filterHook(cleanMongoDoc(hook) as Hook, params?.resolveData);
      },

      async list(params: ListHooksParams) {
        const filter: Document = holdingToken(new Date());
        if (params.runId) filter.runId = params.runId;
        const sortOrder = params.pagination?.sortOrder ?? 'asc';
        const cursor = params.pagination?.cursor;
        if (cursor) {
          filter.hookId = sortOrder === 'asc' ? { $gt: cursor } : { $lt: cursor };
        }
        const limit = params.pagination?.limit ?? 100;
        const results = await hooksCollection
          .find(filter)
          .sort({ hookId: sortOrder === 'asc' ? 1 : -1 })
          .limit(limit + 1)
          .toArray();
        const hasMore = results.length > limit;
        const data = results
          .slice(0, limit)
          .map((row) => filterHook(cleanMongoDoc(row) as Hook, params.resolveData));
        return {
          data,
          cursor: hasMore && data.length > 0 ? data[data.length - 1].hookId : null,
          hasMore,
        };
      },
    },
  };

  return {
    storage,
    client,
    close: async () => {
      if (!config.client) {
        await client.close();
      }
    },
  };
}
