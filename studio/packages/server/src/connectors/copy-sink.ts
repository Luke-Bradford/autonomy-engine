import {
  COPY_ACTIVITY_TYPE,
  formatZodIssues,
  getActivity,
  type CopyWriteMode,
  type DataType,
} from '@autonomy-studio/shared';
import { DatasetIoError } from './dataset-io-error.js';
import { writeAzureBlobDatasetRows } from './azure-blob-sink.js';
import { writeFileDatasetRows } from './file-sink.js';
import { writeS3DatasetRows } from './s3-sink.js';
import type { AutoCreateColumn } from './auto-create-table.js';
import type { PreCopyScript } from './pre-copy-script.js';
import { writeMysqlDatasetRows } from './mysql-sink.js';
import { defaultMysqlClientFactory, type MysqlClientFactory } from './mysql-session.js';
import { writePostgresDatasetRows } from './postgres-sink.js';
import { defaultClientFactory, type PostgresClientFactory } from './postgres-session.js';
import { writeSqliteDatasetRows, type SinkValue } from './sqlite-sink.js';
import { sqliteConnectionConfigSchema } from './sqlite-store.js';
import type { ActivityContext, ResolvedDataset } from './types.js';

/**
 * #1196 M10 slice 3a — the SINK-KIND dispatch, and the one shared `refuseSink`.
 *
 * `copy.ts`'s registry docblock deferred exactly this module, and named its own
 * trigger: *"Build it when a second SINK exists (M10's postgres, or a CSV
 * writer), which is the condition that actually makes it pay."* That condition
 * has fired. Until now `sinkConnectionKinds` was `['sqlite']`, so a dispatch
 * table would have had one entry and nothing to choose between; three source
 * adapters each hardcoded the sqlite writer and each hand-wrote its own
 * "…but the sink connection is '<kind>'" sentence.
 *
 * With two sinks that stops working in both directions at once. Nine
 * source × sink pairings would need the same two-way switch written three
 * times, and the three refusal sentences would drift the moment one of them was
 * edited. Both live here now, and the refusal is derived from the CATALOG's
 * `sinkConnectionKinds` rather than a literal, so the rung and the entry that
 * makes a dispatch reachable cannot disagree.
 *
 * WHY IT IS A LEAF. It imports the two WRITERS, never the two ADAPTERS —
 * `sqlite-sink.ts`/`sqlite-store.ts` and `postgres-sink.ts`/`postgres-session.ts`
 * were extracted for precisely this, so that the adapters can import this module
 * without it importing them back. `copy.ts` still does not import it: the I/O
 * stays caller-supplied through `CopyIo`, because the SOURCE half is genuinely
 * the running adapter's and only the SINK half is a choice.
 */

/** The resolved SINK connection, as `ActivityContext` declares it. */
type ActivitySink = NonNullable<ActivityContext['sink']>;

/**
 * The store-agnostic `refuseSink` rung, built from the catalog.
 *
 * It stays a rung of `runCopyActivity`'s ladder rather than a check ahead of
 * dispatch for the reason that ladder's own docblock gives: ORDER IS A PROPERTY
 * OF THE LADDER. Ahead of dispatch it would run before the two preconditions
 * above it, so a copy that was missing a dataset end AND pointed at a foreign
 * store would be told about the store — a true statement about the second
 * problem, reported instead of the first.
 */
export function refuseForeignSink(connection: ActivitySink): string | null {
  const kinds = getActivity(COPY_ACTIVITY_TYPE)?.sinkConnectionKinds ?? [];
  if (kinds.includes(connection.kind)) return null;
  const allowed = kinds.map((k: string) => `'${k}'`).join(' or ');
  return `a copy writes into a ${allowed} store, but the sink connection is '${connection.kind}'`;
}

