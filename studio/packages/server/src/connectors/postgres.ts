import pg from 'pg';
import {
  COPY_ACTIVITY_TYPE,
  GET_METADATA_ACTIVITY_TYPE,
  SCRIPT_ACTIVITY_TYPE,
  LOOKUP_ACTIVITY_TYPE,
  datasetConfigSchema,
  formatZodIssues,
  postgresConnectionConfigSchema,
  queryDatasetConfigSchema,
  tableDatasetConfigSchema,
  type DatasetAddress,
  type DatasetKind,
  type SqlParameterValue,
} from '@autonomy-studio/shared';
import type { ActivityContext, ActivityEvent, ConnectorAdapter, ResolvedDataset } from './types.js';
import { failed } from './activity-events.js';
import { rawCellBytes } from './lookup-bounds.js';
import { COPY_BATCH_ROWS, SQLITE_BATCH_BYTES } from '../limits.js';
import { DatasetIoError } from './dataset-io-error.js';
import { runCopyActivity } from './copy.js';
import { runLookupActivity } from './lookup.js';
import { runPostgresScript } from './postgres-script.js';
import { postgresTableMetadata } from './postgres-table-metadata.js';
import { runTableMetadata } from './table-metadata.js';
import {
  emptyIncrementalPlan,
  type IncrementalPlan,
  type IncrementalRead,
  type PartitionPlan,
  type PartitionedRead,
  type SourceIo,
} from './source-io.js';
import { dynamicRanges, rangePredicate, type PartitionRange } from './partition-ranges.js';
import { mergeBatches } from './merge-batches.js';
import { quoteIdentifier } from './sql-identifier.js';
import {
  rewriteNamedParametersToPositional,
  type PostgresStatement,
} from './postgres-named-parameters.js';
import { refuseForeignSink, writeRowsToSink } from './copy-sink.js';
import { yieldToEventLoop } from './scheduling.js';
import { queryTimeoutSecondsOf, startQueryClock } from './query-timeout.js';
// #1196 — the session leaf. `postgres.ts` is the READER + adapter; everything
// about reaching a server lives one module down, where the sink writer can also
// reach it without importing this file back (see `postgres-session.ts`).
import {
  armPostgresCancel,
  clientOptionsFor,
  defaultClientFactory,
  DEFAULT_POSTGRES_PORT,
  notAPostgresKind,
  openSession,
  postgresCancelTargetOf,
  resolveRelationName,
  resolveStoreIdentity,
  POSTGRES_DATASET_KINDS,
  qualifiedTable,
  QUERY_CANCELED,
  readFailure,
  statementTimeoutMsOf,
  type PostgresCancelSender,
  type PostgresClient,
  type PostgresClientFactory,
  type PostgresQueryResult,
} from './postgres-session.js';
export {
  clientOptionsFor,
  DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS,
  DEFAULT_POSTGRES_PORT,
  DEFAULT_POSTGRES_STATEMENT_TIMEOUT_MS,
  isTransientPostgresCode,
  sslOptionFor,
  type PostgresClient,
  type PostgresClientFactory,
  type PostgresClientOptions,
  type PostgresQueryResult,
} from './postgres-session.js';

/**
 * #1189 M10 slice 1 (data-movement spec §2.6/§12) — the `postgres` STORE
 * connector: the first NETWORKED store, and the first store that holds a
 * credential.
 *
 * SLICE 1 IS THE CONNECTION HALF AND MOVES NO DATA. `DATASET_CONNECTION_KINDS`
 * still binds `table`/`query` to `sqlite` alone, so no dataset can name a
 * postgres connection yet; slice 2 adds the `CopyIo` reader in the same commit
 * that opens that binding. What lands here is the kind itself, its config, its
 * credential requirement, and a probe that tells the truth about all three.
 */
/**
 * SQLSTATEs and socket-level codes worth naming in the operator's own terms.
 * Every one was MEASURED against `postgres:17` rather than read from a table —
 * see the ticket for the probe. Anything not listed falls back to the driver's
 * own message, which for postgres is generally a sentence already.
 *
 * THE FALLBACK IS SCRUBBED, and that is the whole reason `secret` is a parameter
 * here. The named codes return fixed sentences that never touch `err.message`,
 * so they cannot leak anything; the default branch hands an UPSTREAM string
 * straight to a caller. `pg@8.23.0` and `pg-protocol@1.16.0` have no error
 * template that embeds the password today — we pass discrete options and never a
 * connection string, so `pg-connection-string` never sees the config either —
 * but that is a property of a dependency we do not control, on a path that is
 * the FIRST line rather than the executor's redaction backstop. A driver that
 * started quoting its options into an error would otherwise put the credential
 * in a UI string, and nothing here would have noticed.
 */
function probeFailureSentence(err: unknown, secret: string): string {
  const code = (err as { code?: unknown } | null)?.code;
  const raw = err instanceof Error ? err.message : String(err);
  const message = secret === '' ? raw : raw.split(secret).join('[redacted]');
  switch (code) {
    case '28P01':
      return 'the server refused the password for that user';
    case '28000':
      return 'the server refused that user';
    case '3D000':
      return 'the server has no database of that name';
    case 'ECONNREFUSED':
      return 'nothing is listening at that host and port';
    case 'ENOTFOUND':
      return 'that host name does not resolve';
    case 'ETIMEDOUT':
      return 'the host did not answer before the connect timeout';
    default:
      return message;
  }
}

/** Build the adapter over an injectable client factory. The default is a real
 * `pg.Client`; tests substitute a recorder so the option mapping, the ambient-env
 * guard and the refusal sentences are assertable WITHOUT a live server, and the
 * live smoke test passes the real factory through the same seam. */
