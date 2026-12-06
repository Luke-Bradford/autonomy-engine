import { z } from 'zod';
import { optionTitles, presented, singleLine } from '../schemas/field-presentation.js';
import { MAX_RETRY_INTERVAL_SECONDS } from '../schemas/pipeline.js';
import { counted } from './counted.js';
import { formatZodIssues } from '../schemas/zod-issues.js';
import {
  CONNECTION_KIND_LABELS,
  ConnectionKindSchema,
  type ConnectionKind,
} from '../schemas/connection.js';
import { AGENT_TASK_ACTIVITY_TYPE, LLM_CALL_ACTIVITY_TYPE } from './types.js';

/**
 * #1087 (U13b) — the CONNECTION-level (non-secret) `config` shape for every
 * `ConnectionKind`. This is the SINGLE SOURCE OF TRUTH for what keys a
 * connection of each kind carries, read by TWO independent sites that would
 * otherwise drift: the server connector adapters (`connectors/*.ts`, whose
 * `configSchema` re-parses `config` at DISPATCH) and the Manage › Connections
 * form (`web/src/pages/ConnectionsPage.tsx`, which derives its per-kind
 * controls from these schemas rather than showing one raw JSON textarea).
 *
 * This is the same shared→server consolidation `fs-activity-config.ts` (#578)
 * did for the `file_*` ACTIVITY shapes, for the same reason: before it, each
 * schema was a module-private `const` in one adapter and the web knew nothing
 * about any of them.
 *
 * These are byte-identical to the shapes they replaced — a pure consolidation,
 * no validation-behaviour change — so `CATALOG_VERSION` is deliberately NOT
 * bumped, even though `schemas/version.ts` records earlier bumps (19, 20) for
 * genuine `agent_cli` config SHAPE changes.
 *
 * ONE deliberate exception, and it is the only place server and shared differ:
 * an `fs` root must be ABSOLUTE, which is `node:path`'s platform-aware
 * `isAbsolute` and cannot live in a browser-safe package. So this file owns the
 * fs SHAPE and `connectors/fs.ts` re-applies that one check by refining
 * `fsConnectionConfigSchema.shape.roots` — see the note there. The check is
 * invisible to the form either way: a `.refine()` is a CHECK, not a wrapper, so
 * it does not change how `deriveConfigFields` classifies the field.
 */

/** Default per-request timeout (ms) for an LLM call — bounds a hung provider. */
export const DEFAULT_LLM_TIMEOUT_MS = 120_000;

/*
 * #1712 — the defaults the server applies when a connection leaves a field
 * absent. They live here so each field's note is built from the same number the
 * adapter uses; the server imports them rather than spelling its own.
 */

/** Default per-request timeout (ms) for an HTTP call — bounds a hung endpoint. */
export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

/** Default read size cap (bytes) — bounds a huge file from OOM-ing a worker. */
export const DEFAULT_MAX_READ_BYTES = 10 * 1024 * 1024;

/**
 * Default `file_list` entry cap — bounds a pathological directory (millions of
 * entries) from producing an unbounded `entries` output / OOM-ing a worker.
 */
export const DEFAULT_MAX_LIST_ENTRIES = 10_000;

/**
 * The longest delay a Node timer honours: `setTimeout`, and `AbortSignal.timeout`
 * with it, treats anything above as 1 ms and fires at once (#1799). Every `…Ms`
 * timeout below is capped at it, so none can fail each call the moment it starts.
 */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** A timeout in ms: a positive integer a Node timer can hold. */
const timeoutMsSchema = () => z.number().int().positive().max(MAX_TIMER_DELAY_MS).optional();

/** libpq's default port, applied when `config.port` is absent. */
export const DEFAULT_POSTGRES_PORT = 5432;
/** Applied when `config.connectTimeoutMs` is absent. `pg`'s own default is 0 =
 * wait forever, which would hang a dispatch on a black-holed host. */
export const DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS = 10_000;
/** Applied when `config.statementTimeoutMs` is absent, to BOTH statement timers
 * (see the server's `clientOptionsFor`). `pg`'s own defaults are `false` for
 * each — no cap at all on either side. */
export const DEFAULT_POSTGRES_STATEMENT_TIMEOUT_MS = 30_000;

/** #1406 OR15 S4a — MySQL's default port, applied when `config.port` is absent. */
export const DEFAULT_MYSQL_PORT = 3306;
/** Applied when a `mysql` connection's `connectTimeoutMs` is absent. */
export const DEFAULT_MYSQL_CONNECT_TIMEOUT_MS = 10_000;
/** Applied when a `mysql` connection's `statementTimeoutMs` is absent: the
 * client-side cap on one statement. `mysql2` sets none by default. */
export const DEFAULT_MYSQL_STATEMENT_TIMEOUT_MS = 30_000;

/** #1404 — applied when an `s3` connection's `timeoutMs` is absent: the wait
 * for a response's HEADERS. A body streams for as long as it has bytes. */
export const DEFAULT_S3_TIMEOUT_MS = 30_000;

/** #1404 S4 — the same wait, for an `azure_blob` connection. */
export const DEFAULT_AZURE_BLOB_TIMEOUT_MS = 30_000;

/** #1404 S5 — the same wait, for a `gcs` connection. */
export const DEFAULT_GCS_TIMEOUT_MS = 30_000;

/** #1404 S4f — where an `azure_blob` service principal signs in, absent `authorityHost`. */
export const DEFAULT_AZURE_AUTHORITY_HOST = 'https://login.microsoftonline.com';

/**
 * Default wall-clock bound so a hung agent never permanently holds a
 * worker-pool slot. Agent runs are long, hence generous.
 */
export const DEFAULT_AGENT_TIMEOUT_MS = 30 * 60_000;

/** Default combined stdout+stderr byte cap for a supervised process. */
export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

/** The `anthropic-version` header sent when a connection sets none. */
export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

const MIB = 1024 * 1024;

/** "Defaults to N." with N in a readable unit when it has one: 30000 ms reads
 * "(30 seconds)", 10485760 bytes "(10 MiB)". */
function defaultNote(value: number, unit?: 'ms' | 'bytes'): string {
  let readable: string | undefined;
  if (unit === 'ms' && value % 60_000 === 0) readable = counted(value / 60_000, 'minute');
  else if (unit === 'ms' && value % 1000 === 0) readable = counted(value / 1000, 'second');
  else if (unit === 'bytes' && value % MIB === 0) readable = `${String(value / MIB)} MiB`;
  return `Defaults to ${String(value)}${readable === undefined ? '' : ` (${readable})`}.`;
}

/** The non-secret Connection config common to every LLM adapter. */
export const llmConnectionConfigSchema = z.object({
  /** Provider base URL override (self-hosted / gateway / local). */
  baseUrl: presented(singleLine(z.string()).optional(), {
    title: 'Base URL',
  }),
  /** Default model, used when the node's activity config sets none. */
  model: presented(singleLine(z.string()).optional(), {
    title: 'Default model',
  }),
  /** Per-request timeout in ms (whole exchange). Defaults to `DEFAULT_LLM_TIMEOUT_MS`. */
  timeoutMs: presented(timeoutMsSchema(), {
    title: 'Timeout',
    unit: 'ms',
    description: defaultNote(DEFAULT_LLM_TIMEOUT_MS, 'ms'),
  }),
});