/** Everything a sink write needs that is not the store's own. */
export interface SinkWriteRequest {
  readonly dataset: ResolvedDataset;
  readonly connection: ActivitySink;
  /** The SINK connection's plaintext credential — `runActivity`'s FOURTH
   * argument, threaded through by whichever adapter is running. `null` for a
   * store that needs none; a store that DOES need one refuses on it itself,
   * rather than this seam guessing which stores are credentialled. */
  readonly sinkSecret: string | null;
  readonly columns: readonly string[];
  /** #1405 — the mapping's declared type for each of `columns`, in order. A
   * file format that stores types (Parquet) writes them; a database sink
   * takes its table's own. */
  readonly columnTypes: readonly DataType[];
  /** Mapped sink names whose row sets `onError: 'null'` — the sink checks them
   * against the store's own NOT NULL columns (#1162). Required, so no path
   * can reach a store without the gate. */
  readonly nullOnError: readonly string[];
  readonly mode: CopyWriteMode;
  /** Upsert's Key columns; empty means the table's primary key (C3a). */
  readonly keyColumns: readonly string[];
  /** #1600 OR41 C3b — the Pre-copy script, run once inside the write
   * transaction before the first row; `null` for none. */
  readonly preCopyScript: PreCopyScript | null;
  /** #1600 OR41 C3c — Auto-create from mapping: the columns to create the sink
   * table with when it does not exist; `null` when the Table option is Use
   * existing. Required, so no adapter can drop the option on the way. */
  readonly autoCreate: readonly AutoCreateColumn[] | null;
  /** #1600 OR41 C6d-1 — Skip incompatible rows: a rejected row's position in
   * its batch and the store's reason; `null` is off. Required, so no adapter
   * can drop the option on the way. */
  readonly onRowRejected: ((position: number, reason: string) => void) | null;
  /** #1600 OR41 C6e-1 — Verify after copy's check, run before COMMIT with the
   * store's count; `null` is off. Required, so no adapter can drop the option
   * on the way. */
  readonly verifyBeforeCommit: ((rowsWritten: number) => string | null) | null;
  readonly onBatch: (rowsWritten: number) => void;
  readonly signal: AbortSignal | undefined;
  /** Injectable for the offline tests; the live path uses `pg.Client`. */
  readonly createClient?: PostgresClientFactory;
  /** #1406 OR15 S4c — the same seam for a mysql sink; the live path uses `mysql2`. */
  readonly createMysqlClient?: MysqlClientFactory;
}

/**
 * Write into whichever store the SINK connection names.
 *
 * The sink connection is re-validated HERE, against the schema of the kind it
 * actually claims to be — never against the running adapter's own. §8 requires
 * it ("a file-backed sink must re-validate at dispatch rather than assume the
 * stored connection is well-formed"), and for a heterogeneous copy it is also
 * the only coherent option: an `fs` config has no database in it at all.
 */