export function createPostgresAdapter(
  createClient: PostgresClientFactory = defaultClientFactory,
): ConnectorAdapter {
  return {
    kind: 'postgres',
    configSchema: postgresConnectionConfigSchema,

    async testConnection(config, secret) {
      const cfg = postgresConnectionConfigSchema.safeParse(config);
      if (!cfg.success) {
        return {
          ok: false,
          error: `invalid postgres connection config: ${formatZodIssues(cfg.error.issues)}`,
        };
      }
      // Refused HERE rather than passed on, because `pg` would read `PGPASSWORD`
      // for an absent or empty password and connect with a credential this
      // connection never bound (see `clientOptionsFor`). An empty string is as
      // much a miss as a null: both are "the operator has not supplied one".
      if (secret === null || secret === '') {
        return {
          ok: false,
          error:
            'this postgres connection has no secret — postgres needs a password, bound as the connection secret',
        };
      }

      // Typed to RESOLVE, never reject: a caller gets a sentence, not an
      // unhandled rejection. The sqlite adapter's probe makes the same promise.
      let client: PostgresClient | undefined;
      try {
        client = createClient(clientOptionsFor(cfg.data, secret));
        await client.connect();
        // The query is what actually tests it, on the sqlite probe's measured
        // precedent that an open alone can succeed against something that is not
        // a usable store. It also proves the credential reached a real session
        // rather than only a completed TCP handshake.
        await client.query('select 1');
        // A session opened and `select 1` came back: liveness, not just parse.
        return { ok: true, probed: 'liveness' };
      } catch (err) {
        return { ok: false, error: probeFailureSentence(err, secret) };
      } finally {
        try {
          await client?.end();
        } catch {
          // Nothing to report — the probe already produced its answer.
        }
      }
    },

    // Closed over the adapter's factory, not a bare reference: #1193 gave this
    // seam a session, and the session must come from the SAME factory the
    // recording tests hand `createPostgresAdapter`. `secret` arrives from
    // `executor.ts` — the SOURCE's for a source end, the SINK's for a sink end.
    resolveDatasetAddress: (a) => resolvePostgresDatasetAddress({ ...a, createClient }),

    async *runActivity(
      ctx: ActivityContext,
      secret: string | null,
      _secretFields?: Readonly<Record<string, string>>,
      // #1196 — the SINK's plaintext credential (M1 #1104's fourth argument),
      // distinct from `secret` above, which is the SOURCE's. A postgres-to-
      // postgres copy resolves TWO credentials, and conflating them would send
      // one server's password to another. Never placed in `ctx` or an event.
      sinkSecret?: string | null,
    ): AsyncIterable<ActivityEvent> {
      const read = (
        dataset: ResolvedDataset,
        signal: AbortSignal | undefined,
        batchRows?: number,
      ) => ({
        connectionConfig: ctx.connectionConfig,
        secret,
        datasetKind: dataset.kind,
        datasetConfig: dataset.config,
        createClient,
        ...(signal === undefined ? {} : { signal }),
        ...(batchRows === undefined ? {} : { batchRows }),
      });
      // #1221 M12 slice 2 — the READ half, built ONCE and shared by the two
      // activities that read a dataset. `copy` spreads it and adds its sink-only
      // members; `lookup` takes it whole, so a reader change cannot reach one
      // and miss the other.
      //
      // §2.6 gives `table`/`query` no `nullValue`/`dateFormat` to declare, so the
      // `{}` is a TRUE statement about the SQL kinds rather than a stub — the
      // polarity `SourceIo.sourceCoercion` requires of every store.
      const source: SourceIo = {
        sourceCoercion: () => ({}),
        readBatches: ({ dataset, signal, batchRows }) =>
          readPostgresDatasetBatches(read(dataset, signal, batchRows)),
        planPartitions: ({ dataset, signal, batchRows, partition }) =>
          planPostgresPartitions(read(dataset, signal, batchRows), partition),
        planIncremental: ({ dataset, signal, batchRows, watermark }) =>
          planPostgresIncremental(read(dataset, signal, batchRows), watermark),
      };

      // #1190 (M10 slice 2) — `copy` is the ONE activity a store connection
      // runs, and postgres runs it as the SOURCE end: the executor dispatches on
      // the source connection's kind, resolves the sink alongside it, and hands
      // both dataset ends over on `ctx`. Everything store-agnostic — the
      // dispatch schema, the refusal ladder, the counters and the failure
      // mapping — is `copy.ts`'s; this branch supplies only the halves that are
      // postgres'.
      if (ctx.activityType === COPY_ACTIVITY_TYPE) {
        yield* runCopyActivity(ctx, {
          ...source,
          // #1196 — ONE rung, shared, derived from the CATALOG's
          // `sinkConnectionKinds`. Slice 3a adds the postgres WRITER, so this
          // adapter is now both ends of a postgres-to-postgres copy as well as
          // the source of a postgres-to-sqlite one. It stays as the ladder's
          // rung for the reason `fs.ts` gives: it is what a caller bypassing the
          // catalog hits, and an unchecked sink config would reach the writer to
          // be refused as "invalid <store> connection config" — a true statement
          // about the wrong thing.
          refuseSink: refuseForeignSink,
          describeSource: ({ dataset, signal }) =>
            describePostgresDatasetColumns(read(dataset, signal)),
          // Dispatched by SINK KIND (#1196), and `createClient` is threaded so
          // the sink half is assertable through the same injected seam the
          // reader uses. The sink's config is parsed inside, against the schema
          // of the kind it claims to be and never this adapter's — including
          // when both ends are postgres, where the two connections are still two
          // connections and may name different servers.
          writeRows: ({
            dataset,
            connection,
            columns,
            columnTypes,
            nullOnError,
            mode,
            keyColumns,
            preCopyScript,
            autoCreate,
            onRowRejected,
            verifyBeforeCommit,
            onBatch,
            batches,
            signal,
          }) =>
            writeRowsToSink(
              {
                dataset,
                connection,
                sinkSecret: sinkSecret ?? null,
                columns,
                columnTypes,
                nullOnError,
                mode,
                keyColumns,
                preCopyScript,
                autoCreate,
                onRowRejected,
                verifyBeforeCommit,
                onBatch,
                signal,
                createClient,
              },
              batches,
            ),
        });
        return;
      }

      // #1221 M12 slice 2 — `lookup` reads the same store through the same
      // reader and writes nowhere, so it takes the shared read half whole. No
      // `refuseSink` (it binds none) and no `describeSource` (it declares no
      // mapping for §7's drift gate to check one against).
      if (ctx.activityType === LOOKUP_ACTIVITY_TYPE) {
        yield* runLookupActivity(ctx, source);
        return;
      }

      // #1600 OR41 C8c — Get metadata on a table: read-only, writes nowhere.
      if (ctx.activityType === GET_METADATA_ACTIVITY_TYPE) {
        yield* runTableMetadata(
          ctx,
          postgresTableMetadata({ createClient, connectionConfig: ctx.connectionConfig, secret }),
        );
        return;
      }

      // #1600 OR41 C10b-1 — Script: authored SQL blocks, run in order on the store.
      if (ctx.activityType === SCRIPT_ACTIVITY_TYPE) {
        yield* runPostgresScript(ctx, { createClient, secret, types: readerTypes() });
        return;
      }

      // Every other activity: a store connection binds none of its own. This
      // body exists because the registry must be TOTAL over `ConnectionKind`
      // (`connection-config-ssot.test.ts` asserts an adapter for every kind), and
      // refusing loudly is the honest content for it — the sqlite adapter says
      // the same thing for the same reason. Reachable as of slice 2, where it
      // was not before: `copy`'s `connectionKinds` now lists `postgres`, so the
      // executor no longer refuses every postgres node with
      // `CONNECTION_KIND_INVALID` ahead of dispatch.
      yield failed(
        'permanent',
        `a postgres connection is a STORE binding and runs no activity of its own (got '${ctx.activityType}')`,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// #1190 M10 slice 2 — the READER. `postgres` becomes a copy SOURCE.
// ---------------------------------------------------------------------------

/**
 * The postgres type OIDs this module re-parses, and WHY each default is wrong
 * for a copy. MEASURED on `pg@8.23.0` against `postgres:17`.
 *
 * `timestamp without time zone` (1114) and `date` (1082) are NAIVE — they carry
 * no zone, so there is no instant in them to recover. `pg` nevertheless builds a
 * `Date` by reading the text as LOCAL time, which makes the parsed value a
 * property of the studio server process's `TZ` rather than of the operator's
 * data. Measured, one row holding `2026-07-15 13:45:00`:
 *
 * | process `TZ`       | `pg`'s default parse       |
 * | ------------------ | -------------------------- |
 * | `UTC`              | `2026-07-15T13:45:00.000Z` |
 * | `Europe/London`    | `2026-07-15T12:45:00.000Z` |
 * | `America/New_York` | `2026-07-15T17:45:00.000Z` |
 *
 * `coerce.ts` then renders a `Date` with `toISOString()`, i.e. in UTC, so the
 * same source row COPIES DIFFERENT TEXT depending on where the server runs —
 * silently, and reading as success. `date` is worse than a shift: measured in
 * `Europe/London`, `2026-07-15` parses to `2026-07-14T23:00:00.000Z`, so the
 * DAY moves backwards for every process east of UTC.
 *
 * That is #473's rule in a new place — an absent fact (the zone) must never be
 * manufactured as a benign one (the server's). So both OIDs are re-parsed as
 * UTC, which is TZ-invariant and preserves the wall-clock digits the store
 * holds.
 *
 * `timestamptz` (1184) is deliberately NOT overridden: it names a real instant,
 * `pg` resolves it correctly, and it measured identically under all three zones.
 */
const OID_TIMESTAMP = 1114;
const OID_DATE = 1082;

/**
 * Postgres' ISO text form for a finite civil datetime, under `DateStyle=ISO`.
 * MEASURED outputs this must and must not match:
 *   `2026-07-15 13:45:00` · `2026-07-15 13:45:00.123456` · `2026-07-15`
 *   `0001-01-01 00:00:00` · `9999-12-31 23:59:59` · `10000-01-01`
 * and, deliberately NOT matched: `infinity`, `-infinity`, `0044-03-15 12:00:00 BC`.
 */
const PG_CIVIL_DATETIME_RE =
  /^(\d{4,})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?)?$/;

/**
 * Re-parse a naive `timestamp`/`date` as UTC, or hand back postgres' own text.
 *
 * THE FALLBACK IS NOT A GIVE-UP, it is the honest branch. `infinity`, BC dates
 * and years past 9999 have no `Date`, and inventing one would be the
 * reinterpretation §6.2 forbids. Returned as text they reach `coerce.ts`, which
 * already has an outcome for every one of them: a `string` target copies the
 * store's own spelling (`infinity` really is what that column says), while a
 * `date`/`timestamp` target refuses with `no_date_format` — a refusal, which is
 * the correct direction for a value this code cannot represent.
 */
export function parseNaiveTimestampAsUtc(text: string): Date | string {
  const m = PG_CIVIL_DATETIME_RE.exec(text);
  if (m === null) return text;
  const [, y, mo, d, hh, mi, ss, frac] = m;
  const ms = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(hh ?? '0'),
    Number(mi ?? '0'),
    Number(ss ?? '0'),
    // Postgres carries microseconds; a `Date` holds milliseconds. TRUNCATED
    // rather than rounded, so a value never moves forward past its own second.
    frac === undefined ? 0 : Number(frac.padEnd(6, '0').slice(0, 3)),
  );
  if (!Number.isFinite(ms)) return text;
  // `Date.UTC` maps years 0-99 onto 1900-1999. Postgres can emit `0044-...`, so
  // the two-digit-year legacy would silently move it 19 centuries.
  const year = Number(y);
  if (year >= 0 && year <= 99) {
    const exact = new Date(ms);
    exact.setUTCFullYear(year);
    return exact;
  }
  return new Date(ms);
}

/**
 * The per-CLIENT type-parser table. Per-client and never `pg.types.setTypeParser`,
 * which is process-GLOBAL: studio runs one server process, and a global override
 * would silently change how every other `pg` consumer in it reads a timestamp.
 * MEASURED that a second `Client` built without this option still receives a
 * `Date` — the override does not leak.
 */
function readerTypes(): { getTypeParser: (oid: number, format?: unknown) => unknown } {
  return {
    getTypeParser: (oid: number, format?: unknown) => {
      if (oid === OID_TIMESTAMP || oid === OID_DATE) return parseNaiveTimestampAsUtc;
      return (pg.types.getTypeParser as (o: number, f?: unknown) => unknown)(oid, format);
    },
  };
}

/**
 * #1148 §7 row 1/4/5 — the source's ACTUAL columns, before the first row moves.
 *
 * Names are returned UNCOLLAPSED, exactly as `describeSqliteDatasetColumns`
 * does. MEASURED that postgres reports `select a, a` as `['a','a']` while the
 * row object carries `a` once — the same shape §7 ② settled — and the collapse
 * that handles it is `indexSourceColumns` in `datamove/schema-drift.ts`,
 * downstream of this seam and shared by every store. Collapsing here would put a
 * second, divergent copy of that rule in one store.
 */
export async function describePostgresDatasetColumns(read: PostgresDatasetRead): Promise<string[]> {
  const statement = sourceStatementFor(read.datasetKind, read.datasetConfig);
  if (read.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset describe aborted');
  const client = await openSession(
    read.createClient,
    read.connectionConfig,
    read.secret,
    'cannot reach the postgres server to describe the source',
    readerTypes(),
  );
  try {
    const result = await runBound(client, describeStatementFor(statement.sql), statement);
    return result.fields.map((f) => f.name);
  } catch (err) {
    throw readFailure(err, 'the source statement could not be described', read.secret);
  } finally {
    try {
      await client.end();
    } catch {
      // A close that fails must never replace the outcome being unwound.
    }
  }
}

/**
 * The source, streamed in bounded batches through a SERVER-SIDE CURSOR.
 *
 * WHY A CURSOR and not the alternatives. A plain `client.query` buffers the
 * WHOLE result in memory before yielding a row, which is the one thing a copy
 * over an arbitrarily large table must not do. `LIMIT`/`OFFSET` paging reads a
 * new snapshot per page (so a concurrent write can duplicate or skip rows) and
 * re-scans from the top each time. `pg-cursor`/`pg-query-stream` would do this
 * properly, but they are separate packages that are NOT installed, and `DECLARE`
 * + `FETCH` is plain SQL that needs no dependency: MEASURED at 4,4,2,0 rows over
 * a 10-row table with a 4-row batch, with the field list still present on the
 * final empty fetch.
 *
 * THE TRANSACTION IS `READ ONLY`, and that is a measured guard rather than
 * tidiness — see `describeStatementFor` for the smuggle it blocks. MEASURED:
 * under `BEGIN READ ONLY` a smuggled `drop table` fails with SQLSTATE `25006`,
 * `cannot execute DROP TABLE in a read-only transaction`.
 *
 * WHAT READ-ONLY DOES NOT DO, stated so the docblock does not over-promise: it
 * is a transaction property, not a sandbox. It refuses DDL and DML in the
 * transaction; it does not constrain a `SELECT` that calls a VOLATILE or
 * SECURITY DEFINER function, which can still have effects of its own. The claim
 * here is exactly the one that was measured.
 *
 * THE TIMEOUT NOW BOUNDS A FETCH, NOT THE COPY. `statementTimeoutMs` (default
 * `DEFAULT_POSTGRES_STATEMENT_TIMEOUT_MS`) arms both pg timers per statement, and each `FETCH` is a statement — so
 * it caps how long ONE batch may take, and a copy of any total duration is fine
 * so long as no single batch stalls. A slow first batch on an unindexed scan is
 * the shape that trips it. It surfaces as SQLSTATE `57014` or, more often, as
 * pg's code-less client `Query read timeout` (#1741), and this module classifies
 * both `transient`. A `query` source's `queryTimeoutSeconds`
 * (#1600 C1q-c) is the one bound on the whole read: no FETCH starts past it, and
 * in its final stretch the FETCH in flight is cancelled at it.
 */
export function readPostgresDatasetBatches(
  read: PostgresDatasetRead,
): AsyncIterable<readonly Record<string, unknown>[]> {
  return readCursorBatches(read, () => sourceStatementFor(read.datasetKind, read.datasetConfig), [
    'BEGIN READ ONLY',
  ]);
}

/**
 * One cursor read: open a session, run `begin` (the transaction's opening
 * statements), declare the cursor over `statementOf()` and FETCH it in batches.
 * The dataset read above and each partition of a partitioned read (C6f-3) are
 * this one loop, so the batch boundary, the timeouts and the cleanup cannot
 * drift between them. `statementOf` runs first, before any session opens, so a
 * refusal it throws holds no client.
 */
async function* readCursorBatches(
  read: PostgresDatasetRead,
  statementOf: () => PostgresStatement,
  begin: readonly string[],
): AsyncIterable<readonly Record<string, unknown>[]> {
  const statement = statementOf();
  const batchRows = read.batchRows ?? COPY_BATCH_ROWS;
  const batchBytes = read.batchBytes ?? SQLITE_BATCH_BYTES;
  // #1237 — pg buffers every row of a FETCH, so the one lever on a run of large
  // cells is how many a FETCH asks for: halved after a batch over budget,
  // doubled back (up to batchRows) after one under it.
  let fetchRows = batchRows;
  if (read.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset read aborted');

  // The bound one FETCH has without a query timeout. Read before the session
  // opens, so nothing here can throw while a client is held; `openSession`
  // refuses an invalid config, so the fallback is never what a read runs with.
  const conn = postgresConnectionConfigSchema.safeParse(read.connectionConfig);
  const statementTimeoutMs = statementTimeoutMsOf(conn.success ? conn.data : {});
  const client = await openSession(
    read.createClient,
    read.connectionConfig,
    read.secret,
    'cannot reach the postgres server to read the source',
    readerTypes(),
  );
  // #1600 C1q-c — started before BEGIN, so connecting does not count against
  // the query timeout.
  const clock = startQueryClock(queryTimeoutSecondsOf(read.datasetKind, read.datasetConfig));
  let inTransaction = false;
  // #1800 — an abort cancels the statement in flight on the server, so a Cancel
  // or an activity timeout does not wait out the Statement timeout. The 57014
  // that follows is our own, read as `cancelled` (a transient one would be
  // retried, and would hide an activity timeout).
  const cancelTarget = conn.success ? postgresCancelTargetOf(conn.data) : undefined;
  const inFlight = async <T>(run: () => Promise<T>): Promise<T> => {
    const disarm =
      read.signal === undefined || cancelTarget === undefined
        ? undefined
        : armPostgresCancel(client, cancelTarget, read.signal, read.sendCancel);
    try {
      return await run();
    } catch (err) {
      if (read.signal?.aborted && (err as { code?: unknown } | null)?.code === QUERY_CANCELED) {
        throw new DatasetIoError('cancelled', 'dataset read aborted');
      }
      throw err;
    } finally {
      disarm?.();
    }
  };
  try {
    try {
      for (const sql of begin) {
        await client.query(sql);
        inTransaction = true;
      }
      await inFlight(() =>
        runBound(client, `DECLARE ${CURSOR_NAME} NO SCROLL CURSOR FOR ${statement.sql}`, statement),
      );
    } catch (err) {
      throw readFailure(err, 'the source statement could not be opened for reading', read.secret);
    }

    let first = true;
    for (;;) {
      // Cancellation and the yield are BOTH at the batch boundary (§9, §10) —
      // `readSqliteDatasetBatches`' shape, for its reason: a batch is a
      // scheduling quantum, not merely a read unit.
      if (!first) await yieldToEventLoop();
      if (read.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset read aborted');
      first = false;

      // #1600 C1q-c — no FETCH starts past the query timeout, and in its final
      // stretch (less left than one statement may take) the server is told the
      // time left, so the FETCH in flight is cancelled at the limit rather than
      // at the connection's statement timeout. `SET LOCAL` lasts until the
      // transaction ends, which the `finally` below always does.
      const left = clock.remainingMs();
      const lowered = left !== null && left < statementTimeoutMs;
      if (lowered) {
        try {
          await client.query(`SET LOCAL statement_timeout = ${String(Math.ceil(left))}`);
        } catch (err) {
          throw readFailure(err, 'the source could not be read', read.secret);
        }
      }

      let rows: Record<string, unknown>[];
      try {
        const fetched = await inFlight(() =>
          client.query(`FETCH FORWARD ${String(fetchRows)} FROM ${CURSOR_NAME}`),
        );
        rows = fetched.rows;
      } catch (err) {
        if (lowered && (err as { code?: unknown } | null)?.code === QUERY_CANCELED) {
          throw clock.expired();
        }
        throw readFailure(err, 'the source could not be read', read.secret);
      }
      if (rows.length === 0) return;
      yield rows;
      if (rows.length < fetchRows) return;
      let bytes = 0;
      for (const row of rows) bytes += rawCellBytes(row);
      fetchRows =
        bytes > batchBytes
          ? Math.max(1, Math.floor(fetchRows / 2))
          : Math.min(batchRows, fetchRows * 2);
    }
  } finally {
    // ROLLBACK, never COMMIT: the transaction is read-only, so there is nothing
    // to commit, and rolling back is the one ending that is correct whether this
    // block is unwinding normally or on a throw.
    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // The session is being closed regardless.
      }
    }
    try {
      await client.end();
    } catch {
      // A close that fails must never replace the outcome being unwound.
    }
  }
}

/**
 * #1600 OR41 C6f-3 — why Dynamic range cannot read this source. A Query has no
 * partition hook yet (ADF's `?AdfDynamicRangePartitionCondition`), so only a
 * Table is split.
 */
export const PARTITION_NEEDS_TABLE =
  'Partition option Dynamic range reads a PostgreSQL table; a Query source is read with one reader (set Partition option to None)';

/** The integer types Dynamic range splits; dates and timestamps are not built. */
const PARTITION_COLUMN_TYPES: readonly string[] = ['smallint', 'integer', 'bigint'];

/** What `pg_export_snapshot()` returns (hex groups joined by `-`), checked before it is spelled into SQL. */
const SNAPSHOT_ID = /^[0-9A-F]+(-[0-9A-F]+)*$/;

/**
 * #1600 OR41 C6f-3 — ADF's Dynamic range on a PostgreSQL table.
 *
 * A COORDINATOR session opens a repeatable-read, read-only transaction and
 * exports its snapshot. Each range is then read by a session of its own that
 * imports that snapshot (`SET TRANSACTION SNAPSHOT`), so the N readers see ONE
 * consistent table, as the single reader they replace did; a row committed
 * while they run is in none of them. The coordinator's transaction must stay
 * open while any reader may still import, so it is held until `batches` ends,
 * or until `close`.
 *
 * Planning reads, before any row: the column's type (`pg_typeof` over a
 * `LIMIT 0` subquery, which scans nothing), and the column's lowest and
 * highest values only for a bound left empty (a scan, under the connection's
 * statement timeout). Every refusal is here, so it lands before the sink
 * writes. Each reader is one more session on the server: a read of N ranges
 * holds N + 1 source sessions.
 */
export async function planPostgresPartitions(
  read: PostgresDatasetRead,
  partition: PartitionedRead,
): Promise<PartitionPlan> {
  if (read.datasetKind !== 'table') throw new DatasetIoError('permanent', PARTITION_NEEDS_TABLE);
  // The one-reader path's statement, with every refusal it carries; each range
  // narrows it with a WHERE.
  const whole = sourceStatementFor(read.datasetKind, read.datasetConfig).sql;
  const table = qualifiedTable(tableDatasetConfigSchema.parse(read.datasetConfig));
  const column = quoteIdentifier(partition.column, 'partition column');
  const aborted = () => new DatasetIoError('cancelled', 'dataset read aborted');
  if (read.signal?.aborted) throw aborted();

  const coordinator = await openSession(
    read.createClient,
    read.connectionConfig,
    read.secret,
    'cannot reach the postgres server to read the source',
  );
  // Idle in its transaction for the whole read: a dropped connection must not
  // be an uncaught `error`. A reader that still has to import the snapshot
  // fails on its own if the holder is gone.
  coordinator.on?.('error', () => {});
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      try {
        await coordinator.query('ROLLBACK');
      } catch {
        // The session is being closed regardless.
      }
      try {
        await coordinator.end();
      } catch {
        // A close that fails must never replace the outcome being unwound.
      }
    })());

  let snapshot: string;
  let ranges: readonly PartitionRange[];
  try {
    await coordinator.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const exported = await coordinator.query('SELECT pg_export_snapshot() AS id');
    snapshot = String(exported.rows[0]?.['id']);
    if (!SNAPSHOT_ID.test(snapshot)) {
      throw new DatasetIoError('permanent', 'the server exported an unexpected snapshot id');
    }
    // A scalar subquery over `LIMIT 0` is a typed NULL: the column's type with
    // no row read. A domain over an integer type reads as the domain's name.
    const typed = await coordinator.query(
      `SELECT pg_typeof((SELECT ${column} FROM ${table} LIMIT 0))::text AS type`,
    );
    const type = String(typed.rows[0]?.['type']);
    if (!PARTITION_COLUMN_TYPES.includes(type)) {
      throw new DatasetIoError(
        'permanent',
        `the partition column '${partition.column}' is ${type}; Dynamic range splits a smallint, integer or bigint column`,
      );
    }
    let lower = partition.lower === undefined ? null : BigInt(partition.lower);
    let upper = partition.upper === undefined ? null : BigInt(partition.upper);
    if (lower === null || upper === null) {
      const found = await coordinator.query(
        `SELECT min(${column})::text AS lo, max(${column})::text AS hi FROM ${table}`,
      );
      const lo = found.rows[0]?.['lo'];
      const hi = found.rows[0]?.['hi'];
      lower ??= typeof lo === 'string' ? BigInt(lo) : null;
      upper ??= typeof hi === 'string' ? BigInt(hi) : null;
    }
    if (read.signal?.aborted) throw aborted();
    // No value to stride over (an empty table, or a column of NULLs): one range.
    ranges =
      lower === null || upper === null
        ? dynamicRanges(0n, 0n, 1)
        : dynamicRanges(lower, upper, partition.degree);
  } catch (err) {
    await close();
    throw readFailure(err, 'the source could not be partitioned', read.secret);
  }

  // Every reader stops at its next batch boundary on the first failure, or when
  // the copy stops pulling, as well as on the copy's own cancel.
  const stopReaders = new AbortController();
  const signal =
    read.signal === undefined
      ? stopReaders.signal
      : AbortSignal.any([read.signal, stopReaders.signal]);
  const begin = [
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
    `SET TRANSACTION SNAPSHOT '${snapshot}'`,
  ];
  const readers = ranges.map((range) => {
    const where = rangePredicate(column, range);
    return readCursorBatches(
      { ...read, signal },
      () =>
        where === null
          ? { sql: whole, values: [] }
          : { sql: `${whole} WHERE ${where.sql}`, values: where.values },
      begin,
    );
  });
  async function* batches(): AsyncIterable<readonly Record<string, unknown>[]> {
    try {
      yield* mergeBatches(readers, () => stopReaders.abort());
    } finally {
      await close();
    }
  }
  return { partitions: ranges.length, batches: batches(), close };
}

