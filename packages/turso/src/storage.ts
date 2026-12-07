/**
 * Turso Storage Implementation
 *
 * Implements the Workflow 5 event-sourced Storage surface on Turso/libSQL.
 *
 * Every `events.create()` commits its entity change and its event in one
 * `client.batch(..., 'write')`, which libSQL runs as a single write
 * transaction. The event's ID is its position in the run's log, computed by
 * the INSERT that appends it (see `slotIdExpr`), so the position is taken in
 * the same atomic operation as the commit and nothing can land behind it.
 *
 * Guarded writes use `changes()`: an UPDATE that matches no row (a step that
 * already finished, a run that already ended) leaves `changes()` at 0, and the
 * event INSERT that follows it selects nothing, so the batch commits neither.
 */

import type { Client, InStatement, InValue, ResultSet, Row } from '@libsql/client';
import {
  EntityConflictError,
  HookForceClaimedError,
  HookNotFoundError,
  RunExpiredError,
  RunNotSupportedError,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  AnyEventRequest,
  CreateEventParams,
  Event,
  EventResult,
  EventsResolveData,
  Hook,
  HookClaimedFrom,
  ListWorkflowRunsParams,
  PaginatedResponse,
  ResolveData,
  StartHook,
  Step,
  Storage,
  Wait,
  WorkflowRun,
} from '@workflow/world';
import {
  ATTRIBUTE_MAX_PER_RUN,
  AttributeValidationError,
  applyAttributeChanges,
  EVENT_ID_BODY_LENGTH,
  EVENT_ID_PREFIX,
  entityResolveData,
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  isChildEntityCreationEvent,
  isLegacySpecVersion,
  isTerminalRunEventType,
  isTerminalStepStatus,
  isTerminalWorkflowRunStatus,
  requiresNewerWorld,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_SUPPORTS_SLOT_IDENTITY,
  slotToEventId,
  stripEventDataRefs,
  validateAttributeChanges,
  validateUlidTimestamp,
} from '@workflow/world';
import { decode, encode } from 'cbor-x';
import { decideHookCreate, forceClaimedBy, type TokenHolder } from './hook-claim.js';
import {
  decideStartHookAdmission,
  hookRetentionLimitMs,
  refuseStartHookCreate,
  startHookDecisionExpiresAt,
  type StartHookDecision,
  type StartHookEcho,
} from './start-hook.js';
import { debug, generateUlid } from './utils.js';

const TERMINAL_RUN_SQL = `('completed', 'failed', 'cancelled')`;
const TERMINAL_STEP_SQL = `('completed', 'failed', 'cancelled')`;

/** How many times an attribute write retries a lost compare-and-set. */
const ATTR_SET_MAX_ATTEMPTS = 20;

/** How many times a hook_created reads, decides and writes again after its write lost a race. */
const MAX_HOOK_CLAIM_ATTEMPTS = 16;

/** Binds one run ID. */
const RUN_ALIVE_SQL = `EXISTS (SELECT 1 FROM workflow_runs WHERE run_id = ? AND status NOT IN ${TERMINAL_RUN_SQL})`;

/**
 * Binds the current time as an ISO string. `release_at` is set only by the
 * terminal sweep on a hook it retains, so a hook whose run is alive always
 * passes, without a run lookup.
 */
const HOLDS_TOKEN_SQL = '(release_at IS NULL OR release_at > ?)';

/** A token's holder as read, with the `release_at` the takeover write checks again. */
type StoredTokenHolder = TokenHolder & { releaseAt: string | null };

/** How many expired start Hook decisions one admission write deletes. */
const DECISION_GC_BATCH = 100;

/** What a creating write stores on the run and in its `run_created` event. */
type RunInput = Omit<
  Extract<AnyEventRequest, { eventType: 'run_created' }>['eventData'],
  'dynamicWorkflowCode' | 'dynamicWorkflowCodeRef'
>;

// =============================================================================
// Encoding helpers
// =============================================================================

/**
 * CBOR column encoding shared with the Drizzle schema: an empty buffer means
 * `undefined`, so `null` round-trips as a value.
 */
function encodeCbor(value: unknown): Uint8Array {
  if (value === undefined) {
    return new Uint8Array(0);
  }
  return new Uint8Array(encode(value));
}

function decodeCbor<T>(value: unknown): T | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  let bytes: Uint8Array;
  if (value instanceof ArrayBuffer) {
    bytes = new Uint8Array(value);
  } else if (ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else {
    return undefined;
  }
  if (bytes.byteLength === 0) {
    return undefined;
  }
  return decode(bytes) as T;
}

function toDate(value: unknown): Date | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  return new Date(String(value));
}

function toIso(date: Date | undefined): string | null {
  return date ? date.toISOString() : null;
}

function toNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  return Number(value);
}

/**
 * The ID of the next position in `runId`'s log, computed inside the statement
 * that appends the event. libSQL runs a write batch as one write transaction,
 * and SQLite admits one writer at a time, so the maximum read here cannot move
 * before the insert commits. The `(run_id, event_id)` primary key would reject
 * a duplicate position anyway.
 *
 * Every ID body is zero-padded to the same width, so ordering by `event_id` is
 * ordering by position, and the subquery is a single primary-key seek.
 */
function slotIdExpr(): string {
  return `'${EVENT_ID_PREFIX}' || printf('%0${EVENT_ID_BODY_LENGTH}d', COALESCE((SELECT CAST(substr(prev.event_id, ${EVENT_ID_PREFIX.length + 1}) AS INTEGER) FROM workflow_events prev WHERE prev.run_id = ? ORDER BY prev.event_id DESC LIMIT 1), ${FIRST_EVENT_SLOT - 1}) + 1)`;
}

// =============================================================================
// Row mappers
// =============================================================================

function rowToRun(row: Row): WorkflowRun {
  const status = String(row.status) as WorkflowRun['status'];
  return {
    runId: String(row.run_id),
    deploymentId: String(row.deployment_id),
    workflowName: String(row.workflow_name),
    specVersion: toNumber(row.spec_version),
    status,
    input: decodeCbor(row.input),
    output: decodeCbor(row.output),
    error: decodeCbor(row.error),
    errorCode: (row.error_code as string | null) ?? undefined,
    executionContext: decodeCbor(row.execution_context),
    attributes: decodeCbor<Record<string, string>>(row.attributes) ?? {},
    ...(row.start_hook != null && { startHook: decodeCbor<StartHookEcho>(row.start_hook) }),
    startedAt: toDate(row.started_at),
    completedAt: toDate(row.completed_at),
    createdAt: toDate(row.created_at) ?? new Date(),
    updatedAt: toDate(row.updated_at) ?? new Date(),
  } as WorkflowRun;
}

function rowToStep(row: Row): Step {
  return {
    runId: String(row.run_id),
    stepId: String(row.step_id),
    stepName: (row.step_name as string | null) ?? '',
    status: String(row.status) as Step['status'],
    input: decodeCbor(row.input),
    output: decodeCbor(row.output),
    error: decodeCbor(row.error),
    attempt: Number(row.attempt ?? 0),
    retryAfter: toDate(row.retry_after),
    startedAt: toDate(row.started_at),
    completedAt: toDate(row.completed_at),
    createdAt: toDate(row.created_at) ?? new Date(),
    updatedAt: toDate(row.updated_at) ?? new Date(),
    specVersion: toNumber(row.spec_version),
  };
}