/** `anthropic_api`: the LLM shape plus the API version header. */
export const anthropicConnectionConfigSchema = llmConnectionConfigSchema.extend({
  /** The `anthropic-version` header value. Defaults to `DEFAULT_ANTHROPIC_VERSION`. */
  anthropicVersion: presented(singleLine(z.string()).optional(), {
    title: 'API version',
    description: `The anthropic-version header. Defaults to ${DEFAULT_ANTHROPIC_VERSION}.`,
  }),
});

/** The Connection-level (non-secret) config for an `http` connection. */
export const httpConnectionConfigSchema = z.object({
  baseUrl: presented(singleLine(z.string()).optional(), {
    title: 'Base URL',
  }),
  headers: presented(z.record(z.string(), z.string()).optional(), {
    title: 'Default headers',
  }),
  /** Per-request timeout in ms (whole exchange). Defaults to `DEFAULT_HTTP_TIMEOUT_MS`. */
  timeoutMs: presented(timeoutMsSchema(), {
    title: 'Timeout',
    unit: 'ms',
    description: defaultNote(DEFAULT_HTTP_TIMEOUT_MS, 'ms'),
  }),
});

/**
 * The Connection-level (non-secret) config for an `fs` connection.
 *
 * `roots` carries its `.min(1)` here; the ABSOLUTE-path check on each element
 * lives in `connectors/fs.ts` (see this module's docblock) — a relative root
 * would resolve against the server's cwd (ambiguous + a traversal risk), so it
 * is a config error, but only the server can spell that check portably.
 */
export const fsConnectionConfigSchema = z.object({
  roots: presented(
    z.array(z.string().min(1)).min(1, 'an fs connection needs at least one allowed root'),
    {
      title: 'Allowed folders',
      description: 'Absolute paths. Every file step is confined to these folders.',
    },
  ),
  /** Per-read size cap in bytes. Defaults to `DEFAULT_MAX_READ_BYTES`. */
  maxBytes: presented(z.number().int().positive().optional(), {
    title: 'Largest file read',
    unit: 'bytes',
    description: defaultNote(DEFAULT_MAX_READ_BYTES, 'bytes'),
  }),
  /** Per-`file_list` entry cap. Defaults to `DEFAULT_MAX_LIST_ENTRIES`. */
  maxEntries: presented(z.number().int().positive().optional(), {
    title: 'Most entries listed',
    description: `The cap on one directory listing. ${defaultNote(DEFAULT_MAX_LIST_ENTRIES)}`,
  }),
  /**
   * #1600 OR41 C1a — whether Copy (files as-is) may write into this store, and
   * delete or move its files after a copy. Absent = it may not: a permission
   * is withheld until someone grants it, sqlite's rule. The older file_*
   * activities do not read it (they keep the behaviour their saved versions
   * ran with, catalogue §8); every write path the catalogue adds does.
   */
  writable: presented(z.boolean().optional(), {
    title: 'Allow writes',
    description:
      'Lets Copy (files as-is) write files here and delete or move them after a copy, and lets Delete remove files. Unticked, it only reads. The older file activities (Write, Copy, Move and Delete file) do not check it yet.',
  }),
});

/**
 * #1119 M4 — the Connection-level (non-secret) config for a `sqlite` STORE
 * connection (data-movement spec §2.6).
 *
 * `roots` is here, and §2.6's terse key list ("`path`, `readonly`") is not an
 * argument against it: the same row says the path is "confined by the same
 * `roots` allowlist model as `fs` — a SQLite file is a file, and an unconfined
 * path is the same traversal risk". `roots` IS that model. Reusing the key name
 * `fs` already uses is deliberate — the connections form carries same-named
 * fields across a kind change, so retyping an `fs` connection as `sqlite` keeps
 * the allowlist it was already confined to.
 *
 * `writable` rather than `readonly`, and the inversion is load-bearing on TWO
 * counts:
 *   - **It renders truthfully.** The authoring form seeds an absent boolean as
 *     `false` and omits the key when the box is unchecked (`configForm.ts`), so
 *     a `readonly` key defaulting `true` would display an UNCHECKED "readonly"
 *     box on a connection that genuinely is read-only — the form would state
 *     the opposite of the fact.
 *   - **It fails closed.** Absent means "not writable", so a store nobody
 *     declared writable cannot be written. That withholds a permission rather
 *     than manufacturing a fact — the same polarity `parameters: []` takes, and
 *     the opposite of the `.default([])` that #473 turned into data loss.
 *
 * It has NO effect on reading: the M4 reader opens read-only unconditionally
 * (there is no reason for a source scan to hold a write lock). `writable` is
 * what M5's copy SINK will consult before it opens the same file for writing.
 */
export const sqliteConnectionConfigSchema = z.object({
  roots: presented(
    z.array(z.string().min(1)).min(1, 'a sqlite connection needs at least one allowed root'),
    {
      title: 'Allowed folders',
      description: 'Absolute paths. The database file must sit inside one of them.',
    },
  ),
  /** The database file, confined to `roots` at dispatch by the SAME extracted
   * `resolveWithinRoots` guard the `fs` connector uses — not a second copy. */
  path: presented(singleLine(z.string()).min(1), {
    title: 'Database file',
    description: 'The SQLite file, inside one of the allowed folders.',
  }),
  /** Whether this store may be used as a copy SINK (M5). Absent = read-only. */
  writable: presented(z.boolean().optional(), {
    title: 'Allow writes',
    description:
      'Lets a Copy write rows here and run its Pre-copy script, which may be any SQL its statement allow-list admits. Unticked, it only reads.',
  }),
});

/**
 * #1189 M10 — the TLS vocabulary a `postgres` connection may ask for.
 *
 * NARROWER than libpq's six, and every omission is a decision rather than an
 * oversight, because MEASURED `pg@8.23.0` behaviour makes a faithful passthrough
 * unsafe here:
 *
 * - **`pg` ignores `sslmode` entirely on a Client options object.** Measured:
 *   `new Client({ ..., sslmode: 'require' })` connects in PLAINTEXT and reports
 *   success. `sslmode` is only ever interpreted by `pg-connection-string`, from a
 *   URL. So an operator who asks for TLS and gets none would be told the
 *   connection is fine — the exact fail-open polarity this codebase refuses. The
 *   adapter therefore maps this enum to `ssl` by hand and NEVER forwards the
 *   string.
 * - **`prefer` is omitted.** It means "TLS if the server offers it, plaintext
 *   otherwise", i.e. a silent downgrade an attacker can force by answering "no
 *   SSL here". A setting whose failure mode is invisible plaintext is not a
 *   setting this schema should be able to express.
 * - **`verify-ca` is omitted, and that is a SPEC GAP, not a preference.** §2.6's
 *   key list has no `sslRootCert`, so there is nowhere to put a private CA; a
 *   system-trust-only `verify-ca` would differ from `verify-full` by dropping
 *   hostname verification, which is strictly worse for no gain. Wanting a private
 *   CA means §2.6 owes the key first.
 *
 * There is NO DEFAULT, deliberately. #473's lesson is the general rule — an
 * absent fact must never be manufactured as a benign one — and it bites hardest
 * on a transport-security setting, where both candidate defaults are wrong:
 * `pg`'s own default is `ssl: false` (measured, `lib/defaults.js`), so silence
 * would mean plaintext, and defaulting to `verify-full` would make every local
 * dev server fail with a TLS error that names nothing the operator set. The
 * operator states it.
 */
export const PostgresSslModeSchema = z.enum(['disable', 'require', 'verify-full']);
export type PostgresSslMode = z.infer<typeof PostgresSslModeSchema>;