/**
 * #1600 OR41 C5a — the watermark column types an Incremental read accepts: the
 * ones whose text form (under `DateStyle` ISO) reads back as the same value and
 * whose order is the value's. `money` (locale-formatted), `boolean`, `uuid`,
 * `json` and the rest are refused rather than compared by a guess.
 */
const WATERMARK_COLUMN_TYPES: readonly string[] = [
  'smallint',
  'integer',
  'bigint',
  'numeric',
  'real',
  'double precision',
  'date',
  'timestamp without time zone',
  'timestamp with time zone',
  'time without time zone',
  'text',
  'character varying',
  'character',
];
const INTEGER_WATERMARK_TYPES: readonly string[] = ['smallint', 'integer', 'bigint'];

/**
 * #1600 OR41 C5a — plan an Incremental read: the column's type and the highest
 * watermark above `old`, in one short read-only transaction (`DateStyle` ISO so
 * the text is unambiguous), then the bounded read through the ordinary cursor.
 * No shared snapshot: the read is bounded by `next`, so a row committed between
 * the two is copied now rather than missed for good. The bounds are bound as
 * untyped parameters, so postgres reads them in the column's own type, and
 * `next` is bound as the server's own text for it, so a timestamp keeps its
 * microseconds. The query timeout, when the source has one, bounds the max too.
 */