export async function writeRowsToSink(
  request: SinkWriteRequest,
  batches: AsyncIterable<readonly Record<string, SinkValue>[]>,
): Promise<{ readonly rowsWritten: number }> {
  const {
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
    signal,
  } = request;
  if (connection.kind === 'sqlite') {
    // THE TWO ARMS PARSE IN DIFFERENT PLACES, and the asymmetry is a decision
    // rather than leftover history. Here the parse is the arm's, because the
    // SENTENCE is what it buys: `writeSqliteDatasetRows`' own parse says
    // "invalid sqlite connection config", which reads as a complaint about the
    // connection the operator is copying FROM — the running adapter is the
    // SOURCE's, and on a heterogeneous copy that is a different store entirely.
    // The inner parse is not thereby dead: the writer is exported and directly
    // tested, and a validator that trusts its caller is one refactor away from
    // being wrong. The postgres arm below cannot do the same, because its
    // `writable` gate has to run before a session is opened — so its writer
    // holds the only parse, and says "postgres" in its own words.
    const parsed = sqliteConnectionConfigSchema.safeParse(connection.connectionConfig);
    if (!parsed.success) {
      throw new DatasetIoError(
        'permanent',
        `invalid sqlite sink connection config: ${formatZodIssues(parsed.error.issues)}`,
      );
    }
    return writeSqliteDatasetRows(
      {
        connectionConfig: parsed.data,
        datasetKind: dataset.kind,
        datasetConfig: dataset.config,
        columns,
        nullOnError,
        mode,
        keyColumns,
        preCopyScript,
        autoCreate,
        onRowRejected,
        verifyBeforeCommit,
        onBatch,
        ...(signal === undefined ? {} : { signal }),
      },
      batches,
    );
  }
  if (connection.kind === 'postgres') {
    // NOT pre-parsed here, unlike sqlite's arm: `writePostgresDatasetRows` parses
    // its own config because the `writable` gate has to run before a session is
    // opened, and handing it a pre-parsed config would make that re-validation a
    // claim rather than a check (`fs.ts`'s wording, and its reason).
    return writePostgresDatasetRows(
      {
        createClient: request.createClient ?? defaultClientFactory,
        connectionConfig: connection.connectionConfig,
        secret: request.sinkSecret,
        datasetKind: dataset.kind,
        datasetConfig: dataset.config,
        columns,
        nullOnError,
        mode,
        keyColumns,
        preCopyScript,
        autoCreate,
        onRowRejected,
        verifyBeforeCommit,
        onBatch,
        ...(signal === undefined ? {} : { signal }),
      },
      batches,
    );
  }
  if (connection.kind === 'fs') {
    // #1405 OR14 — a file. Its writer parses the connection itself, for the
    // postgres arm's reason: the `writable` gate runs before anything is opened.
    return writeFileDatasetRows(
      {
        connectionConfig: connection.connectionConfig,
        datasetKind: dataset.kind,
        datasetConfig: dataset.config,
        columns,
        columnTypes,
        mode,
        preCopyScript,
        verifyBeforeCommit,
        onBatch,
        ...(signal === undefined ? {} : { signal }),
      },
      batches,
    );
  }
  if (connection.kind === 's3') {
    // #1404 OR13 S3a — an S3 object, written by the file sink's encoders. Its
    // writer parses the connection itself, for the `fs` arm's reason.
    return writeS3DatasetRows(
      {
        connectionConfig: connection.connectionConfig,
        secret: request.sinkSecret,
        datasetKind: dataset.kind,
        datasetConfig: dataset.config,
        columns,
        columnTypes,
        mode,
        preCopyScript,
        verifyBeforeCommit,
        onBatch,
        ...(signal === undefined ? {} : { signal }),
      },
      batches,
    );
  }
  if (connection.kind === 'azure_blob') {
    // #1404 OR13 S4b — an Azure blob, written by the file sink's encoders, as
    // the s3 arm is. Its writer parses the connection itself, for the `fs` arm's reason.
    return writeAzureBlobDatasetRows(
      {
        connectionConfig: connection.connectionConfig,
        secret: request.sinkSecret,
        datasetKind: dataset.kind,
        datasetConfig: dataset.config,
        columns,
        columnTypes,
        mode,
        preCopyScript,
        verifyBeforeCommit,
        onBatch,
        ...(signal === undefined ? {} : { signal }),
      },
      batches,
    );
  }
  if (connection.kind === 'mysql') {
    // #1406 OR15 S4c — a mysql table. Its writer parses the connection itself,
    // for the postgres arm's reason: the `writable` gate runs before a session.
    return writeMysqlDatasetRows(
      {
        createClient: request.createMysqlClient ?? defaultMysqlClientFactory,
        connectionConfig: connection.connectionConfig,
        secret: request.sinkSecret,
        datasetKind: dataset.kind,
        datasetConfig: dataset.config,
        columns,
        nullOnError,
        mode,
        keyColumns,
        preCopyScript,
        autoCreate,
        onRowRejected,
        verifyBeforeCommit,
        onBatch,
        ...(signal === undefined ? {} : { signal }),
      },
      batches,
    );
  }
  // Unreachable through `refuseForeignSink` above, which the ladder runs first.
  // Kept as the fail-CLOSED backstop for a caller that bypassed the catalog: a
  // sink kind with no writer must refuse, never fall through to a default store.
  throw new DatasetIoError(
    'permanent',
    `no copy sink writer exists for a '${connection.kind}' store`,
  );
}