function rowToEvent(row: Row): Event {
  const payload = decodeCbor<Record<string, unknown>>(row.payload) ?? {};
  return {
    ...payload,
    eventType: String(row.type),
    correlationId: (row.correlation_id as string | null) ?? undefined,
    runId: String(row.run_id),
    eventId: String(row.event_id),
    specVersion: toNumber(row.spec_version) ?? payload.specVersion,
    createdAt: toDate(row.created_at) ?? new Date(),
  } as Event;
}

function rowToHook(row: Row): Hook {
  return {
    hookId: String(row.hook_id),
    runId: String(row.run_id),
    token: String(row.token),
    metadata: decodeCbor(row.metadata),
    ownerId: String(row.owner_id),
    projectId: String(row.project_id),
    environment: String(row.environment),
    createdAt: toDate(row.created_at) ?? new Date(),
    specVersion: toNumber(row.spec_version),
    isWebhook: row.is_webhook === null ? undefined : Boolean(row.is_webhook),
    isSystem: row.is_system === null ? undefined : Boolean(row.is_system),
    tokenRetentionUntil: toDate(row.token_retention_until),
    claimedFrom: decodeCbor<HookClaimedFrom>(row.claimed_from),
  };
}

function rowToWait(row: Row): Wait {
  return {
    waitId: String(row.wait_id),
    runId: String(row.run_id),
    status: String(row.status) as Wait['status'],
    resumeAt: toDate(row.resume_at),
    completedAt: toDate(row.completed_at),
    createdAt: toDate(row.created_at) ?? new Date(),
    updatedAt: toDate(row.updated_at) ?? new Date(),
    specVersion: toNumber(row.spec_version),
  };
}

function filterRun(run: WorkflowRun, resolveData: ResolveData = 'all'): WorkflowRun {
  if (resolveData === 'none') {
    return { ...run, input: undefined, output: undefined } as WorkflowRun;
  }
  return run;
}

function filterStep(step: Step, resolveData: ResolveData = 'all'): Step {
  if (resolveData === 'none') {
    return { ...step, input: undefined, output: undefined } as Step;
  }
  return step;
}

function filterHook(hook: Hook, resolveData: ResolveData = 'all'): Hook {
  if (resolveData === 'none') {
    const { metadata: _metadata, ...rest } = hook;
    return rest as Hook;
  }
  return hook;
}

function filterEvent(event: Event, resolveData: EventsResolveData = 'all'): Event {
  if (resolveData === 'none') {
    const { eventData: _eventData, ...rest } = event as Event & {
      eventData?: unknown;
    };
    return rest as Event;
  }
  return stripEventDataRefs(event, resolveData);
}

/**
 * The terminal sweep, for the batch that ends `runId`: deletes the run's hooks,
 * except a hook whose retention is still running, which keeps its token until
 * `release_at`. Each statement acts only once the run is terminal.
 */
function releaseRunHooks(runId: string, nowStr: string): InStatement[] {
  const ended = `(SELECT status FROM workflow_runs WHERE run_id = ?) IN ${TERMINAL_RUN_SQL}`;
  return [
    {
      sql: `DELETE FROM workflow_hooks WHERE run_id = ? AND ${ended}
              AND (token_retention_until IS NULL OR token_retention_until <= ?)`,
      args: [runId, runId, nowStr],
    },
    {
      sql: `UPDATE workflow_hooks SET release_at = token_retention_until
            WHERE run_id = ? AND ${ended} AND release_at IS NULL`,
      args: [runId, runId],
    },
  ];
}

/**
 * Inserts a pending run. `orIgnore` leaves an existing run as it is;
 * `changed` inserts only when the statement before it in the batch wrote.
 */
function insertRunStatement(
  runId: string,
  input: RunInput,
  specVersion: number,
  nowStr: string,
  opts: { orIgnore?: boolean; changed?: boolean; startHook?: StartHookEcho } = {}
): InStatement {
  return {
    sql: `INSERT ${opts.orIgnore ? 'OR IGNORE ' : ''}INTO workflow_runs (run_id, deployment_id, workflow_name, status, input, execution_context, attributes, start_hook, spec_version, created_at, updated_at)
          SELECT ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ? ${opts.changed ? 'WHERE changes() > 0' : ''}
          RETURNING *`,
    args: [
      runId,
      input.deploymentId,
      input.workflowName,
      encodeCbor(input.input),
      encodeCbor(input.executionContext),
      encodeCbor(input.attributes ?? {}),
      opts.startHook ? encodeCbor(opts.startHook) : null,
      specVersion,
      nowStr,
      nowStr,
    ],
  };
}

function isUniqueViolation(error: unknown): boolean {
  const message = String((error as { message?: unknown })?.message ?? '');
  const code = String((error as { code?: unknown })?.code ?? '');
  return (
    code.includes('CONSTRAINT') ||
    message.includes('UNIQUE constraint failed') ||
    message.includes('PRIMARY KEY')
  );
}

// =============================================================================
// Storage
// =============================================================================

export interface StorageConfig {
  client: Client;
}