export async function planPostgresIncremental(
  read: PostgresDatasetRead,
  watermark: IncrementalRead,
): Promise<IncrementalPlan> {
  const base = sourceStatementFor(read.datasetKind, read.datasetConfig);
  const column = `${SOURCE_ALIAS}.${quoteIdentifier(watermark.column, 'watermark column')}`;
  const from = `(\n${base.sql}\n) ${SOURCE_ALIAS}`;
  const oldValue = watermark.old === null ? null : String(watermark.old);
  /** The bounds after the query's own `$n`: `> old` when there is one, `<= next` when given. */
  const bounded = (next: string | null) => {
    const values: (string | number | null)[] = [...base.values];
    const where: string[] = [];
    if (oldValue !== null) {
      values.push(oldValue);
      where.push(`${column} > $${values.length}`);
    }
    if (next !== null) {
      values.push(next);
      where.push(`${column} <= $${values.length}`);
    }
    return { where: where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`, values };
  };
  if (read.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset read aborted');

  const timeoutSeconds = queryTimeoutSecondsOf(read.datasetKind, read.datasetConfig);
  const client = await openSession(
    read.createClient,
    read.connectionConfig,
    read.secret,
    'cannot reach the postgres server to read the source',
  );
  let hi: unknown;
  let type: string;
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL DateStyle = 'ISO, YMD'");
    // A float's text is exact (the default from postgres 12, not before).
    await client.query('SET LOCAL extra_float_digits = 3');
    if (timeoutSeconds !== null) {
      await client.query(`SET LOCAL statement_timeout = ${Math.trunc(timeoutSeconds * 1000)}`);
    }
    const typed = await runBound(
      client,
      `SELECT pg_typeof((SELECT ${column} FROM ${from} LIMIT 0))::text AS type`,
      base,
    );
    type = String(typed.rows[0]?.['type']);
    if (!WATERMARK_COLUMN_TYPES.includes(type)) {
      throw new DatasetIoError(
        'permanent',
        `the watermark column '${watermark.column}' is ${type}; a watermark is a number, a date, a time or text`,
      );
    }
    const max = bounded(null);
    const found = await runBound(
      client,
      `SELECT max(${column})::text AS hi FROM ${from}${max.where}`,
      {
        sql: '',
        values: max.values,
      },
    );
    hi = found.rows[0]?.['hi'] ?? null;
    await client.query('COMMIT');
  } catch (err) {
    throw readFailure(
      err,
      `the watermark column '${watermark.column}' could not be read`,
      read.secret,
    );
  } finally {
    try {
      await client.end();
    } catch {
      // A close failure never replaces the outcome.
    }
  }
  if (read.signal?.aborted) throw new DatasetIoError('cancelled', 'dataset read aborted');
  if (typeof hi !== 'string') return emptyIncrementalPlan(watermark.old);
  const asNumber = Number(hi);
  const next: SqlParameterValue =
    INTEGER_WATERMARK_TYPES.includes(type) && Number.isSafeInteger(asNumber) ? asNumber : hi;
  // The new bound is the server's own text, never `next` re-printed.
  const ranged = bounded(hi);
  return {
    next,
    batches: readCursorBatches(
      read,
      () => ({ sql: `SELECT * FROM ${from}${ranged.where}`, values: ranged.values }),
      ['BEGIN READ ONLY'],
    ),
  };
}

/**
 * The alias the describe wrap gives the operator's statement. Fixed and quoted:
 * it is this module's own spelling, never anything authored.
 */
const SOURCE_ALIAS = '"__studio_src"';
/** The cursor's name. Same provenance, same treatment. */
const CURSOR_NAME = '"__studio_copy"';

/**
 * The SELECT a source dataset resolves to, with every refusal this module owes
 * BEFORE either the describe or the cursor is built.
 *
 * `query` carries one rewrite and one refusal here, both measured (the rewrite
 * carries a refusal of its own, documented on the module that owns it):
 *
 * - **Named parameters are REWRITTEN, not refused** (#1194). `pg` has no named
 *   parameters — MEASURED, `where a = :id` reaches postgres as SQLSTATE `42601`,
 *   `syntax error at or near ":"` — so slice 2 refused them outright and the
 *   same dataset config meant something on sqlite and nothing here. It is now
 *   translated to postgres's positional `$n` by `postgres-named-parameters.ts`,
 *   which owns the whole argument for why that needs a lexer rather than a
 *   regex. `:name` is the portable AUTHORING style; each store binds it in its
 *   own. §8 is untouched — the VALUES still leave as bind parameters and never
 *   enter the statement text.
 * - **A trailing `;`.** MEASURED: the describe wrap below turns `select 1;` into
 *   `syntax error at or near ";"`. It is REFUSED rather than stripped, because
 *   stripping would mean the SQL that runs is not the SQL the operator saved,
 *   and it would only ever fix the LAST separator — `select 1; select 2` reaches
 *   the same bare syntax error either way.
 */
function sourceStatementFor(
  datasetKind: DatasetKind,
  datasetConfig: Record<string, unknown>,
): PostgresStatement {
  if (!POSTGRES_DATASET_KINDS.includes(datasetKind)) {
    throw new DatasetIoError('permanent', notAPostgresKind(datasetKind));
  }
  const parsed = datasetConfigSchema(datasetKind).safeParse(datasetConfig);
  if (!parsed.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid ${datasetKind} dataset config: ${formatZodIssues(parsed.error.issues)}`,
    );
  }

  if (datasetKind === 'table') {
    const cfg = tableDatasetConfigSchema.parse(parsed.data);
    return { sql: `SELECT * FROM ${qualifiedTable(cfg)}`, values: [] };
  }

  const cfg = queryDatasetConfigSchema.parse(parsed.data);
  // The `;` refusal runs on the SAVED text, before the rewrite: it is a fact
  // about what the operator wrote, and reporting it against a statement they
  // never authored would be a worse message for the same defect.
  if (cfg.sql.trimEnd().endsWith(';')) {
    throw new DatasetIoError(
      'permanent',
      'this query dataset ends in a semicolon; postgres reads the statement as part of a larger one, so remove the trailing `;`',
    );
  }
  return rewriteNamedParametersToPositional(cfg.sql, cfg.parameters);
}

