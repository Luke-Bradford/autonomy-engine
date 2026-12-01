import { mysqlConnectionConfigSchema } from '@autonomy-studio/shared';
import { DatasetIoError } from './dataset-io-error.js';
import {
  mysqlReadFailure,
  mysqlStatementTimeoutMsOf,
  openMysqlSession,
  qualifiedMysqlTable,
  type MysqlClientFactory,
} from './mysql-session.js';
import { tableRef, type TableColumn, type TableMetadataIo } from './table-metadata.js';

/**
 * #1406 OR15 S4b — mysql's half of Get metadata on a table.
 *
 * `SHOW COLUMNS FROM` answers existence and structure in one read, resolving a
 * bare table in the connection's own database exactly as the reader's
 * `SELECT * FROM` does. The table is the dataset's, checked as a bare
 * identifier and quoted, the reader's treatment; no value is written into a
 * statement. `type` is MySQL's own spelling (`bigint unsigned`, `varchar(255)`).
 *
 * A table or database MySQL says does not exist is `null` (not there). One the
 * user may not read is refused, as on postgres: its columns are not the user's
 * to read.
 *
 * All reads share one session in a read-only transaction, because counting a
 * view runs it, and each is bounded by the connection's statement timeout.
 */
const NOT_THERE: ReadonlySet<string> = new Set(['ER_NO_SUCH_TABLE', 'ER_BAD_DB_ERROR']);
const NOT_READABLE: ReadonlySet<string> = new Set([
  'ER_TABLEACCESS_DENIED_ERROR',
  'ER_DBACCESS_DENIED_ERROR',
]);

export interface MysqlTableMetadataDeps {
  readonly createClient: MysqlClientFactory;
  readonly connectionConfig: Record<string, unknown>;
  readonly secret: string | null;
}

export function mysqlTableMetadata(deps: MysqlTableMetadataDeps): TableMetadataIo {
  return {
    kind: 'mysql',
    inspectTable: async (target, signal, reads) => {
      const qualified = qualifiedMysqlTable(target);
      if (signal.aborted) throw new DatasetIoError('cancelled', 'Get metadata aborted');
      const conn = mysqlConnectionConfigSchema.safeParse(deps.connectionConfig);
      const timeoutMs = mysqlStatementTimeoutMsOf(conn.success ? conn.data : {});
      const client = await openMysqlSession(
        deps.createClient,
        deps.connectionConfig,
        deps.secret,
        'cannot reach the mysql server to read the table',
      );
      try {
        await client.query('START TRANSACTION READ ONLY', timeoutMs);
        let described;
        try {
          described = await client.query(`SHOW COLUMNS FROM ${qualified}`, timeoutMs);
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code;
          if (typeof code === 'string' && NOT_THERE.has(code)) return null;
          if (typeof code === 'string' && NOT_READABLE.has(code)) {
            throw new DatasetIoError(
              'permanent',
              `the connection's user cannot read the table '${tableRef(target)}'`,
            );
          }
          throw err;
        }
        const columns: TableColumn[] = described.rows.map((row) => ({
          name: String(row['Field']),
          type: typeof row['Type'] === 'string' ? row['Type'] : '',
        }));
        if (signal.aborted) throw new DatasetIoError('cancelled', 'Get metadata aborted');
        if (!reads.rowCount && !reads.anyRow) return { columns, rowCount: undefined };
        if (reads.rowCount) {
          const counted = await client.query(`SELECT COUNT(*) AS n FROM ${qualified}`, timeoutMs);
          return { columns, rowCount: counted.rows[0]?.['n'] };
        }
        const probed = await client.query(
          `SELECT EXISTS (SELECT 1 FROM ${qualified}) AS found`,
          timeoutMs,
        );
        const found = probed.rows[0]?.['found'];
        return { columns, rowCount: undefined, hasRow: found === 1 || found === '1' };
      } catch (err) {
        if (err instanceof DatasetIoError) throw err;
        throw mysqlReadFailure(err, 'the table could not be read', deps.secret);
      } finally {
        // Closing ends the read-only transaction; there is nothing to undo.
        try {
          await client.end();
        } catch {
          // A close that fails must never replace the outcome being unwound.
        }
      }
    },
  };
}