/**
 * #1189 M10 slice 1 (data-movement spec §2.6) — the Connection-level (non-secret)
 * config for a `postgres` STORE connection. The password is NOT here: it is
 * `Connection.secretRef`, decrypted at dispatch into a side-channel argument
 * (§8), and `postgres` joins `SECRET_REQUIRING_CONNECTION_KINDS` so a connection
 * without one is refused before it is ever dispatched.
 *
 * EVERY IDENTITY FIELD IS REQUIRED, and that is a security property rather than
 * strictness for its own sake. Measured on `pg@8.23.0`: when a Client option is
 * `undefined` OR an empty string, `pg` falls back to the AMBIENT ENVIRONMENT —
 * `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, and `PGPASSWORD`. A connection
 * missing `host` therefore does not fail; it connects to whatever the server
 * process happens to have in its environment, which is both nondeterministic
 * across machines and, for the password, a credential the operator never bound.
 * Requiring them here is the first of two guards; the adapter re-checks at
 * dispatch, because `connectionConfigAdvisory` is advisory and
 * `routes/connections.ts` runs no per-kind validation.
 */
export const postgresConnectionConfigSchema = z.object({
  host: presented(singleLine(z.string()).min(1, 'a postgres connection needs a host'), {
    title: 'Host',
  }),
  port: presented(z.number().int().min(1).max(65535).optional(), {
    title: 'Port',
    description: defaultNote(DEFAULT_POSTGRES_PORT),
  }),
  database: presented(singleLine(z.string()).min(1, 'a postgres connection needs a database'), {
    title: 'Database',
  }),
  user: presented(singleLine(z.string()).min(1, 'a postgres connection needs a user'), {
    title: 'User',
  }),
  /** Required — see `PostgresSslModeSchema` on why there is no default. */
  sslmode: presented(PostgresSslModeSchema, {
    title: 'TLS mode',
    description: 'Disable sends in plaintext; Verify full checks the certificate and host name.',
    options: optionTitles(PostgresSslModeSchema, {
      disable: 'Disable',
      require: 'Require',
      'verify-full': 'Verify full',
    }),
  }),
  /** How long to wait for the CONNECTION itself (`connectionTimeoutMillis`). */
  connectTimeoutMs: presented(timeoutMsSchema(), {
    title: 'Connect timeout',
    unit: 'ms',
    description: defaultNote(DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS, 'ms'),
  }),
  /** Server-side `statement_timeout`, in ms — the cap on one statement, and a
   * different timer from the connect budget above. */
  statementTimeoutMs: presented(timeoutMsSchema(), {
    title: 'Statement timeout',
    unit: 'ms',
    description: defaultNote(DEFAULT_POSTGRES_STATEMENT_TIMEOUT_MS, 'ms'),
  }),
  /**
   * #1196 M10 slice 3a — whether this store may be used as a copy SINK.
   * Absent = read-only, exactly as `sqlite`'s does, and for the same two
   * reasons its docblock above sets out: it renders truthfully in a form that
   * omits an unchecked optional boolean, and it fails CLOSED, withholding a
   * permission rather than manufacturing one.
   *
   * Spelled identically to `sqlite`'s on purpose. The connections form carries
   * same-named fields across a kind change, and "may this store be written to"
   * is one question whichever store is answering it — a `postgres`-specific
   * spelling would make retyping a connection silently drop the permission.
   *
   * It has NO effect on reading: slice 2's reader opens `BEGIN READ ONLY`
   * unconditionally, because a source scan has no reason to hold a write lock.
   */
  writable: presented(z.boolean().optional(), {
    title: 'Allow writes',
    description:
      'Lets a Copy write rows here and run its Pre-copy script, which may be any SQL its statement allow-list admits. Unticked, it only reads.',
  }),
});

/**
 * #1406 OR15 S4a — the Connection-level (non-secret) config for a `mysql`
 * STORE connection. The password is the connection secret, as `postgres`'s is.
 *
 * The field names are `postgres`'s on purpose: the connections form carries
 * same-named fields across a kind change, and host, database, user, TLS mode,
 * and the two timeouts are the same questions for either server. `sslmode` takes the same three values, which MySQL calls
 * DISABLED, REQUIRED and VERIFY_IDENTITY.
 *
 * Every identity field is required. `mysql2` does not read the environment the
 * way `pg` does, but a connection that names no host would still go to
 * `localhost`, which the operator never chose.
 */
export const mysqlConnectionConfigSchema = z.object({
  host: presented(singleLine(z.string()).min(1, 'a mysql connection needs a host'), {
    title: 'Host',
  }),
  port: presented(z.number().int().min(1).max(65535).optional(), {
    title: 'Port',
    description: defaultNote(DEFAULT_MYSQL_PORT),
  }),
  database: presented(singleLine(z.string()).min(1, 'a mysql connection needs a database'), {
    title: 'Database',
  }),
  user: presented(singleLine(z.string()).min(1, 'a mysql connection needs a user'), {
    title: 'User',
  }),
  sslmode: presented(PostgresSslModeSchema, {
    title: 'TLS mode',
    description: 'Disable sends in plaintext; Verify full checks the certificate and host name.',
    options: optionTitles(PostgresSslModeSchema, {
      disable: 'Disable',
      require: 'Require',
      'verify-full': 'Verify full',
    }),
  }),
  connectTimeoutMs: presented(timeoutMsSchema(), {
    title: 'Connect timeout',
    unit: 'ms',
    description: defaultNote(DEFAULT_MYSQL_CONNECT_TIMEOUT_MS, 'ms'),
  }),
  statementTimeoutMs: presented(timeoutMsSchema(), {
    title: 'Statement timeout',
    unit: 'ms',
    description: defaultNote(DEFAULT_MYSQL_STATEMENT_TIMEOUT_MS, 'ms'),
  }),
  /** #1406 OR15 S4c — whether this store may be a copy SINK. Absent = read-only. */
  writable: presented(z.boolean().optional(), {
    title: 'Allow writes',
    description: 'Lets a Copy write rows into its tables. Unticked, it only reads.',
  }),
});

/**
 * #1404 — a remote store's folder prefix: its ROOT, refused when it could climb
 * out of itself. `s3` and `azure_blob` share it, and the server re-checks every
 * joined key (`connectors/object-key.ts`).
 */
const objectPrefixSchema = () =>
  singleLine(z.string())
    .refine((p) => !p.startsWith('/'), 'prefix must not start with /')
    .refine((p) => !p.includes('\\'), 'prefix must not contain a backslash')
    .refine((p) => !p.split('/').includes('..'), 'prefix must not contain ..')
    .optional();

/** #1404 — an endpoint override: an http(s) URL with no query or fragment. */
const endpointUrlSchema = () =>
  singleLine(z.string())
    .regex(/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/i, 'endpoint must be an http:// or https:// URL')
    .optional();

/**
 * #1404 OR13 S1 — the Connection-level (non-secret) config for an `s3` store.
 * The SECRET access key is the connection's secret (`secretRef`), never here.
 *
 * `prefix` is this store's ROOT: every object key a dataset names is the prefix
 * plus the dataset's path, so a connection scoped to `team-a/` cannot read
 * `team-b/`. It is refused here when it could climb out of itself, and the
 * server re-checks every joined key (`connectors/s3-client.ts`).
 *
 * `endpoint` is for an S3-COMPATIBLE store (MinIO, Cloudflare R2 and the like).
 * Absent, requests go to AWS in `region`. With an endpoint, requests are
 * path-style (`<endpoint>/<bucket>/<key>`) unless `forcePathStyle` is `false`,
 * because that is what such stores answer to.
 */