/**
 * Run `sql` on `client`, binding `statement`'s values only if there are any.
 *
 * The empty case passes NO second argument rather than `[]`, and that is not
 * tidiness. MEASURED: `pg` sends a valueless call over the SIMPLE query protocol
 * and a valued one over the EXTENDED protocol, and the two differ — `select 1;
 * select 2` is accepted with `[]` and raises `42601 cannot insert multiple
 * commands into a prepared statement` with a value. So every pre-#1194 read
 * stays on exactly the protocol it was measured on (the multi-statement gate
 * `describeStatementFor` documents is unchanged), while a parameterised read
 * additionally picks up the extended protocol's own refusal as a backstop.
 */
function runBound(
  client: PostgresClient,
  sql: string,
  statement: PostgresStatement,
): Promise<PostgresQueryResult> {
  return statement.values.length === 0 ? client.query(sql) : client.query(sql, statement.values);
}

/**
 * The describe statement: the source's own columns, WITHOUT reading a row.
 *
 * MEASURED that `LIMIT 0` returns zero rows and the full field list, including
 * through a subquery carrying its own `ORDER BY`/`LIMIT`.
 *
 * THE WRAP IS ALSO THE MULTI-STATEMENT GATE, and that is why it is used for
 * `table` as well as `query` when a bare `SELECT *` would have done. MEASURED,
 * and this is the finding that shaped the whole read path: `DECLARE ... CURSOR
 * FOR select 1; drop table victim` raises NO ERROR — the `;` terminates the
 * DECLARE and the second statement EXECUTES. Wrapped in a subquery the same text
 * is a syntax error, and a data-modifying CTE is refused too ("WITH clause
 * containing a data-modifying statement must be at the top level"). Because
 * `copy.ts`'s ladder calls `describeSource` BEFORE `readBatches`, the wrap runs
 * first and a smuggled statement never reaches a cursor. The read-only
 * transaction below is the backstop, not the only guard.
 */