export function createStorage(config: StorageConfig): Storage {
  const { client } = config;
  const retentionLimitMs = hookRetentionLimitMs(process.env.WORKFLOW_TURSO_HOOK_RETENTION_LIMIT_DAYS);

  async function getRunRow(runId: string): Promise<Row | undefined> {
    const result = await client.execute({
      sql: 'SELECT * FROM workflow_runs WHERE run_id = ?',
      args: [runId],
    });
    return result.rows[0];
  }

  async function getStepRow(runId: string, stepId: string): Promise<Row | undefined> {
    const result = await client.execute({
      sql: 'SELECT * FROM workflow_steps WHERE id = ?',
      args: [`${runId}-${stepId}`],
    });
    return result.rows[0];
  }

  async function getEventRow(runId: string, eventId: string): Promise<Row | undefined> {
    const result = await client.execute({
      sql: 'SELECT * FROM workflow_events WHERE run_id = ? AND event_id = ?',
      args: [runId, eventId],
    });
    return result.rows[0];
  }

  /** The hook holding `token` at `now`, read with its run in one statement. */
  async function readTokenHolder(token: string, now: Date): Promise<StoredTokenHolder | null> {
    const result = await client.execute({
      sql: `SELECT h.hook_id, h.run_id, h.release_at, r.status, r.spec_version, r.workflow_name, r.deployment_id
            FROM workflow_hooks h LEFT JOIN workflow_runs r ON r.run_id = h.run_id
            WHERE h.token = ? AND ${HOLDS_TOKEN_SQL}`,
      args: [token, now.toISOString()],
    });
    const row = result.rows[0];
    if (!row) return null;
    const status = (row.status as WorkflowRun['status'] | null) ?? undefined;
    return {
      runId: String(row.run_id),
      hookId: String(row.hook_id),
      releaseAt: (row.release_at as string | null) ?? null,
      run: {
        live: status !== undefined && !isTerminalWorkflowRunStatus(status),
        status,
        specVersion: toNumber(row.spec_version),
        workflowName: (row.workflow_name as string | null) ?? undefined,
        deploymentId: (row.deployment_id as string | null) ?? undefined,
      },
    };
  }

  /**
   * Why a delivery to `hookId` was refused. A takeover leaves the hook's own
   * `hook_disposed{forceClaimedBy}` row, and the delivery is redirected to the
   * token's current holder. Anything else (a disposed hook, a retained hook on
   * an ended run, a hook that never existed) is not found.
   */
  async function refuseReceive(runId: string, hookId: string, token: string | undefined): Promise<never> {
    const disposals = await client.execute({
      sql: `SELECT * FROM workflow_events WHERE run_id = ? AND correlation_id = ? AND type = 'hook_disposed'
            ORDER BY event_id ASC`,
      args: [runId, hookId],
    });
    const by = forceClaimedBy(disposals.rows.map(rowToEvent));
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
   * A statement that appends one event. `guarded` makes it insert only when
   * the statement before it in the same batch changed a row.
   *
   * `eventId` is a literal for the run's first event and for runs that
   * predate slot numbering, and the computed next position otherwise.
   */
  function appendEventStatement(opts: {
    runId: string;
    eventId?: string;
    eventType: string;
    correlationId?: string;
    payload: Record<string, unknown>;
    specVersion: number;
    createdAt: string;
    /** `hookReceivable`: the hook belongs to this run and the run is alive. */
    guard?: 'changed' | { hookReceivable: string };
  }): InStatement {
    const idSql = opts.eventId === undefined ? slotIdExpr() : '?';
    const idArgs: InValue[] = opts.eventId === undefined ? [opts.runId] : [opts.eventId];
    let where = '';
    const whereArgs: InValue[] = [];
    if (opts.guard === 'changed') {
      where = 'WHERE changes() > 0';
    } else if (opts.guard) {
      where = `WHERE EXISTS (SELECT 1 FROM workflow_hooks WHERE hook_id = ? AND run_id = ?) AND ${RUN_ALIVE_SQL}`;
      whereArgs.push(opts.guard.hookReceivable, opts.runId, opts.runId);
    }
    return {
      sql: `INSERT INTO workflow_events (run_id, event_id, type, correlation_id, payload, spec_version, created_at)
            SELECT ?, ${idSql}, ?, ?, ?, ?, ? ${where}
            RETURNING *`,
      args: [
        opts.runId,
        ...idArgs,
        opts.eventType,
        opts.correlationId ?? null,
        encodeCbor(opts.payload),
        opts.specVersion,
        opts.createdAt,
        ...whereArgs,
      ],
    };
  }

  async function writeBatch(statements: InStatement[]): Promise<ResultSet[]> {
    return client.batch(statements, 'write');
  }

  /**
   * Admits a `start({ experimental_hook })` candidate on either creating
   * write, and returns its run and `run_created`. Each attempt reads, decides,
   * then commits the verdict in one write batch whose first insert re-checks
   * every premise read; libSQL runs the batch as `BEGIN IMMEDIATE`, so no other
   * writer on the file can move a premise between that check and the commit.
   */
  async function admitStartHook(
    runId: string,
    path: 'run_created' | 'run_started',
    { startHook, ...runInput }: RunInput & { startHook: StartHook },
    specVersion: number,
    correlationId: string | undefined
  ): Promise<{ run: WorkflowRun; event: Event }> {
    const { token } = startHook;
    const expiresAt = startHookDecisionExpiresAt(runId);
    for (let attempt = 0; attempt < MAX_HOOK_CLAIM_ATTEMPTS; attempt++) {
      const at = new Date();
      const atStr = at.toISOString();
      const read = await client.execute({
        sql: `SELECT EXISTS (SELECT 1 FROM workflow_runs WHERE run_id = ?) AS run_exists,
                d.token, d.outcome, d.conflicting_run_id
              FROM (SELECT 1) LEFT JOIN workflow_start_hook_decisions d ON d.run_id = ?`,
        args: [runId, runId],
      });
      const row = read.rows[0];
      const recorded: StartHookDecision | null =
        row.outcome === 'accepted'
          ? { outcome: 'accepted', token: String(row.token) }
          : row.outcome === 'rejected'
            ? {
                outcome: 'rejected',
                token: String(row.token),
                conflictingRunId: String(row.conflicting_run_id),
              }
            : null;
      const verdict = decideStartHookAdmission({
        path,
        runId,
        startHook,
        now: at.getTime(),
        retentionLimitMs,
        state: {
          recorded,
          runExists: Boolean(Number(row.run_exists)),
          holder: await readTokenHolder(token, at),
        },
      });

      if (verdict.kind === 'existing') {
        const [runRow, eventRow] = await Promise.all([
          getRunRow(runId),
          getEventRow(runId, slotToEventId(FIRST_EVENT_SLOT)),
        ]);
        if (!runRow || !eventRow) throw new WorkflowRunNotFoundError(runId);
        return { run: rowToRun(runRow), event: rowToEvent(eventRow) };
      }

      const noDecisionNoRun = `NOT EXISTS (SELECT 1 FROM workflow_start_hook_decisions WHERE run_id = ?)
              AND NOT EXISTS (SELECT 1 FROM workflow_runs WHERE run_id = ?)`;
      const collectExpired: InStatement = {
        sql: `DELETE FROM workflow_start_hook_decisions WHERE run_id IN
                (SELECT run_id FROM workflow_start_hook_decisions WHERE expires_at < ? LIMIT ${DECISION_GC_BATCH})`,
        args: [at.getTime()],
      };

      try {
        if (verdict.kind === 'reject') {
          const { conflictingRunId } = verdict.decision;
          const [recordedRefusal] = await writeBatch([
            {
              sql: `INSERT INTO workflow_start_hook_decisions (run_id, token, outcome, conflicting_run_id, expires_at)
                    SELECT ?, ?, 'rejected', ?, ?
                    WHERE ${noDecisionNoRun}
                      AND EXISTS (SELECT 1 FROM workflow_hooks
                                  WHERE token = ? AND run_id = ? AND ${HOLDS_TOKEN_SQL})
                    RETURNING run_id`,
              args: [runId, token, conflictingRunId, expiresAt, runId, runId, token, conflictingRunId, atStr],
            },
            collectExpired,
          ]);
          if (recordedRefusal.rows.length > 0) throw verdict.error;
        } else {
          const results = await writeBatch([
            // A retained hook whose release time has passed still has its row.
            {
              sql: 'DELETE FROM workflow_hooks WHERE token = ? AND release_at <= ?',
              args: [token, atStr],
            },
            {
              sql: `INSERT INTO workflow_start_hook_decisions (run_id, token, outcome, expires_at)
                    SELECT ?, ?, 'accepted', ?
                    WHERE ${noDecisionNoRun}
                      AND NOT EXISTS (SELECT 1 FROM workflow_hooks WHERE token = ?)`,
              args: [runId, token, expiresAt, runId, runId, token],
            },
            insertRunStatement(runId, runInput, specVersion, atStr, {
              changed: true,
              startHook: verdict.echo,
            }),
            {
              sql: `INSERT INTO workflow_hooks (hook_id, run_id, token, metadata, owner_id, project_id, environment, spec_version, is_webhook, is_system, token_retention_until, created_at, updated_at)
                    SELECT ?, ?, ?, ?, 'turso-owner', 'turso-project', 'development', ?, 0, 0, ?, ?, ?
                    WHERE changes() > 0`,
              args: [
                verdict.hook.hookId,
                runId,
                token,
                encodeCbor(verdict.hook.metadata),
                specVersion,
                toIso(verdict.hook.tokenRetentionUntil),
                atStr,
                atStr,
              ],
            },
            appendEventStatement({
              runId,
              eventId: slotToEventId(FIRST_EVENT_SLOT),
              eventType: 'run_created',
              correlationId,
              payload: { eventData: { ...runInput, startHook: verdict.echo } },
              specVersion,
              createdAt: atStr,
              guard: 'changed',
            }),
            collectExpired,
          ]);
          const runRow = results[2].rows[0];
          const eventRow = results[4].rows[0];
          if (runRow && eventRow) return { run: rowToRun(runRow), event: rowToEvent(eventRow) };
        }
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
      debug('start Hook admission lost a race; deciding again', { runId, token, attempt });
    }
    throw new WorkflowWorldError(
      `Could not admit run "${runId}" with start Hook token "${token}" under contention`,
      { status: 503 }
    );
  }

  /**
   * The report half of bump-and-report: the events occupying the positions
   * between the one the writer expected (`eventCount + 1`) and the one its
   * write landed on. SQLite commits writers one at a time, so every position
   * below the committed one is already readable here.
   */
  async function reportSkipped(
    runId: string,
    committedEventId: string,
    eventCount: number | undefined,
    resolveData: EventsResolveData
  ): Promise<{ events: Event[]; cursor: null; hasMore: false } | undefined> {
    if (eventCount === undefined) return undefined;
    const committedSlot = eventIdToSlot(committedEventId);
    if (committedSlot === null || committedSlot <= eventCount + 1) {
      return undefined;
    }
    const lower = eventCount >= FIRST_EVENT_SLOT ? slotToEventId(eventCount) : '';
    const result = await client.execute({
      sql: `SELECT * FROM workflow_events
            WHERE run_id = ? AND event_id > ? AND event_id < ?
            ORDER BY event_id ASC`,
      args: [runId, lower, committedEventId],
    });
    return {
      events: result.rows.map((row) => filterEvent(rowToEvent(row), resolveData)),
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
    const nowStr = new Date().toISOString();
    const specVersion = data.specVersion ?? SPEC_VERSION_CURRENT;
    if (data.eventType === 'run_cancelled') {
      await writeBatch([
        {
          sql: `UPDATE workflow_runs SET status = 'cancelled', completed_at = COALESCE(completed_at, ?), updated_at = ? WHERE run_id = ?`,
          args: [nowStr, nowStr, runId],
        },
        ...releaseRunHooks(runId, nowStr),
      ]);
      const row = await getRunRow(runId);
      return { run: row ? filterRun(rowToRun(row), entityResolveData(resolveData)) : undefined };
    }
    if (data.eventType === 'wait_completed' || data.eventType === 'hook_received') {
      const [result] = await writeBatch([
        appendEventStatement({
          runId,
          eventId: `${EVENT_ID_PREFIX}${generateUlid()}`,
          eventType: data.eventType,
          correlationId: data.correlationId,
          payload: { eventData: 'eventData' in data ? data.eventData : undefined },
          specVersion,
          createdAt: nowStr,
        }),
      ]);
      return { event: filterEvent(rowToEvent(result.rows[0]), resolveData) };
    }
    throw new EntityConflictError(
      `Event '${data.eventType}' is not supported for legacy runs`
    );
  }

  async function createEvent(
    runId: string | null,
    data: AnyEventRequest,
    params?: CreateEventParams
  ): Promise<EventResult> {
    const resolveData: EventsResolveData = params?.resolveData ?? 'all';
    const entityRD = entityResolveData(resolveData);
    const specVersion = data.specVersion ?? SPEC_VERSION_CURRENT;
    const now = new Date();
    const nowStr = now.toISOString();

    // =========================================================================
    // run_created: the run row and the run's first event, together
    // =========================================================================
    if (data.eventType === 'run_created') {
      const effectiveRunId = runId || `wrun_${generateUlid()}`;
      // A start Hook candidate's age is judged by its admission, which
      // refuses it with a code that stops the queued copy retrying.
      if (runId && !data.eventData.startHook) {
        const validationError = validateUlidTimestamp(effectiveRunId, 'wrun_');
        if (validationError) {
          throw new WorkflowWorldError(validationError, { status: 400 });
        }
      }
      const eventData = data.eventData;
      validateAttributeChanges(
        Object.entries(eventData.attributes ?? {}).map(([key, value]) => ({ key, value })),
        { allowReservedAttributes: eventData.allowReservedAttributes === true }
      );
      const {
        dynamicWorkflowCode: _dynamicWorkflowCode,
        dynamicWorkflowCodeRef: _dynamicWorkflowCodeRef,
        ...storedEventData
      } = eventData;
      if (storedEventData.startHook) {
        const { run, event } = await admitStartHook(
          effectiveRunId,
          'run_created',
          { ...storedEventData, startHook: storedEventData.startHook },
          specVersion,
          data.correlationId
        );
        return { event: filterEvent(event, resolveData), run: filterRun(run, entityRD) };
      }
      let results: ResultSet[];
      try {
        results = await writeBatch([
          insertRunStatement(effectiveRunId, storedEventData, specVersion, nowStr),
          appendEventStatement({
            runId: effectiveRunId,
            eventId: slotToEventId(FIRST_EVENT_SLOT),
            eventType: 'run_created',
            correlationId: data.correlationId,
            payload: { eventData: storedEventData },
            specVersion,
            createdAt: nowStr,
          }),
        ]);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new EntityConflictError(`Workflow run "${effectiveRunId}" already exists`);
        }
        throw error;
      }
      return {
        event: filterEvent(rowToEvent(results[1].rows[0]), resolveData),
        run: filterRun(rowToRun(results[0].rows[0]), entityRD),
      };
    }

    if (!runId) {
      throw new WorkflowWorldError('runId is required for non-run_created events', {
        status: 400,
      });
    }

    if (
      (data.eventType.startsWith('step_') ||
        data.eventType.startsWith('hook_') ||
        data.eventType.startsWith('wait_')) &&
      !data.correlationId
    ) {
      throw new WorkflowWorldError(`${data.eventType} requires a correlationId`, {
        status: 400,
      });
    }

    let runRow = await getRunRow(runId);

    // Resilient start: a run_started for a run whose run_created never landed
    // carries what it takes to create the run here.
    if (data.eventType === 'run_started' && !runRow && data.eventData) {
      const startData = data.eventData;
      if (startData.deploymentId && startData.workflowName && startData.input !== undefined) {
        validateAttributeChanges(
          Object.entries(startData.attributes ?? {}).map(([key, value]) => ({ key, value })),
          { allowReservedAttributes: startData.allowReservedAttributes === true }
        );
        const runInput: RunInput = {
          deploymentId: startData.deploymentId,
          workflowName: startData.workflowName,
          input: startData.input,
          executionContext: startData.executionContext,
          attributes: startData.attributes,
          allowReservedAttributes: startData.allowReservedAttributes,
          encryptionPublicKey: startData.encryptionPublicKey,
        };
        if (startData.startHook) {
          await admitStartHook(
            runId,
            'run_started',
            { ...runInput, startHook: startData.startHook },
            specVersion,
            undefined
          );
        } else {
          await writeBatch([
            insertRunStatement(runId, runInput, specVersion, nowStr, { orIgnore: true }),
            appendEventStatement({
              runId,
              eventId: slotToEventId(FIRST_EVENT_SLOT),
              eventType: 'run_created',
              payload: { eventData: runInput },
              specVersion,
              createdAt: nowStr,
              guard: 'changed',
            }),
          ]);
        }
        runRow = await getRunRow(runId);
      }
    }

    if (!runRow) {
      throw new WorkflowRunNotFoundError(runId);
    }

    const currentRun = rowToRun(runRow);
    if (requiresNewerWorld(currentRun.specVersion)) {
      throw new RunNotSupportedError(currentRun.specVersion!, SPEC_VERSION_CURRENT);
    }
    if (isLegacySpecVersion(currentRun.specVersion)) {
      return handleLegacyEvent(runId, data, resolveData);
    }
    if ((currentRun.specVersion ?? 0) < SPEC_VERSION_SUPPORTS_SLOT_IDENTITY) {
      // Written before positional event IDs: its log cannot be extended.
      if (data.eventType === 'run_cancelled') {
        if (currentRun.status === 'cancelled') {
          return { run: filterRun(currentRun, entityResolveData(resolveData)) };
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

    const runIsTerminal = isTerminalWorkflowRunStatus(currentRun.status);
    const lazyStepStart =
      data.eventType === 'step_started' && isChildEntityCreationEvent(data);

    // =========================================================================
    // Terminal run guards
    // =========================================================================
    if (runIsTerminal) {
      if (data.eventType === 'run_cancelled' && currentRun.status === 'cancelled') {
        const [result] = await writeBatch([
          appendEventStatement({
            runId,
            eventType: 'run_cancelled',
            payload: { eventData: data.eventData },
            specVersion,
            createdAt: nowStr,
          }),
        ]);
        return {
          event: filterEvent(rowToEvent(result.rows[0]), resolveData),
          run: filterRun(currentRun, entityRD),
        };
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

    const append = (
      overrides: Partial<Parameters<typeof appendEventStatement>[0]> = {}
    ): InStatement =>
      appendEventStatement({
        runId,
        eventType: data.eventType,
        correlationId: data.correlationId,
        payload: { eventData: 'eventData' in data ? data.eventData : undefined },
        specVersion,
        createdAt: nowStr,
        ...overrides,
      });

    const finish = async (
      eventRow: Row,
      entities: Omit<EventResult, 'event'> = {}
    ): Promise<EventResult> => {
      const event = rowToEvent(eventRow);
      const skipped = await reportSkipped(runId, event.eventId, params?.eventCount, resolveData);
      return {
        ...entities,
        event: filterEvent(event, resolveData),
        ...(skipped ?? {}),
      } as EventResult;
    };

    const stepNotUpdated = async (stepId: string): Promise<never> => {
      const existing = await getStepRow(runId, stepId);
      if (!existing) {
        throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
      }
      const status = String(existing.status);
      if (isTerminalStepStatus(status)) {
        throw new EntityConflictError(`Cannot modify step in terminal state "${status}"`);
      }
      const run = await getRunRow(runId);
      if (run && isTerminalWorkflowRunStatus(String(run.status))) {
        throw new RunExpiredError(
          `Cannot modify step on run in terminal state "${String(run.status)}"`,
          runId,
          String(run.status) as 'completed' | 'failed' | 'cancelled'
        );
      }
      const retryAfter = toDate(existing.retry_after);
      if (retryAfter && retryAfter.getTime() > Date.now()) {
        throw new TooEarlyError(
          `Cannot start step "${stepId}": retryAfter timestamp has not been reached yet`,
          { retryAfter: Math.ceil((retryAfter.getTime() - Date.now()) / 1000) }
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
          return { run: filterRun(currentRun, entityRD) } as EventResult;
        }
        const results = await writeBatch([
          {
            sql: `UPDATE workflow_runs SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
                  WHERE run_id = ? AND status = 'pending'`,
            args: [nowStr, nowStr, runId],
          },
          append({ payload: {}, guard: 'changed' }),
        ]);
        const run = rowToRun((await getRunRow(runId))!);
        if (results[1].rows.length === 0) {
          if (isTerminalWorkflowRunStatus(run.status)) {
            throw new RunExpiredError(
              `Workflow run "${runId}" is already in terminal state "${run.status}"`,
              runId,
              run.status
            );
          }
          return { run: filterRun(run, entityRD) } as EventResult;
        }
        return finish(results[1].rows[0], { run: filterRun(run, entityRD) });
      }

      case 'run_completed':
      case 'run_failed':
      case 'run_cancelled': {
        let set: string;
        let setArgs: InValue[];
        if (data.eventType === 'run_completed') {
          set = `status = 'completed', output = ?`;
          setArgs = [encodeCbor(data.eventData.output)];
        } else if (data.eventType === 'run_failed') {
          set = `status = 'failed', error = ?, error_code = ?`;
          setArgs = [encodeCbor(data.eventData.error), data.eventData.errorCode ?? null];
        } else {
          set = `status = 'cancelled'`;
          setArgs = [];
        }
        const results = await writeBatch([
          {
            sql: `UPDATE workflow_runs SET ${set}, completed_at = ?, updated_at = ?
                  WHERE run_id = ? AND status NOT IN ${TERMINAL_RUN_SQL}`,
            args: [...setArgs, nowStr, nowStr, runId],
          },
          append({ guard: 'changed' }),
          ...releaseRunHooks(runId, nowStr),
          {
            sql: `DELETE FROM workflow_waits WHERE run_id = ? AND (SELECT status FROM workflow_runs WHERE run_id = ?) IN ${TERMINAL_RUN_SQL}`,
            args: [runId, runId],
          },
        ]);
        if (results[1].rows.length === 0) {
          const run = rowToRun((await getRunRow(runId))!);
          if (data.eventType === 'run_cancelled' && run.status === 'cancelled') {
            return createEvent(runId, data, params);
          }
          throw new EntityConflictError(
            `Cannot transition run from terminal state "${run.status}"`
          );
        }
        const run = rowToRun((await getRunRow(runId))!);
        return finish(results[1].rows[0], { run: filterRun(run, entityRD) });
      }

      case 'attr_set': {
        const { changes, allowReservedAttributes } = data.eventData;
        if (data.correlationId && data.eventData.writer.type === 'workflow') {
          const duplicate = await client.execute({
            sql: `SELECT 1 FROM workflow_events WHERE run_id = ? AND correlation_id = ? AND type = 'attr_set' LIMIT 1`,
            args: [runId, data.correlationId],
          });
          if (duplicate.rows.length > 0) {
            throw new EntityConflictError(
              `attr_set for correlationId "${data.correlationId}" already exists in run "${runId}"`
            );
          }
        }
        // Compare-and-set on the attribute blob, so two concurrent writers
        // cannot both apply their changes to the same starting set.
        for (let attempt = 0; attempt < ATTR_SET_MAX_ATTEMPTS; attempt++) {
          const row = attempt === 0 ? runRow : await getRunRow(runId);
          if (!row) throw new WorkflowRunNotFoundError(runId);
          if (isTerminalWorkflowRunStatus(String(row.status))) {
            throw new EntityConflictError(
              `Cannot set attributes on run in terminal state "${String(row.status)}"`
            );
          }
          const existing = decodeCbor<Record<string, string>>(row.attributes) ?? {};
          validateAttributeChanges(changes, {
            existingKeys: Object.keys(existing),
            allowReservedAttributes: allowReservedAttributes === true,
          });
          const next = applyAttributeChanges(existing, changes);
          if (Object.keys(next).length > ATTRIBUTE_MAX_PER_RUN) {
            throw new AttributeValidationError(
              `Run attribute count would exceed limit ${ATTRIBUTE_MAX_PER_RUN}`
            );
          }
          const previousBlob = (row.attributes ?? null) as InValue;
          const results = await writeBatch([
            {
              sql: `UPDATE workflow_runs SET attributes = ?, updated_at = ?
                    WHERE run_id = ? AND attributes IS ? AND status NOT IN ${TERMINAL_RUN_SQL}`,
              args: [encodeCbor(next), nowStr, runId, previousBlob],
            },
            append({ guard: 'changed' }),
          ]);
          if (results[1].rows.length > 0) {
            const run = rowToRun((await getRunRow(runId))!);
            return finish(results[1].rows[0], { run: filterRun(run, entityRD) });
          }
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
        let results: ResultSet[];
        try {
          results = await writeBatch([
            {
              sql: `INSERT INTO workflow_steps (id, run_id, step_id, step_name, status, input, attempt, spec_version, created_at, updated_at)
                    SELECT ?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?
                    WHERE (SELECT status FROM workflow_runs WHERE run_id = ?) NOT IN ${TERMINAL_RUN_SQL}`,
              args: [
                `${runId}-${stepId}`,
                runId,
                stepId,
                data.eventData.stepName,
                encodeCbor(data.eventData.input),
                specVersion,
                nowStr,
                nowStr,
                runId,
              ],
            },
            append({ guard: 'changed' }),
          ]);
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new EntityConflictError(`Step "${stepId}" already exists`);
          }
          throw error;
        }
        if (results[1].rows.length === 0) {
          throw new EntityConflictError(
            'Cannot create new entities on terminal run'
          );
        }
        const step = rowToStep((await getStepRow(runId, stepId))!);
        return finish(results[1].rows[0], { step: filterStep(step, entityRD) });
      }

      case 'step_started': {
        const stepId = data.correlationId;
        const existing = await getStepRow(runId, stepId);
        if (lazyStepStart && existing) {
          throw new EntityConflictError(`Step "${stepId}" already created`);
        }
        if (!lazyStepStart && !existing) {
          throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
        }
        if (existing) {
          const status = String(existing.status);
          if (isTerminalStepStatus(status)) {
            throw new EntityConflictError(`Cannot modify step in terminal state "${status}"`);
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
          const retryAfter = toDate(existing.retry_after);
          if (retryAfter && retryAfter.getTime() > Date.now()) {
            throw new TooEarlyError(
              `Cannot start step "${stepId}": retryAfter timestamp has not been reached yet`,
              { retryAfter: Math.ceil((retryAfter.getTime() - Date.now()) / 1000) }
            );
          }
        }

        // The step's input belongs on step_created, not on step_started.
        const { input: lazyInput, ...startEventData } = (data.eventData ?? {}) as {
          input?: unknown;
        } & Record<string, unknown>;

        const statements: InStatement[] = [];
        if (lazyStepStart) {
          // Lazy start: the step row INSERT is the ownership claim. Only the
          // caller that inserts it runs the step body.
          statements.push(
            {
              sql: `INSERT INTO workflow_steps (id, run_id, step_id, step_name, status, input, attempt, spec_version, created_at, updated_at)
                    SELECT ?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?
                    WHERE (SELECT status FROM workflow_runs WHERE run_id = ?) NOT IN ${TERMINAL_RUN_SQL}`,
              args: [
                `${runId}-${stepId}`,
                runId,
                stepId,
                String(startEventData.stepName),
                encodeCbor(lazyInput),
                specVersion,
                nowStr,
                nowStr,
                runId,
              ],
            },
            append({
              eventType: 'step_created',
              payload: {
                eventData: { stepName: startEventData.stepName, input: lazyInput },
              },
              guard: 'changed',
            })
          );
        }
        statements.push(
          {
            sql: `UPDATE workflow_steps
                  SET status = 'running', attempt = attempt + 1, started_at = COALESCE(started_at, ?), retry_after = NULL, updated_at = ?
                  WHERE id = ? AND status NOT IN ${TERMINAL_STEP_SQL}
                    AND (retry_after IS NULL OR retry_after <= ?)
                    AND (SELECT status FROM workflow_runs WHERE run_id = ?) NOT IN ${TERMINAL_RUN_SQL}`,
            args: [nowStr, nowStr, `${runId}-${stepId}`, nowStr, runId],
          },
          append({ payload: { eventData: data.eventData ? startEventData : undefined }, guard: 'changed' })
        );

        let results: ResultSet[];
        try {
          results = await writeBatch(statements);
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new EntityConflictError(`Step "${stepId}" already created`);
          }
          throw error;
        }
        const eventRows = results[results.length - 1].rows;
        if (eventRows.length === 0) {
          if (lazyStepStart && results[0].rowsAffected === 0) {
            throw new EntityConflictError(
              'Cannot create new entities on terminal run'
            );
          }
          return stepNotUpdated(stepId);
        }
        const step = rowToStep((await getStepRow(runId, stepId))!);
        return finish(eventRows[0], {
          step: filterStep(step, entityRD),
          ...(lazyStepStart ? { stepCreated: true as const } : {}),
        });
      }

      case 'step_completed':
      case 'step_failed':
      case 'step_retrying': {
        const stepId = data.correlationId;
        let set: string;
        let setArgs: InValue[];
        let runGuard = '';
        if (data.eventType === 'step_completed') {
          set = `status = 'completed', output = ?, completed_at = ?`;
          setArgs = [encodeCbor(data.eventData.result), nowStr];
        } else if (data.eventType === 'step_failed') {
          set = `status = 'failed', error = ?, completed_at = ?`;
          setArgs = [encodeCbor(data.eventData.error), nowStr];
        } else {
          set = `status = 'pending', error = ?, retry_after = ?`;
          setArgs = [encodeCbor(data.eventData.error), toIso(data.eventData.retryAfter)];
          // A step in flight may still record its outcome on an ended run,
          // but a retry schedules more work, which an ended run never runs.
          runGuard = `AND (status = 'running' OR (SELECT status FROM workflow_runs WHERE run_id = ?) NOT IN ${TERMINAL_RUN_SQL})`;
        }
        const results = await writeBatch([
          {
            sql: `UPDATE workflow_steps SET ${set}, updated_at = ?
                  WHERE id = ? AND status NOT IN ${TERMINAL_STEP_SQL} ${runGuard}`,
            args: [...setArgs, nowStr, `${runId}-${stepId}`, ...(runGuard ? [runId] : [])],
          },
          append({ guard: 'changed' }),
        ]);
        if (results[1].rows.length === 0) {
          return stepNotUpdated(stepId);
        }
        const step = rowToStep((await getStepRow(runId, stepId))!);
        return finish(results[1].rows[0], { step: filterStep(step, entityRD) });
      }

      // =======================================================================
      // Hooks
      // =======================================================================
      case 'hook_created': {
        const hookId = data.correlationId;
        refuseStartHookCreate(runId, hookId);
        const { token } = data.eventData;
        const force = data.eventData.force === true;
        for (let attempt = 0; attempt < MAX_HOOK_CLAIM_ATTEMPTS; attempt++) {
          const at = new Date();
          const atStr = at.toISOString();
          const holder = await readTokenHolder(token, at);
          const decision = decideHookCreate({ runId, hookId, force }, holder);
          if (decision.kind === 'duplicate') {
            throw new EntityConflictError(`Hook "${hookId}" already created`);
          }
          if (decision.kind === 'conflict') {
            const [result] = await writeBatch([
              append({
                eventType: 'hook_conflict',
                payload: {
                  eventData: {
                    token,
                    conflictingRunId: decision.conflictingRunId,
                    ...(decision.forceRefusedReason && {
                      forceRefusedReason: decision.forceRefusedReason,
                    }),
                  },
                },
              }),
            ]);
            return finish(result.rows[0]);
          }

          // The first statement checks every premise the decision read; each
          // later one runs only if the one before it wrote, so a stale read
          // writes nothing and the loop decides again.
          const statements: InStatement[] = [];
          let claimedFrom: HookClaimedFrom | undefined;
          if (decision.kind === 'takeover') {
            const { victim } = decision;
            claimedFrom = decision.claimedFrom;
            statements.push({
              // `release_at` is written once, when the victim's run ends, so
              // an unchanged value means an unchanged lifecycle.
              sql: `DELETE FROM workflow_hooks
                    WHERE hook_id = ? AND run_id = ? AND token = ? AND release_at IS ?
                      AND ${RUN_ALIVE_SQL}
                      AND NOT EXISTS (SELECT 1 FROM workflow_hooks WHERE hook_id = ?)`,
              args: [victim.hookId, victim.runId, token, holder!.releaseAt, runId, hookId],
            });
            if (victim.live) {
              statements.push(
                appendEventStatement({
                  runId: victim.runId,
                  eventType: 'hook_disposed',
                  correlationId: victim.hookId,
                  payload: { eventData: { token, forceClaimedBy: { runId, hookId } } },
                  specVersion: holder!.run.specVersion ?? specVersion,
                  createdAt: nowStr,
                  guard: 'changed',
                })
              );
            }
          } else {
            // A retained hook whose release time has passed still has its row.
            statements.push({
              sql: 'DELETE FROM workflow_hooks WHERE token = ? AND release_at <= ?',
              args: [token, atStr],
            });
          }
          statements.push(
            {
              sql: `INSERT INTO workflow_hooks (hook_id, run_id, token, metadata, owner_id, project_id, environment, spec_version, is_webhook, is_system, token_retention_until, claimed_from, created_at, updated_at)
                    SELECT ?, ?, ?, ?, 'turso-owner', 'turso-project', 'development', ?, ?, ?, ?, ?, ?, ?
                    WHERE ${claimedFrom ? 'changes() > 0' : RUN_ALIVE_SQL}`,
              args: [
                hookId,
                runId,
                token,
                encodeCbor(data.eventData.metadata),
                specVersion,
                data.eventData.isWebhook === undefined ? null : data.eventData.isWebhook ? 1 : 0,
                data.eventData.isSystem ? 1 : 0,
                toIso(data.eventData.tokenRetentionUntil),
                claimedFrom ? encodeCbor(claimedFrom) : null,
                nowStr,
                nowStr,
                ...(claimedFrom ? [] : [runId]),
              ],
            },
            append({
              payload: {
                eventData: claimedFrom
                  ? { ...data.eventData, forceClaimedFrom: claimedFrom }
                  : data.eventData,
              },
              guard: 'changed',
            })
          );

          let eventRows: Row[] = [];
          try {
            const results = await writeBatch(statements);
            eventRows = results[results.length - 1].rows;
          } catch (error) {
            // The token or the hook ID was taken after the read.
            if (!isUniqueViolation(error)) throw error;
          }
          if (eventRows.length > 0) {
            const hookRow = await client.execute({
              sql: 'SELECT * FROM workflow_hooks WHERE hook_id = ?',
              args: [hookId],
            });
            return finish(eventRows[0], {
              hook: filterHook(rowToHook(hookRow.rows[0]), entityRD),
            });
          }

          const missed = await client.execute({
            sql: `SELECT ${RUN_ALIVE_SQL} AS alive,
                    EXISTS (SELECT 1 FROM workflow_hooks WHERE hook_id = ?)
                      OR EXISTS (SELECT 1 FROM workflow_events WHERE run_id = ? AND correlation_id = ? AND type = 'hook_created') AS created`,
            args: [runId, hookId, runId, hookId],
          });
          if (!Number(missed.rows[0].alive)) {
            throw new EntityConflictError('Cannot create new entities on terminal run');
          }
          if (Number(missed.rows[0].created)) {
            throw new EntityConflictError(`Hook "${hookId}" already created`);
          }
          debug('hook_created lost a race for its token; deciding again', {
            runId,
            hookId,
            attempt,
          });
        }
        throw new WorkflowWorldError(
          `Could not create hook "${hookId}" for token "${token}" under contention`,
          { status: 503 }
        );
      }

      case 'hook_received': {
        // The checks are in the INSERT itself, so a delivery cannot commit
        // after the takeover, disposal or terminal transition it races.
        const [result] = await writeBatch([
          append({ guard: { hookReceivable: data.correlationId } }),
        ]);
        if (result.rows.length === 0) {
          return refuseReceive(runId, data.correlationId, data.eventData.token);
        }
        return finish(result.rows[0]);
      }

      case 'hook_disposed': {
        // An ended run's retained hook stays until its release time.
        const results = await writeBatch([
          {
            sql: `DELETE FROM workflow_hooks WHERE hook_id = ? AND run_id = ? AND ${RUN_ALIVE_SQL}`,
            args: [data.correlationId, runId, runId],
          },
          append({ guard: 'changed' }),
        ]);
        if (results[1].rows.length === 0) {
          throw new HookNotFoundError(data.correlationId);
        }
        return finish(results[1].rows[0]);
      }

      // =======================================================================
      // Waits
      // =======================================================================
      case 'wait_created': {
        let results: ResultSet[];
        try {
          results = await writeBatch([
            {
              sql: `INSERT INTO workflow_waits (run_id, wait_id, status, resume_at, spec_version, created_at, updated_at)
                    SELECT ?, ?, 'waiting', ?, ?, ?, ?
                    WHERE (SELECT status FROM workflow_runs WHERE run_id = ?) NOT IN ${TERMINAL_RUN_SQL}`,
              args: [
                runId,
                data.correlationId,
                toIso(data.eventData.resumeAt),
                specVersion,
                nowStr,
                nowStr,
                runId,
              ],
            },
            append({ guard: 'changed' }),
          ]);
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new EntityConflictError(`Wait "${data.correlationId}" already exists`);
          }
          throw error;
        }
        if (results[1].rows.length === 0) {
          throw new EntityConflictError('Cannot create new entities on terminal run');
        }
        const waitRow = await client.execute({
          sql: 'SELECT * FROM workflow_waits WHERE run_id = ? AND wait_id = ?',
          args: [runId, data.correlationId],
        });
        return finish(results[1].rows[0], { wait: rowToWait(waitRow.rows[0]) });
      }

      case 'wait_completed': {
        let results: ResultSet[];
        try {
          results = await writeBatch([
            {
              sql: `UPDATE workflow_waits SET status = 'completed', completed_at = ?, updated_at = ?
                    WHERE run_id = ? AND wait_id = ? AND status = 'waiting'`,
              args: [nowStr, nowStr, runId, data.correlationId],
            },
            append({ guard: 'changed' }),
          ]);
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new EntityConflictError(`Wait "${data.correlationId}" already completed`);
          }
          throw error;
        }
        const waitRow = await client.execute({
          sql: 'SELECT * FROM workflow_waits WHERE run_id = ? AND wait_id = ?',
          args: [runId, data.correlationId],
        });
        if (results[1].rows.length === 0) {
          if (waitRow.rows.length === 0) {
            throw new WorkflowWorldError(`Wait "${data.correlationId}" not found`, {
              status: 404,
            });
          }
          throw new EntityConflictError(`Wait "${data.correlationId}" already completed`);
        }
        return finish(results[1].rows[0], { wait: rowToWait(waitRow.rows[0]) });
      }

      default:
        throw new WorkflowWorldError(
          `Unsupported event type: ${(data as { eventType: string }).eventType}`,
          { status: 400 }
        );
    }
  }

  // ===========================================================================
  // Public surface
  // ===========================================================================

  const storage: Storage = {
    runs: {
      async get(id: string, params?: { resolveData?: ResolveData }) {
        const row = await getRunRow(id);
        if (!row) throw new WorkflowRunNotFoundError(id);
        return filterRun(rowToRun(row), params?.resolveData) as any;
      },

      async list(params?: ListWorkflowRunsParams) {
        const sortOrder = params?.pagination?.sortOrder ?? 'desc';
        const limit = params?.pagination?.limit ?? 100;
        const cursor = params?.pagination?.cursor;
        const conditions: string[] = [];
        const args: InValue[] = [];
        if (params?.workflowName) {
          conditions.push('workflow_name = ?');
          args.push(params.workflowName);
        }
        if (params?.status !== undefined) {
          const statuses = Array.isArray(params.status) ? params.status : [params.status];
          if (statuses.length === 0) {
            return { data: [], cursor: null, hasMore: false };
          }
          conditions.push(`status IN (${statuses.map(() => '?').join(', ')})`);
          args.push(...statuses);
        }
        if (cursor) {
          conditions.push(sortOrder === 'desc' ? 'run_id < ?' : 'run_id > ?');
          args.push(cursor);
        }
        const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const result = await client.execute({
          sql: `SELECT * FROM workflow_runs ${where} ORDER BY run_id ${sortOrder === 'desc' ? 'DESC' : 'ASC'} LIMIT ?`,
          args: [...args, limit + 1],
        });
        const hasMore = result.rows.length > limit;
        const data = result.rows
          .slice(0, limit)
          .map((row) => filterRun(rowToRun(row), params?.resolveData));
        return {
          data,
          cursor: hasMore ? (data[data.length - 1]?.runId ?? null) : null,
          hasMore,
        } as any;
      },
    } as Storage['runs'],

    steps: {
      async get(runId: string, stepId: string, params?: { resolveData?: ResolveData }) {
        const row = await getStepRow(runId, stepId);
        if (!row) {
          throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
        }
        return filterStep(rowToStep(row), params?.resolveData) as any;
      },

      async list(params) {
        const sortOrder = params.pagination?.sortOrder ?? 'desc';
        const limit = params.pagination?.limit ?? 100;
        const cursor = params.pagination?.cursor;
        const args: InValue[] = [params.runId];
        let cursorSql = '';
        if (cursor) {
          cursorSql = sortOrder === 'desc' ? 'AND id < ?' : 'AND id > ?';
          args.push(`${params.runId}-${cursor}`);
        }
        const result = await client.execute({
          sql: `SELECT * FROM workflow_steps WHERE run_id = ? ${cursorSql}
                ORDER BY id ${sortOrder === 'desc' ? 'DESC' : 'ASC'} LIMIT ?`,
          args: [...args, limit + 1],
        });
        const hasMore = result.rows.length > limit;
        const data = result.rows
          .slice(0, limit)
          .map((row) => filterStep(rowToStep(row), params.resolveData));
        return {
          data,
          cursor: hasMore ? (data[data.length - 1]?.stepId ?? null) : null,
          hasMore,
        } as any;
      },
    } as Storage['steps'],

    events: {
      create: createEvent as Storage['events']['create'],

      async get(runId, eventId, params) {
        const row = await getEventRow(runId, eventId);
        if (!row) {
          throw new WorkflowWorldError(`Event "${eventId}" not found in run "${runId}"`, {
            status: 404,
          });
        }
        return filterEvent(rowToEvent(row), params?.resolveData);
      },

      async list(params) {
        const sortOrder = params.pagination?.sortOrder ?? 'asc';
        const limit = params.pagination?.limit ?? 10000;
        const cursor = params.pagination?.cursor;
        const args: InValue[] = [params.runId];
        let cursorSql = '';
        if (cursor) {
          cursorSql = sortOrder === 'asc' ? 'AND event_id > ?' : 'AND event_id < ?';
          args.push(cursor);
        }
        const result = await client.execute({
          sql: `SELECT * FROM workflow_events WHERE run_id = ? ${cursorSql}
                ORDER BY event_id ${sortOrder === 'asc' ? 'ASC' : 'DESC'} LIMIT ?`,
          args: [...args, limit + 1],
        });
        const hasMore = result.rows.length > limit;
        const data = result.rows
          .slice(0, limit)
          .map((row) => filterEvent(rowToEvent(row), params.resolveData));
        return {
          data,
          cursor: hasMore ? (data[data.length - 1]?.eventId ?? null) : null,
          hasMore,
        };
      },

      async listByCorrelationId(params) {
        const sortOrder = params.pagination?.sortOrder ?? 'asc';
        const limit = params.pagination?.limit ?? 100;
        const cursor = params.pagination?.cursor;
        const args: InValue[] = [params.runId, params.correlationId];
        let cursorSql = '';
        if (cursor) {
          cursorSql = sortOrder === 'asc' ? 'AND event_id > ?' : 'AND event_id < ?';
          args.push(cursor);
        }
        const result = await client.execute({
          sql: `SELECT * FROM workflow_events WHERE run_id = ? AND correlation_id = ? ${cursorSql}
                ORDER BY event_id ${sortOrder === 'asc' ? 'ASC' : 'DESC'} LIMIT ?`,
          args: [...args, limit + 1],
        });
        const hasMore = result.rows.length > limit;
        const data = result.rows
          .slice(0, limit)
          .map((row) => filterEvent(rowToEvent(row), params.resolveData));
        return {
          data,
          cursor: hasMore ? (data[data.length - 1]?.eventId ?? null) : null,
          hasMore,
        };
      },
    },

    hooks: {
      async get(hookId, params) {
        const result = await client.execute({
          sql: `SELECT * FROM workflow_hooks WHERE hook_id = ? AND ${HOLDS_TOKEN_SQL}`,
          args: [hookId, new Date().toISOString()],
        });
        if (result.rows.length === 0) throw new HookNotFoundError(hookId);
        return filterHook(rowToHook(result.rows[0]), params?.resolveData);
      },

      async getByToken(token, params) {
        const result = await client.execute({
          sql: `SELECT * FROM workflow_hooks WHERE token = ? AND ${HOLDS_TOKEN_SQL}`,
          args: [token, new Date().toISOString()],
        });
        if (result.rows.length === 0) throw new HookNotFoundError(token);
        return filterHook(rowToHook(result.rows[0]), params?.resolveData);
      },

      async list(params) {
        const sortOrder = params.pagination?.sortOrder ?? 'asc';
        const limit = params.pagination?.limit ?? 100;
        const cursor = params.pagination?.cursor;
        const conditions: string[] = [HOLDS_TOKEN_SQL];
        const args: InValue[] = [new Date().toISOString()];
        if (params.runId) {
          conditions.push('run_id = ?');
          args.push(params.runId);
        }
        if (cursor) {
          conditions.push(sortOrder === 'asc' ? 'hook_id > ?' : 'hook_id < ?');
          args.push(cursor);
        }
        const result = await client.execute({
          sql: `SELECT * FROM workflow_hooks WHERE ${conditions.join(' AND ')}
                ORDER BY hook_id ${sortOrder === 'asc' ? 'ASC' : 'DESC'} LIMIT ?`,
          args: [...args, limit + 1],
        });
        const hasMore = result.rows.length > limit;
        const data = result.rows
          .slice(0, limit)
          .map((row) => filterHook(rowToHook(row), params.resolveData));
        return {
          data,
          cursor: hasMore ? (data[data.length - 1]?.hookId ?? null) : null,
          hasMore,
        };
      },
    },
  };

  return storage;
}

export type TursoStorage = ReturnType<typeof createStorage>;
export type { PaginatedResponse };