export const s3ConnectionConfigSchema = z.object({
  region: presented(singleLine(z.string()).min(1, 'an s3 connection needs a region'), {
    title: 'Region',
    description: 'For example us-east-1. An S3-compatible store usually accepts us-east-1.',
  }),
  bucket: presented(singleLine(z.string()).min(1, 'an s3 connection needs a bucket'), {
    title: 'Bucket',
  }),
  prefix: presented(objectPrefixSchema(), {
    title: 'Folder prefix',
    description:
      'Every path is read under this prefix, for example team-a/. Empty means the whole bucket.',
  }),
  endpoint: presented(endpointUrlSchema(), {
    title: 'Endpoint',
    description: 'Only for an S3-compatible store such as MinIO. Empty means AWS.',
  }),
  forcePathStyle: presented(z.boolean().optional(), {
    title: 'Path-style addresses',
    description: 'Defaults to on with an endpoint and off for AWS.',
  }),
  accessKeyId: presented(singleLine(z.string()).min(1, 'an s3 connection needs an access key id'), {
    title: 'Access key ID',
    description: 'The secret access key is the connection secret.',
  }),
  /** Whether a Copy may write objects here (S3a). Absent = read-only. */
  writable: presented(z.boolean().optional(), {
    title: 'Allow writes',
    description: 'Lets a Copy write files here. Unticked, it only reads.',
  }),
  /** The wait for each response's headers. */
  timeoutMs: presented(timeoutMsSchema(), {
    title: 'Timeout',
    unit: 'ms',
    description: defaultNote(DEFAULT_S3_TIMEOUT_MS, 'ms'),
  }),
});

/**
 * #1404 S4 — how an `azure_blob` connection's secret signs its requests. S4f:
 * `service_principal` signs in to Microsoft Entra ID with a client secret.
 */
export const AzureBlobAuthSchema = z.enum(['shared_key', 'sas', 'service_principal']);
export type AzureBlobAuth = z.infer<typeof AzureBlobAuthSchema>;

/**
 * #1404 OR13 S4 — the Connection-level (non-secret) config for an `azure_blob`
 * store: one container in one storage account. The SECRET is the account key
 * (`auth: 'shared_key'`, the default), a SAS token (`auth: 'sas'`), or a
 * service principal's client secret (`auth: 'service_principal'`, S4f, which
 * also needs `tenantId` and `clientId`), never here.
 *
 * `prefix` is this store's ROOT, as it is for `s3`. An ADLS Gen2 account is
 * read through the same Blob endpoint, where its directories are `/` in a name.
 *
 * `endpoint` is the Blob service URL, for the Azurite emulator or a private
 * endpoint, account included (`http://127.0.0.1:10000/devstoreaccount1`).
 * Absent, requests go to `https://<account>.blob.core.windows.net`.
 */
export const azureBlobConnectionConfigSchema = z
  .object({
    account: presented(
      singleLine(z.string()).regex(
        /^[a-z0-9]{3,24}$/,
        'an azure_blob account is 3 to 24 lower-case letters and digits',
      ),
      { title: 'Storage account' },
    ),
    container: presented(
      singleLine(z.string()).regex(
        /^(?=.{3,63}$)[a-z0-9]+(-[a-z0-9]+)*$/,
        'an azure_blob container is 3 to 63 lower-case letters, digits and single hyphens',
      ),
      { title: 'Container' },
    ),
    prefix: presented(objectPrefixSchema(), {
      title: 'Folder prefix',
      description:
        'Every path is read under this prefix, for example team-a/. Empty means the whole container.',
    }),
    endpoint: presented(endpointUrlSchema(), {
      title: 'Endpoint',
      description:
        'Only for the Azurite emulator or a private endpoint, with the account in the path. Empty means Azure.',
    }),
    auth: presented(AzureBlobAuthSchema.optional(), {
      title: 'Authentication',
      description: 'What the connection secret is. Defaults to the account key.',
      options: optionTitles(AzureBlobAuthSchema, {
        shared_key: 'Account key',
        sas: 'SAS token',
        service_principal: 'Service principal',
      }),
    }),
    /** S4f — the Entra ID tenant a service principal signs in to: a GUID or a domain. */
    tenantId: presented(
      singleLine(z.string())
        .regex(
          /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/,
          'a tenant is its GUID or its domain, such as contoso.onmicrosoft.com',
        )
        .optional(),
      { title: 'Tenant ID', description: 'Only for a service principal.' },
    ),
    /** S4f — the service principal's application (client) ID. */
    clientId: presented(
      singleLine(z.string())
        .regex(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
          'a client ID is a GUID',
        )
        .optional(),
      { title: 'Client ID', description: 'Only for a service principal: its application ID.' },
    ),
    /** S4f — where a service principal signs in; absent, Azure's public cloud. */
    authorityHost: presented(endpointUrlSchema(), {
      title: 'Sign-in endpoint',
      description: `Only for a national cloud or a test server. Empty means ${DEFAULT_AZURE_AUTHORITY_HOST}.`,
    }),
    /** Whether a Copy may write blobs here (S4b). Absent = read-only. */
    writable: presented(z.boolean().optional(), {
      title: 'Allow writes',
      description: 'Lets a Copy write files here. Unticked, it only reads.',
    }),
    /** The wait for each response's headers. */
    timeoutMs: presented(timeoutMsSchema(), {
      title: 'Timeout',
      unit: 'ms',
      description: defaultNote(DEFAULT_AZURE_BLOB_TIMEOUT_MS, 'ms'),
    }),
  })
  .superRefine((config, ctx) => {
    if (config.auth !== 'service_principal') return;
    for (const key of ['tenantId', 'clientId'] as const) {
      if (config[key] === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `a service principal needs its ${key === 'tenantId' ? 'tenant' : 'client'} ID`,
        });
      }
    }
  });

/**
 * #1404 OR13 S5 — the Connection-level (non-secret) config for a `gcs` store:
 * one Google Cloud Storage bucket. The SECRET is a service account's JSON key
 * file, whole, never here: its private key signs the sign-in, and its
 * `client_email` and `token_uri` say who signs in and where.
 *
 * `prefix` is this store's ROOT, as it is for `s3`. `endpoint` is the storage
 * API's base URL, for an emulator or a private endpoint; absent, requests go to
 * `https://storage.googleapis.com`.
 */
export const gcsConnectionConfigSchema = z.object({
  bucket: presented(
    singleLine(z.string())
      .regex(
        /^(?=.{3,222}$)[a-z0-9][a-z0-9._-]*[a-z0-9]$/,
        'a gcs bucket is 3 to 222 lower-case letters, digits, dots, hyphens and underscores, starting and ending with a letter or digit',
      )
      .refine(
        (b) => b.split('.').every((part) => part.length <= 63),
        'each dot-separated part of a gcs bucket is at most 63 characters',
      ),
    { title: 'Bucket' },
  ),
  prefix: presented(objectPrefixSchema(), {
    title: 'Folder prefix',
    description:
      'Every path is read under this prefix, for example team-a/. Empty means the whole bucket.',
  }),
  endpoint: presented(endpointUrlSchema(), {
    title: 'Endpoint',
    description: 'Only for an emulator or a private endpoint. Empty means Google Cloud.',
  }),
  /** Whether a later slice's writers may write here. Absent = read-only. */
  writable: presented(z.boolean().optional(), {
    title: 'Allow writes',
    description: 'Not used yet: a gcs connection only reads.',
  }),
  /** The wait for each response's headers. */
  timeoutMs: presented(timeoutMsSchema(), {
    title: 'Timeout',
    unit: 'ms',
    description: defaultNote(DEFAULT_GCS_TIMEOUT_MS, 'ms'),
  }),
});