function describeStatementFor(sql: string): string {
  return `SELECT * FROM (${sql}) ${SOURCE_ALIAS} LIMIT 0`;
}

/**
 * One source read, in `readSqliteDatasetBatches`' argument shape — the
 * convention `datamove/delimited.ts` records, so a third store is a third
 * implementation of one signature rather than a third signature.
 *
 * The CONNECTION CONFIG is passed unparsed on purpose: §8 requires it to
 * re-validate at dispatch, and handing a pre-parsed config down would make that
 * re-validation a claim rather than a check.
 */
export interface PostgresDatasetRead {
  readonly connectionConfig: Record<string, unknown>;
  readonly secret: string | null;
  readonly datasetKind: DatasetKind;
  readonly datasetConfig: Record<string, unknown>;
  readonly createClient: PostgresClientFactory;
  readonly batchRows?: number;
  /** #1237 — raw cell bytes a batch should stay under; the next FETCH shrinks past it. Defaults to `SQLITE_BATCH_BYTES`. */
  readonly batchBytes?: number;
  readonly signal?: AbortSignal;
  /** #1800 — how a CancelRequest is sent; the real one unless a test supplies it. */
  readonly sendCancel?: PostgresCancelSender;
}

/**
 * #1149 §2.1 — WHERE a postgres dataset physically is, resolved at DISPATCH.
 *
 * REQUIRED, not optional: `executor.ts` refuses a dataset-bound dispatch whose
 * adapter omits this seam (`DATASET_ADDRESS_UNSUPPORTED`), so opening
 * `DATASET_CONNECTION_KINDS` to postgres without it would have shipped a dataset
 * kind that ALWAYS fails at dispatch — precisely the trap §12's M5 row was split
 * four ways to avoid, and the trap slice 1 held the binding shut to dodge.
 *
 * #1193 CLOSED THE SEAM'S CREDENTIAL HOLE, and the premise that kept it open was
 * simply WRONG. Slice 2 recorded `storeIdentity: null` because "this seam
 * receives `connectionConfig` and `dataset` and NO SECRET, deliberately, because
 * it must be answerable for the SINK — whose adapter never runs and whose
 * credential is therefore never resolved." The second half of that is false and
 * was false when written: `executor.ts` resolves the source secret AND
 * `sinkSecret` in the same pre-flight, BEFORE it reaches this seam. The sink's
 * adapter indeed never RUNS; its credential is nonetheless in hand. So the seam
 * now takes a `secret`, opens a session, and asks postgres the two questions
 * only a session can answer.
 *
 * WHY IT HAD TO BE BOTH HALVES. Closing `storeIdentity` alone would have left
 * the gate silent for the DEFAULT spelling: `sameDatasetAddress` ends on
 * `a.object !== null && a.object === b.object`, and `object` was null for every
 * table dataset that did not declare a `schema` — which the schema makes
 * optional. It would have started refusing schema-QUALIFIED pairs across host
 * spellings and gone on missing unqualified ones. One seam limitation, one
 * cause ("it needs the session this seam cannot open"), one fix.
 *
 * THE OBJECT HALF IS A BEHAVIOUR CHANGE, not merely a null filled in, and both
 * arms of it are deliberate:
 *  - a resolvable relation now records the CATALOG-CANONICAL `nspname.relname`
 *    rather than the operator's declared spelling, which is what makes two
 *    spellings of one table compare equal;
 *  - a relation that does NOT resolve now records `null` where a qualified
 *    dataset used to record its declared `schema.table`. That widens the
 *    fail-open direction, and it is the correct polarity here: a null object can
 *    never cause a refusal, whereas keeping the declared spelling would let two
 *    datasets naming one NONEXISTENT relation be refused as a self-copy — a
 *    `permanent` verdict with a wrong reason, on a copy that fails for its own
 *    reason a moment later. The declared spelling stays visible in the dataset
 *    the run binds.
 *
 * ENRICHMENT IS BEST-EFFORT; ONLY THE CONNECT MAY REFUSE. A failure to CONNECT
 * dooms the copy and propagates. A failure of either QUERY degrades to `null`
 * and the address still resolves. That asymmetry is the whole finding, and
 * sqlite's opposite choice does not transfer: `resolveSqliteDatasetAddress` lets
 * a `stat` failure propagate because every way it can fail leaves the copy
 * unable to proceed anyway. Not so here — `pg_control_system()`'s execute
 * privilege is a REVOCABLE ACL (public by default on a vanilla 17, measured, but
 * hardened deployments revoke exactly this class), and `to_regclass` raises
 * `42501` for a role without `USAGE` on a schema. Neither `42501` is in
 * `isTransientPostgresCode`, so propagating would classify `permanent` and
 * refuse EVERY copy against such a server, forever, while a role that can
 * `SELECT` and `INSERT` would have copied fine.
 *
 * The cost of that choice, stated so it is not mistaken for coverage: a
 * TRANSIENT mid-session drop degrades exactly as a permanent revoke does, so
 * that one dispatch falls back to the `store`-string comparison this ticket
 * exists to stop relying on. Classifying the error and propagating only the
 * transient ones would trade a rare weakened comparison for a common false
 * refusal, and §7 ② is unambiguous about which of those a gate may prefer. It
 * is a per-dispatch weakening, not a persistent one — the next dispatch asks
 * again.
 *
 * `object` is NOT case-folded, unlike sqlite's. The name handed to
 * `to_regclass` comes from `qualifiedTable`, which quotes always, so a postgres
 * `table: 'Users'` addresses the relation spelled `Users` and `users` is a
 * DIFFERENT relation — measured, the two return different OIDs. Folding them
 * together here would report two distinct tables as one address.
 *
 * A `query` dataset keeps `object: null`. That is #1193's OTHER residual, and
 * #1196 settled it deliberately rather than by omission: deciding it means
 * reading the operator's SQL to learn which relations it touches, and §7 ② is
 * explicit that a `permanent` refusal reached by parsing SQL badly is the one
 * direction this gate must never fail in. Its `storeIdentity` is still resolved,
 * because §2.1's dispatch record wants it even where the gate cannot use it.
 *
 * COST, stated rather than discovered. This adds ONE session per dataset end to
 * the pre-flight, so a postgres-to-postgres copy now opens four sessions across
 * a dispatch (source address, sink address, then the reader and the writer)
 * where it opened two. They are SEQUENTIAL and each is closed in a `finally`, so
 * peak concurrent sessions per node is unchanged at two. Across NODES it was
 * once unbounded — pre-flight runs outside `executor.ts`'s per-run `pLimit`, so
 * N concurrently dispatching copy nodes opened N sessions with no cap. #1200
 * closed that with a second, independent budget
 * (`PREFLIGHT_STORE_CONCURRENCY`), so the ceiling is now that many concurrent
 * pre-flight sessions process-wide; the cost moved from unbounded sessions to
 * bounded queueing before `node.dispatched`.
 */
export async function resolvePostgresDatasetAddress(args: {
  readonly connectionConfig: Record<string, unknown>;
  readonly dataset: ResolvedDataset;
  readonly secret: string | null;
  readonly createClient: PostgresClientFactory;
}): Promise<DatasetAddress> {
  const cfg = postgresConnectionConfigSchema.safeParse(args.connectionConfig);
  if (!cfg.success) {
    throw new DatasetIoError(
      'permanent',
      `invalid postgres connection config: ${formatZodIssues(cfg.error.issues)}`,
    );
  }
  if (!POSTGRES_DATASET_KINDS.includes(args.dataset.kind)) {
    throw new DatasetIoError('permanent', notAPostgresKind(args.dataset.kind));
  }

  // NON-SECRET by construction: host, port and database are config, and the
  // password is not in this string. `datamove/address.ts` requires that — the
  // address travels into the run log and the UI.
  const port = cfg.data.port ?? DEFAULT_POSTGRES_PORT;
  const store = `${cfg.data.host}:${String(port)}/${cfg.data.database}`;

  // The name to ASK about, resolved from config before any session is opened —
  // an unparseable dataset config is the operator's to fix and must not cost a
  // connection. Same shape as `sourceStatementFor`: the OUTER parse is the one
  // that can fail on operator-authored config, so it is a `safeParse` classified
  // `permanent` rather than a bare `ZodError` escaping the failure contract. The
  // inner narrowing runs on data the union has already validated.
  let qualified: string | null = null;
  if (args.dataset.kind === 'table') {
    const parsed = datasetConfigSchema('table').safeParse(args.dataset.config);
    if (!parsed.success) {
      throw new DatasetIoError(
        'permanent',
        `invalid table dataset config: ${formatZodIssues(parsed.error.issues)}`,
      );
    }
    qualified = qualifiedTable(tableDatasetConfigSchema.parse(parsed.data));
  }

  // A CONNECT failure propagates — it dooms the copy, so refusing here is the
  // same verdict the adapter would reach, earlier and better named. Everything
  // asked of the session afterwards is best-effort; see the docblock.
  const client = await openSession(
    args.createClient,
    args.connectionConfig,
    args.secret,
    'cannot reach the postgres server to resolve the dataset address',
  );
  let storeIdentity: string | null = null;
  let object: string | null = null;
  try {
    try {
      storeIdentity = await resolveStoreIdentity(client);
    } catch {
      // Unidentifiable — recorded as such, never as a FALSE identity and never
      // as a refusal. `sameDatasetAddress` degrades to the `store` string, which
      // is exactly where this stood before #1193.
    }
    if (qualified !== null) {
      try {
        object = await resolveRelationName(client, qualified);
      } catch {
        // Unresolvable — a null object never matches, so this can only ever
        // widen what the gate lets through, never narrow it.
      }
    }
  } finally {
    try {
      await client.end();
    } catch {
      // The address is already answered; a failed close has nothing to add.
    }
  }

  return { kind: 'postgres', store, storeIdentity, object };
}

export const postgresAdapter: ConnectorAdapter = createPostgresAdapter();