/** True iff `pattern` compiles as a `RegExp` (a boundary guard so a malformed
 * `quota.exhaustionPattern` is refused at config-save, never thrown at emit). */
function isCompilableRegex(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

/** The activity types an agent-CLI quota classifier may be scoped to (#799). */
export const quotaActivityTypeSchema = z.enum([LLM_CALL_ACTIVITY_TYPE, AGENT_TASK_ACTIVITY_TYPE]);

/**
 * The `agent_cli` (subscription CLI) connection config.
 *
 * `MAX_RETRY_AFTER_SECONDS` was the server-side alias this schema used to read;
 * it is `MAX_RETRY_INTERVAL_SECONDS` (`schemas/pipeline.ts`), imported directly
 * here so shared never depends on a server re-export.
 */
export const agentConnectionConfigSchema = z.object({
  /** The executable to run (e.g. `claude`, `codex`). */
  command: presented(singleLine(z.string()).min(1), {
    title: 'Command',
  }),
  /** Static leading args; the `task` is appended as the final argv element. */
  args: presented(z.array(z.string()).optional(), {
    title: 'Arguments',
    description: "Passed before the step's task, which always goes last.",
  }),
  /** Non-secret environment for the child. */
  env: presented(z.record(z.string(), z.string()).optional(), {
    title: 'Environment',
    description: 'Non-secret variables for the program.',
  }),
  /** The env var NAME the resolved secret is injected into (never in argv). */
  secretEnv: presented(singleLine(z.string()).optional(), {
    title: 'Secret variable',
    description: 'The environment variable the secret is passed in. Never put on the command line.',
  }),
  /** Default working directory; the activity `cwd` overrides it. */
  cwd: presented(singleLine(z.string()).optional(), {
    title: 'Working folder',
    description: "A step's own folder overrides it.",
  }),
  /**
   * #2 L14b — the default model this CLI connection reports for any metered
   * invocation (node `config.model` < this < the `cli` fallback). An `agent_task`
   * has no node-level leg — `agentTaskConfigSchema` declares no `model` — so for
   * that shape this IS the label (#797). Purely a metering LABEL:
   * an `unpriced` subscription call has no price to resolve, and the operator
   * configures any real `--model` flag statically via `args`; this only names
   * the model for observability/audit.
   */
  model: presented(singleLine(z.string()).optional(), {
    title: 'Model label',
    description: 'Names the model in usage records. Set a real --model in Arguments.',
  }),
  /** Hard wall-clock timeout (ms). Exceeding it tree-kills the process. */
  timeoutMs: presented(timeoutMsSchema(), {
    title: 'Timeout',
    unit: 'ms',
    description: defaultNote(DEFAULT_AGENT_TIMEOUT_MS, 'ms'),
  }),
  /** Combined stdout+stderr byte cap before output is truncated. */
  maxOutputBytes: presented(z.number().int().positive().optional(), {
    title: 'Output limit',
    unit: 'bytes',
    description: `Stdout and stderr combined. ${defaultNote(DEFAULT_MAX_OUTPUT_BYTES, 'bytes')}`,
  }),
  /**
   * #830 — the CLI's STDOUT FORMAT, a fact about the command the operator
   * configured (studio never injects `--output-format`/`--json`; `args` is theirs).
   * ABSENT = `text` = stdout is the agent's answer verbatim, exactly as before.
   *
   * `json-lines` declares a JSON-per-line protocol and names WHERE the answer
   * lives: `answer.type` is the top-level `type` of the envelope that carries it
   * and `answer.path` the keys down to the string (claude stream-json:
   * `{type:'result', path:['result']}`; codex --json: `{type:'item.completed',
   * path:['item','text']}`). Under it an `agent_task`'s `outputs.output` is that
   * answer text (matching envelopes joined by a newline; none = empty) instead of
   * the raw JSONL, and the sentinel-fenced structured mode reads the fence from
   * that decoded text — in the raw stream it is JSON-escaped inside an envelope
   * and can't be found. The raw stream still feeds the live log, the telemetry
   * hash and the quota diagnostic.
   *
   * Additive and opt-in: nothing changes for a connection that omits it. It does
   * NOT replace `quota.matchSource` — a Connection row is unversioned and that
   * schema is strict, so retiring it would break saved connections.
   */
  outputFormat: presented(
    z
      .discriminatedUnion('format', [
        z.object({ format: z.literal('text') }).strict(),
        z
          .object({
            format: z.literal('json-lines'),
            answer: z
              .object({
                type: z.string().min(1).max(200),
                path: z.array(z.string().min(1).max(200)).min(1).max(8),
              })
              .strict(),
          })
          .strict(),
      ])
      .optional(),
    {
      title: 'Output format',
      description: 'How to read the answer out of a CLI that prints JSON lines.',
    },
  ),
  /**
   * #2 L14c — the subscription/quota reset-window hint. A subscription CLI's
   * usage quota resets on a rolling window; when a non-zero-exit's combined
   * stderr+stdout matches `exhaustionPattern`, the failure is a THROTTLE (quota
   * exhausted), NOT a permanent error. The adapter then emits `rate_limit`
   * (→ engine transient + `code:'rate_limit'`) carrying `resetWindowSeconds` as
   * the L7 `retryAfterSeconds`, so the EXISTING retry-alarm path arms a retry at
   * reset time instead of hot-looping a doomed subprocess — the reset window IS
   * the alarm's `dueAt`. Both fields required when present; a per-CLI hint because
   * exhaustion output is not standardised across CLIs (claude/codex differ).
   *
   * Applies to BOTH invocation shapes since #799 — `llm_call` and `agent_task`
   * alike. That is also what makes either shape able to ARM the persisted
   * per-connection window the admission gate reads.
   *
   * `resetWindowSeconds` is capped at the engine retry-alarm ceiling
   * (`MAX_RETRY_INTERVAL_SECONDS`, 24h): the L7 alarm cannot schedule further out, so
   * a > 24h window (e.g. a weekly quota) is REFUSED here at save-time rather than
   * silently clamped down (a clamp would fire the retry while still exhausted).
   * The persisted per-connection window + admission gate (#609) HAS since shipped
   * (`executor.ts`, the L14c pre-flight), so a > 24h window is no longer blocked
   * on a missing MECHANISM. It is blocked on TWO caps, and lifting this one alone
   * would not do it: the window reaches the persister solely via
   * `node.failed.retryAfterSeconds`, which the durable event schema caps at the
   * same 24h — the SAME `MAX_RETRY_INTERVAL_SECONDS` this cap reads, which is
   * why lifting one does nothing. (Before #1087 this file read the server-side
   * `MAX_RETRY_AFTER_SECONDS` alias; the two were always one constant.) Raising
   * only this one mints an event that fails validation at append. A weekly quota
   * needs a window carried independently of the L7 retry hint.
   */
  quota: presented(
    z
      .object({
        /**
         * A regular expression (compiled with `new RegExp`, no implicit flags)
         * tested against the combined stderr+stdout of a non-zero exit. Validated
         * compilable at the boundary so the runtime match never throws. Matching is
         * CASE-SENSITIVE (no flags): bake any case-insensitivity into the pattern
         * itself (e.g. `[Uu]sage limit`) rather than relying on a flag.
         */
        exhaustionPattern: singleLine(z.string()).min(1).refine(isCompilableRegex, {
          message: 'exhaustionPattern must be a valid regular expression',
        }),
        /** Conservative reset window (whole seconds) to wait before a retry. */
        resetWindowSeconds: z.number().int().positive().max(MAX_RETRY_INTERVAL_SECONDS),
        /**
         * #816 — which INVOCATION SHAPES `exhaustionPattern` is classified on.
         * ABSENT = both, i.e. exactly the #799 behaviour, so this field changes
         * nothing on upgrade.
         *
         * It exists because the opt-in was per-CONNECTION and the two shapes carry
         * very different risk. On `llm_call` the matched stdout is a single
         * completion; on `agent_task` it is the agent's own transcript, so a
         * session that merely DISCUSSES a usage limit can trip the pattern — and
         * the resulting `rate_limit` both fails the node and arms a
         * CONNECTION-WIDE admission window. Before this field, the only way to
         * stop that was to unset `quota` entirely, which also disarmed the shape
         * the operator actually wanted classified.
         *
         * SCOPE, not immunity: this governs which shape may PRODUCE a quota
         * verdict, never which dispatches the resulting window GATES. The
         * executor's admission gate keys on the CONNECTION (`executor.ts`), so a
         * shape scoped out here is still refused dispatch while a window armed by
         * the other shape is live. That is deliberate and it is the fail-safe
         * reading: the window states that the underlying subscription account is
         * exhausted, which is true for every shape spending it — scoping only
         * declares which shape's output is trustworthy EVIDENCE of that.
         *
         * ABSENT = both is also the only safe DEFAULT: flipping it to `llm_call`
         * would silently re-open the #799 gap for every connection consumed solely
         * by `agent_task` nodes, which is the bug #799 existed to fix. The residue
         * of that choice, stated rather than sold as pure virtue: an existing
         * connection keeps the wide behaviour until an operator hand-edits it —
         * there is no migration and no version signal, because a Connection row is
         * mutable and unversioned (a PipelineVersion is not).
         *
         * EMPTY is REFUSED rather than honoured as "classify nothing". That reading
         * is legible, but it produces a `quota` block that looks armed and is not,
         * and the operator already has an unambiguous way to spell it: omit `quota`.
         * Note WHERE the refusal lands — this adapter `configSchema` is NOT run when
         * a Connection is saved (`routes/connections.ts` parses only the generic
         * write body); it is re-parsed at DISPATCH. So an empty array saves cleanly
         * and then fails every node bound to the connection, loudly and permanently,
         * exactly as an un-compilable `exhaustionPattern` already does. Loud-and-late
         * beats a guard that quietly does nothing, but it is late, not a save gate.
         */
        classifyActivityTypes: z
          .array(
            presented(quotaActivityTypeSchema, {
              title: 'Activity type',
              // The catalog's own activity titles; `registry.ts` imports this
              // module, so a test pins the two equal instead of an import.
              options: optionTitles(quotaActivityTypeSchema, {
                [LLM_CALL_ACTIVITY_TYPE]: 'LLM call',
                [AGENT_TASK_ACTIVITY_TYPE]: 'Agent task',
              }),
            }),
          )
          .min(1, {
            message:
              'classifyActivityTypes must name at least one activity type (omit it to mean both)',
          })
          .optional(),
        /**
         * #816 — WHICH TEXT of a non-zero exit `exhaustionPattern` is matched
         * against. ABSENT = `text` = the combined stderr+stdout, i.e. exactly the
         * #799 behaviour, so this field changes nothing on upgrade.
         *
         * THREE formats, narrowest last:
         *
         * - `text` — the whole stderr+stdout join. The default, spelled explicitly.
         * - `stderr` — stderr ONLY. The cheapest real narrowing and the one that
         *   works on the DEFAULT invocation (`claude -p`, `codex exec`), because it
         *   needs no protocol from the CLI at all. #816 listed it first; what was
         *   refuted on evidence was the stdout-TAIL cut, never the CHANNEL cut. Its
         *   cost is stated plainly: a CLI whose only refusal channel is stdout is
         *   missed, which is why it is opt-in and not the default.
         * - `json-lines` — the CLI speaks a JSON-per-line protocol on stdout
         *   (`claude --output-format stream-json`, `codex … --json`). Studio never
         *   injects that flag — the operator owns `args` — so this is an ASSERTION
         *   about a command they configured. It also has a PRECONDITION worth
         *   knowing before choosing it: unless the connection also declares
         *   `outputFormat`, `agent_task`'s success `outputs.output` is raw JSONL and
         *   the sentinel-fenced structured-output mode cannot find its fence (#830).
         *   On a plain `claude -p` connection, `stderr` is the format that applies.
         *
         * Under `json-lines` the match surface becomes: stderr IN FULL, plus, from
         * stdout, ONLY the decoded string values carried by envelopes whose
         * top-level `type` is a member of `errorEnvelopeTypes`. Agent content
         * (`assistant`/`item.*`/tool output) is excluded, which is #816's whole
         * point: on `agent_task` stdout is the agent's own transcript, so a session
         * that merely DISCUSSES a usage limit could produce a `rate_limit` verdict
         * that fails the run and arms a CONNECTION-WIDE admission window.
         *
         * This is the principle both in-repo agent adapters already follow —
         * `bin/agents/claude.sh` reads `rate_limit_event`, `bin/agents/codex.sh`
         * reads `error`/`turn.failed`/`stream_error`, and codex.sh states it
         * outright: "an error envelope is API/CLI output, never model content.
         * Agent CONTENT (item.* events) is never parsed."
         *
         * The residuals, ALL of them, stated rather than sold as pure virtue. Note
         * that every one of 2-6 fails in the EXPENSIVE direction — a real refusal
         * missed is #799's hot loop, which costs real money — so a `matchSource` is
         * a deliberate trade, not a free win:
         *
         * 1. NARROWED, NOT CLOSED. An agent that PRINTS a well-formed error
         *    envelope on raw stdout (a passthrough tool, an `echo`, a `cat` of
         *    codex.sh itself) forges one. The filter cuts the accidental mention,
         *    which is the archetype; it cannot cut a deliberate forgery.
         * 2. A stdout line that is not a declared envelope is DROPPED, so a CLI
         *    that breaks its own protocol to print a bare refusal on stdout is
         *    missed. stderr is never narrowed and is where such a break lands, and
         *    the alternative (admit unparseable lines) degrades to the old
         *    behaviour exactly on the transcripts this exists for — a truncated
         *    `maxOutputBytes` capture ends in an unparseable CHUNK OF CONTENT.
         * 3. A leaf nested deeper than `MAX_ENVELOPE_LEAF_DEPTH` is dropped.
         * 4. Only STRING leaves are matched. A refusal carried by a number or a
         *    boolean (`{"status":429}`, `"isUsingOverage":false`) is invisible, and
         *    a rule that is a CONJUNCTION over two fields is not expressible by one
         *    regex over a leaf join at all.
         * 5. Once `MAX_ENVELOPE_PARSE_CHARS` is exhausted the EARLIEST envelopes are
         *    dropped — at that point, and only there, this does degrade into the
         *    positional cut #816 refuted. Said plainly rather than papered over; the
         *    budget is sized so it bites orders of magnitude past a real stream.
         * 6. METERING follows the verdict. A refusal whose evidence this filter
         *    drops stays `kind:'permanent'`, so it is METERED (see the metering
         *    comment on `runAgentTask`), no retry fires, and the connection window
         *    is never armed — the same mislabel `classifyActivityTypes` documents.
         * 7. The top-level `type` VALUE is excluded from the matched text: it is
         *    the SELECTOR, not the evidence. Otherwise `errorEnvelopeTypes:
         *    ['rate_limit_event']` with a `rate.?limit` pattern would fire on
         *    claude's routine ALLOWED heartbeat, which carries that literal in the
         *    very field that selected it. Envelope KEYS are excluded for the same
         *    reason — only string LEAVES are matched — so a pattern sees `usage
         *    limit reached`, not `"type":"error"`, and needs no JSON escaping.
         *
         * WORKED EXAMPLE. codex: `{format:'json-lines', errorEnvelopeTypes:
         * ['error','turn.failed','stream_error']}`. There is deliberately NO claude
         * `rate_limit_event` example: `claude.sh` classifies on a CONJUNCTION —
         * `status == "rejected"` AND NOT `isUsingOverage` — and `isUsingOverage` is
         * a boolean, so residual 4 makes the second half unexpressible. A pattern
         * matching only `rejected` would classify an overage-SERVED request as
         * exhaustion. Whatever you declare, do NOT add claude's `result` type —
         * `result.result` IS the model's final message, which re-opens the hole this
         * field closes.
         *
         * SCOPED TO QUOTA MATCHING ON PURPOSE: this knob governs only which text
         * the pattern may read. How outputs are READ from the same protocol is the
         * connection-level `outputFormat` (#830).
         *
         * Applies to both shapes uniformly. A `json-lines` connection's `llm_call`
         * completion is raw JSONL rather than prose, so declaring it effectively
         * declares an agent-shaped connection — but the filter is not special-cased
         * by shape, because a per-shape carve-out is what `classifyActivityTypes`
         * already is and two overlapping scopes would be a worse contract.
         */
        matchSource: z
          .discriminatedUnion('format', [
            z.object({ format: z.literal('text') }).strict(),
            z.object({ format: z.literal('stderr') }).strict(),
            z
              .object({
                format: z.literal('json-lines'),
                // Bounded because the pre-filter walks EVERY stdout line once per
                // declared type before any budget applies, so an unbounded list (or
                // an unbounded member) is a config-authored multiplier on a 10 MB
                // transcript. The ceilings are far past any real CLI's protocol.
                errorEnvelopeTypes: z
                  .array(z.string().min(1).max(200))
                  .min(1, {
                    message:
                      'errorEnvelopeTypes must name at least one envelope type (a json-lines source with no declared error envelope can never classify)',
                  })
                  .max(32),
              })
              .strict(),
          ])
          .optional(),
      })
      .optional(),
    {
      title: 'Usage-limit detection',
      description: 'Treat matching output as a quota limit and retry once it resets.',
    },
  ),
});

/**
 * Every kind's connection-config schema, keyed by kind.
 *
 * Typed `Record<ConnectionKind, …>` on purpose: adding a kind to
 * `ConnectionKindSchema` without giving it a config schema is then a TYPE
 * ERROR, not a form that silently renders nothing for the new kind.
 */
export const CONNECTION_CONFIG_SCHEMAS: Record<ConnectionKind, z.ZodObject> = {
  anthropic_api: anthropicConnectionConfigSchema,
  openai_api: llmConnectionConfigSchema,
  ollama: llmConnectionConfigSchema,
  agent_cli: agentConnectionConfigSchema,
  http: httpConnectionConfigSchema,
  fs: fsConnectionConfigSchema,
  sqlite: sqliteConnectionConfigSchema,
  postgres: postgresConnectionConfigSchema,
  s3: s3ConnectionConfigSchema,
  azure_blob: azureBlobConnectionConfigSchema,
  gcs: gcsConnectionConfigSchema,
  mysql: mysqlConnectionConfigSchema,
};

/**
 * What each kind DOES with a connection-level secret, in the operator's words.
 *
 * Whether a secret is REQUIRED is not spelt here — that is
 * `connectionKindRequiresSecret` (`schemas/connection.ts`), the G8a readiness
 * SSOT, and this map must never restate it. What this adds is the other half
 * the form could otherwise only guess at: a kind that requires no secret is not
 * automatically a kind that IGNORES one. `agent_cli` injects it into the env var
 * named by `config.secretEnv` (`connectors/agent.ts`) and `http` sends it as an
 * `Authorization: Bearer` header (`connectors/http.ts`), so telling an operator
 * either kind has no use for a secret would be false.
 *
 * Lives beside the schemas so a change in what an adapter does with its secret
 * has ONE place to be reflected, next to the shape it is described against.
 */
export const CONNECTION_SECRET_USE: Record<ConnectionKind, string> = {
  anthropic_api: 'Sent as the `x-api-key` header on every call.',
  openai_api: 'Sent as the `Authorization: Bearer` header on every call.',
  ollama: 'Not used by this kind — a local Ollama server takes no credential.',
  agent_cli: 'Injected into the environment variable named by `secretEnv`, never into argv.',
  http: 'Sent as an `Authorization: Bearer` header, under any header the request sets itself.',
  fs: 'Not used by this kind — an fs connection is credential-less; `roots` is its guard.',
  sqlite: 'Not used by this kind — a local SQLite file takes no credential; `roots` is its guard.',
  postgres: 'The password for `user`, sent when the connection is opened. Required.',
  s3: 'The secret access key for `accessKeyId`, used to sign every request. Required.',
  azure_blob:
    'The storage account key (Account key), the SAS token without its leading ? (SAS token), or the client secret (Service principal). Required.',
  gcs: "A service account's JSON key file, whole. Its private key signs in to Google and never leaves the server. Required.",
  mysql: 'The password for `user`, sent when the connection is opened. Required.',
};

/**
 * #1119 M4 — the connection kinds whose `config.roots` is a PATH-CONFINEMENT
 * ALLOWLIST rather than ordinary settings.
 *
 * Named once because two things key off it: this module's advisory (a relative
 * root is a config error the form can say before dispatch), and
 * `CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS` below, which is what stops the
 * allowlist being rewritten by the thing it confines.
 */
export const ROOT_CONFINED_CONNECTION_KINDS: ReadonlySet<ConnectionKind> = new Set<ConnectionKind>([
  'fs',
  'sqlite',
]);

/**
 * #1119 M4 — config keys a node may NEVER override per dispatch, whatever the
 * connection's `parameters` allowlist says.
 *
 * `Connection.parameters` (#2 L13b) lets an owner declare which config keys a
 * node may set per dispatch, and the executor merges the resolved values over
 * the stored config. That is right for an ordinary operational setting such as
 * a model name. It is NOT right for a SECURITY BOUNDARY: `fs`'s adapter docblock states its own trust
 * model as "the connection `config.roots` is ADMIN-authored, server-side, never
 * pipeline-supplied", and an allowlist the confined party can rewrite is not an
 * allowlist. With `roots` overridable, a node could dispatch `roots: ['/']` and
 * confine itself to the entire filesystem; with `path` overridable, a `sqlite`
 * node could repoint the whole store.
 *
 * The hole is PRE-EXISTING for `fs` — M4 closes it rather than inheriting it,
 * because `sqlite`'s confinement rests on exactly the same field. It is an
 * exhaustive `Record`, so a kind added without a decision is a compile error;
 * `[]` is the honest answer for every kind whose config carries no boundary.
 *
 * Enforced at the MERGE (`run/executor.ts`), not only at the allowlist write
 * path, because a row authored before this rule existed could already carry one
 * of these keys — a gate that only guards new writes would not gate those.
 */
export const CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS: Record<ConnectionKind, readonly string[]> = {
  // An overridden base URL would send the API key to a server the connection's
  // owner never named. The destination is fixed wherever this kind sends a
  // decrypted credential.
  anthropic_api: ['baseUrl'],
  openai_api: ['baseUrl'],
  ollama: [],
  // The command, its environment and its working directory jointly define the
  // process that receives the secret. A node with USE of a connection must not
  // select that process or secret injection point.
  agent_cli: ['command', 'env', 'secretEnv', 'cwd'],
  http: ['baseUrl'],
  // #1600 C1a — `writable` on sqlite's argument: a permission, not a setting.
  fs: ['roots', 'writable'],
  // `writable` joins the two path keys even though NOTHING consumes it yet (the
  // M4 reader opens read-only unconditionally). It is a PERMISSION, not a
  // setting: once M5's copy sink reads it, an overridable `writable` would let a
  // node grant itself write access to a store its owner marked read-only. Closing
  // it now costs one entry and cannot break a consumer that does not exist;
  // closing it after M5 would mean closing it after it was reachable.
  sqlite: ['roots', 'path', 'writable'],
  // #1189 M10 — everything except the two TIMEOUTS. The rule is one sentence:
  // a postgres connection's IDENTITY and its TRANSPORT are fixed by whoever
  // bound the credential; only how long it waits is a per-dispatch tunable.
  //
  // Like every credential-bearing destination, this kind fixes where its
  // decrypted credential can be sent. It also has database-specific boundaries:
  // - `host`/`port` are the destination. An overridable host sends the password
  //   to a server the connection's owner never named — straight exfiltration,
  //   authored from inside a pipeline that was only ever granted USE of the
  //   connection.
  // - `sslmode` is what protects it in flight; overridable, a node could
  //   downgrade its own connection to plaintext.
  // - `database` is the store ADDRESS, and `sqlite`'s `path` — the same thing
  //   for a file store — is already closed on exactly that reasoning.
  // - `user` cannot exfiltrate the password (the server is still the owner's),
  //   so it is the weakest of the five. It is closed anyway, for the asymmetry
  //   this map's docblock already states: closing a key with no consumer costs
  //   one entry, and RE-OPENING one later is a change in the permissive
  //   direction, which is the safe one to make. Per-environment
  //   `database`/`user` parameterisation is an ADF-legitimate pattern and can
  //   be re-opened deliberately when something actually asks for it.
  // `writable` joins them at slice 3a, on the argument the `sqlite` entry above
  // already makes and which is now live rather than anticipated: it is a
  // PERMISSION, not a setting. Overridable, a node could grant itself write
  // access to a store its owner marked read-only — and on THIS kind that store
  // is a networked database holding someone else's data, not a local file.
  postgres: ['host', 'port', 'database', 'user', 'sslmode', 'writable'],
  // #1404 — postgres's rule: the store's identity, its transport and the
  // credential's id are fixed by whoever bound the secret. An overridable
  // `endpoint` would sign requests for a server the owner never named; an
  // overridable `prefix` would widen the folder the connection is confined to.
  s3: ['region', 'bucket', 'prefix', 'endpoint', 'forcePathStyle', 'accessKeyId', 'writable'],
  // #1404 S4 — s3's rule: the account, container and endpoint name the store,
  // `auth` says what the bound secret is, and `prefix` is the confinement.
  // S4f: `tenantId` and `clientId` are the credential's id, and an overridable
  // `authorityHost` would send the client secret to a server the owner never named.
  azure_blob: [
    'account',
    'container',
    'prefix',
    'endpoint',
    'auth',
    'writable',
    'tenantId',
    'clientId',
    'authorityHost',
  ],
  // #1404 S5 — s3's rule: the bucket and endpoint name the store, and `prefix`
  // is the confinement. An overridable `endpoint` would send the bearer token
  // to a server the owner never named.
  gcs: ['bucket', 'prefix', 'endpoint', 'writable'],
  // #1406 OR15 S4a — postgres's rule, for postgres's reasons: an overridable
  // host or port would send the password to a server the owner never named,
  // and an overridable `sslmode` could turn TLS off. `writable` is closed
  // before the writer exists, on `sqlite`'s argument above.
  mysql: ['host', 'port', 'database', 'user', 'sslmode', 'writable'],
};

/** Whether `key` is a security-boundary config key that no per-dispatch
 * override may set for `kind` (the `CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS`
 * predicate — never a bare string comparison at a call site). */
export function isNonOverridableConnectionConfigKey(kind: ConnectionKind, key: string): boolean {
  return CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS[kind].includes(key);
}

/**
 * Advisory-only: does this look like an absolute path?
 *
 * NOT the authority — `connectors/fs.ts` runs `node:path`'s platform-aware
 * `isAbsolute` and that is what actually refuses a dispatch. This exists so the
 * authoring form can WARN about a relative root, which the shared schema
 * deliberately cannot (see this module's docblock).
 *
 * Deliberately PERMISSIVE: it accepts a Windows drive prefix as well as a
 * POSIX leading slash, so it never warns about a path the server would accept.
 * An advisory that cries wolf is worse than one that occasionally stays quiet —
 * the server check is still there either way.
 */
export function looksAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);
}

/**
 * What a kind's own rules say about a config, as ONE operator-facing string —
 * or `null` when there is nothing to say.
 *
 * Advisory, never a gate: `routes/connections.ts` runs no per-kind validation,
 * so every shape this reports is one the server stores TODAY. It exists so the
 * authoring form can say it BEFORE dispatch rather than after.
 *
 * Lives here rather than in the form because it is the schema's own knowledge,
 * and because the `fs` clause below is the OTHER HALF of the divergence this
 * module documents: the shared schema cannot carry the absolute-root check, so
 * without this the one path-safety-relevant key in the whole catalog would be
 * the only one the form said nothing about.
 */
export function connectionConfigAdvisory(
  kind: ConnectionKind,
  config: Record<string, unknown>,
): string | null {
  const notes: string[] = [];

  const parsed = CONNECTION_CONFIG_SCHEMAS[kind].safeParse(config);
  if (!parsed.success) notes.push(formatZodIssues(parsed.error.issues));

  if (ROOT_CONFINED_CONNECTION_KINDS.has(kind) && Array.isArray(config.roots)) {
    const relative = config.roots.filter(
      (root): root is string => typeof root === 'string' && !looksAbsolutePath(root),
    );
    if (relative.length > 0) {
      notes.push(
        `roots: every ${CONNECTION_KIND_LABELS[kind]} root must be an absolute path (${relative.join(', ')})`,
      );
    }
  }

  // A sqlite `path` is resolved against the first root when it is relative, so a
  // relative path is legal — but it is very often a mistake, and the server-side
  // guard is the only thing that would say so, at dispatch. Advisory, as the
  // whole function is.
  if (kind === 'sqlite' && typeof config.path === 'string' && !looksAbsolutePath(config.path)) {
    notes.push(`path: '${config.path}' is relative, so it resolves against the first allowed root`);
  }

  return notes.length === 0 ? null : notes.join('; ');
}

/** The connection-config schema for `kind`. Total over the kind enum. */
export function connectionConfigSchema(kind: ConnectionKind): z.ZodObject {
  return CONNECTION_CONFIG_SCHEMAS[kind];
}

/** Every kind, in the enum's own order — the form's kind picker reads this. */
export const CONNECTION_KINDS: readonly ConnectionKind[] = ConnectionKindSchema.options;
