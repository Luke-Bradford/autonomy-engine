import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { parquetReadObjects } from 'hyparquet';
import { parquetWriteBuffer, type ColumnSource } from 'hyparquet-writer';
import pg from 'pg';
import type { DatasetColumn } from '@autonomy-studio/shared';
import { DEFAULT_POSTGRES_PORT } from '@autonomy-studio/shared';
import { liveSuiteMustRun } from '../connectors/__tests__/live-postgres.js';
import { buildXlsx, type CellSpec as Cell } from '../connectors/__tests__/xlsx-fixtures.js';
import { FAKE_AZURE_BLOB_KEY, startFakeAzureBlob, type FakeAzureBlob } from './fake-azure-blob.js';
import { startFakeGcs, type FakeGcs } from './fake-gcs.js';
import {
  FAKE_MYSQL_DATABASE,
  FAKE_MYSQL_PASSWORD,
  FAKE_MYSQL_USER,
  startFakeMysql,
  type FakeMysql,
  type FakeMysqlTable,
} from './fake-mysql.js';
import { FAKE_S3_CREDENTIALS, FAKE_S3_REGION, startFakeS3, type FakeS3 } from './fake-s3.js';
import type { Harness } from './harness.js';

/**
 * #1574 OR39 — the REAL backends the matrix runs against, and the one canonical
 * table every copy cell moves.
 *
 * Each store plants the canonical rows in its OWN native representation (a
 * typed SQL column, an Excel boolean cell, a JSON number, a Parquet INT64) and
 * reads a sink back with a reader that is NOT studio's — `better-sqlite3`, `pg`,
 * `JSON.parse`, `hyparquet` — so a cell cannot pass by a writer and a reader
 * agreeing on the same mistake.
 */

/** The canonical row: one column per type the matrix checks. */
export interface CanonicalRow {
  id: number;
  name: string;
  score: number;
  active: boolean;
  born: string;
  note: string | null;
}

/** Unicode on purpose: combining-free accents, CJK and an astral-plane emoji. */
export const CANONICAL_ROWS: readonly CanonicalRow[] = [
  { id: 1, name: 'Zoë', score: 1.5, active: true, born: '2001-02-03', note: 'first' },
  { id: 2, name: '東京', score: -2.25, active: false, born: '1999-12-31', note: null },
  { id: 3, name: 'rocket 🚀', score: 0, active: true, born: '2024-02-29', note: 'leap' },
];

export const CANONICAL_COLUMNS: DatasetColumn[] = [
  { name: 'id', type: 'integer', nullable: false },
  { name: 'name', type: 'string', nullable: false },
  { name: 'score', type: 'number', nullable: false },
  { name: 'active', type: 'boolean', nullable: false },
  { name: 'born', type: 'date', nullable: false },
  { name: 'note', type: 'string', nullable: true },
];

/** The Copy mapping that moves the canonical table, every column coerced to its type. */
export const CANONICAL_MAPPING = CANONICAL_COLUMNS.map((c) => ({
  source: c.name,
  sink: c.name,
  type: c.type,
}));

/**
 * The BAD-ROW fixture: three rows whose `id` is text, and the middle one is not
 * an integer. A copy with `onError: fail` (the default) must land rows 1 and 3
 * and count row 2 in `rowsFailed`.
 */
export const BAD_ROW_IDS = ['1', 'x', '3'] as const;

/** What one fixture asks a source to plant. */
export type SourceFixture = 'canonical' | 'badRow' | 'empty';

/** A dataset a source planted, ready for `createDataset`. */
export interface PlantedDataset {
  readonly kind: 'delimited' | 'excel' | 'json' | 'jsonl' | 'parquet' | 'table' | 'query';
  readonly config: Record<string, unknown>;
  /**
   * Columns the copy must map as another type, because the store has no type
   * for them: SQLite has no DATE, and a textual date becomes a `date` only
   * through a dataset `dateFormat`, which a table dataset has no field for.
   */
  readonly mapAs?: Readonly<Record<string, DatasetColumn['type']>>;
}

/** The Copy mapping for a planted source, honouring its `mapAs`. */
export function mappingFor(planted: PlantedDataset): typeof CANONICAL_MAPPING {
  return CANONICAL_MAPPING.map((m) => ({ ...m, type: planted.mapAs?.[m.source] ?? m.type }));
}

export interface Store {
  readonly connectionId: string;
  /** Plant a source fixture under a unique name. */
  plant(fixture: SourceFixture): Promise<PlantedDataset>;
}

export interface SinkStore extends Store {
  /** A new, empty sink address for the canonical columns (a typed table where the store has tables). */
  sinkAddress(): Promise<PlantedDataset>;
  /** Read a sink address back, in canonical form, ordered by `id`. */
  readBack(address: PlantedDataset): Promise<CanonicalRow[]>;
  /** The dataset parameter, if any, that makes one sink dataset name many files. */
  readonly perItemParam?: string;
}

let counter = 0;
const unique = (prefix: string): string => `${prefix}_${process.pid}_${++counter}`;

// ---------------------------------------------------------------------------
// Canonical form

/** Read one stored value back as the canonical type, whatever the store held. */
function canonical(raw: Record<string, unknown>): CanonicalRow {
  const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : Number(v));
  const bool = (v: unknown): boolean =>
    v === true || v === 1 || v === 1n || v === 'true' || v === '1';
  const date = (v: unknown): string =>
    v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
  const nullable = (v: unknown): string | null =>
    v === null || v === undefined || v === '' ? null : String(v);
  return {
    id: num(raw['id']),
    name: String(raw['name']),
    score: num(raw['score']),
    active: bool(raw['active']),
    born: date(raw['born']),
    note: nullable(raw['note']),
  };
}

const byId = (rows: CanonicalRow[]): CanonicalRow[] => [...rows].sort((a, b) => a.id - b.id);

/** The canonical rows a fixture holds, as values of `id` (bad-row ids stay text). */
function fixtureRows(fixture: SourceFixture): Record<string, unknown>[] {
  if (fixture === 'empty') return [];
  if (fixture === 'canonical') return CANONICAL_ROWS.map((r) => ({ ...r }));
  return BAD_ROW_IDS.map((id, i) => ({ ...CANONICAL_ROWS[i]!, id }));
}

// ---------------------------------------------------------------------------
// File stores, on one fs connection

function csvField(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A minimal RFC 4180 parser, independent of studio's. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const body = text.startsWith('﻿') ? text.slice(1) : text;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quoted) {
      if (c === '"' && body[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && body[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const FILE_COLUMNS = CANONICAL_COLUMNS.map((c) => c.name);

/** Rows as a CSV document with a header row: the delimited fixture on any store. */
function csvText(rows: Record<string, unknown>[]): string {
  const lines = [FILE_COLUMNS.join(',')];
  for (const r of rows) lines.push(FILE_COLUMNS.map((c) => csvField(r[c])).join(','));
  return lines.join('\n') + '\n';
}

/** How the text formats spell a date; Excel and Parquet carry typed dates instead. */
const DATE_FORMAT = 'yyyy-MM-dd';

export type FileKind = 'delimited' | 'excel' | 'json' | 'jsonl' | 'parquet';

/** The dataset config each file kind needs beyond its path. */
function fileConfig(kind: FileKind, path: string): Record<string, unknown> {
  switch (kind) {
    case 'delimited':
      return { path, header: true, dateFormat: DATE_FORMAT };
    case 'excel':
      return { path, sheet: 'Data', header: true };
    case 'json':
    case 'jsonl':
      return { path, dateFormat: DATE_FORMAT };
    case 'parquet':
      return { path };
  }
}

function writeSourceFile(kind: FileKind, path: string, rows: Record<string, unknown>[]): void {
  switch (kind) {
    case 'delimited':
      writeFileSync(path, csvText(rows));
      return;
    case 'json':
      writeFileSync(path, JSON.stringify(rows));
      return;
    case 'jsonl':
      writeFileSync(path, rows.map((r) => JSON.stringify(r) + '\n').join(''));
      return;
    case 'excel': {
      const header: Cell[] = FILE_COLUMNS.map((c) => ({ kind: 'inline', text: c }));
      const cell = (c: string, v: unknown): Cell => {
        if (v === null) return { kind: 'blank' };
        if (c === 'born') return { kind: 'isoDate', iso: String(v) };
        if (typeof v === 'number') return { kind: 'number', value: v };
        if (typeof v === 'boolean') return { kind: 'boolean', value: v };
        return { kind: 'inline', text: String(v) };
      };
      const body = rows.map((r) => FILE_COLUMNS.map((c) => cell(c, r[c])));
      writeFileSync(path, buildXlsx({ sheets: [{ name: 'Data', rows: [header, ...body] }] }));
      return;
    }
    case 'parquet': {
      const textIds = rows.some((r) => typeof r['id'] === 'string');
      const col = (name: string, type: ColumnSource['type'], map = (v: unknown) => v) => ({
        name,
        type,
        data: rows.map((r) => (r[name] === null ? null : map(r[name]))),
      });
      const columnData: ColumnSource[] = [
        textIds ? col('id', 'STRING', String) : col('id', 'INT64', (v) => BigInt(v as number)),
        col('name', 'STRING'),
        col('score', 'DOUBLE'),
        col('active', 'BOOLEAN'),
        // A typed instant at UTC midnight: `date` keeps its day.
        col('born', 'TIMESTAMP', (v) => new Date(`${String(v)}T00:00:00Z`)),
        col('note', 'STRING'),
      ];
      writeFileSync(path, new Uint8Array(parquetWriteBuffer({ columnData })));
      return;
    }
  }
}

/** A CSV document with a header row, in canonical form. */
function csvRows(text: string): CanonicalRow[] {
  const [header, ...body] = parseCsv(text);
  return byId(
    body.map((cells) => canonical(Object.fromEntries((header ?? []).map((h, i) => [h, cells[i]])))),
  );
}

async function readSinkFile(kind: FileKind, path: string): Promise<CanonicalRow[]> {
  switch (kind) {
    case 'delimited':
      return csvRows(readFileSync(path, 'utf8'));
    case 'json':
      return byId(
        (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>[]).map(canonical),
      );
    case 'jsonl':
      return byId(
        readFileSync(path, 'utf8')
          .split('\n')
          .filter((l) => l.trim() !== '')
          .map((l) => canonical(JSON.parse(l) as Record<string, unknown>)),
      );
    case 'parquet': {
      const bytes = readFileSync(path);
      const file = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const rows = (await parquetReadObjects({ file })) as Record<string, unknown>[];
      return byId(rows.map(canonical));
    }
    case 'excel':
      throw new Error('excel is read-only in studio: there is no excel sink');
  }
}

/** One `fs` connection, writable, rooted at a fresh folder. */
export async function fsStore(h: Harness, kind: FileKind): Promise<SinkStore> {
  const root = join(h.tmpDir, unique(`fs-${kind}`));
  mkdirSync(root, { recursive: true });
  const connectionId = await h.createConnection({
    kind: 'fs',
    config: { roots: [root], writable: true },
  });
  const ext = { delimited: 'csv', excel: 'xlsx', json: 'json', jsonl: 'jsonl', parquet: 'parquet' }[
    kind
  ];
  return {
    connectionId,
    perItemParam: 'path',
    async plant(fixture) {
      const path = join(root, `${unique('src')}.${ext}`);
      writeSourceFile(kind, path, fixtureRows(fixture));
      return { kind, config: fileConfig(kind, path) };
    },
    async sinkAddress() {
      return { kind, config: fileConfig(kind, join(root, `${unique('sink')}.${ext}`)) };
    },
    readBack(address) {
      return readSinkFile(kind, String(address.config['path']));
    },
  };
}

// ---------------------------------------------------------------------------
// s3 — a fake S3 server in this process (`fake-s3.ts`), one per worker

let fakeS3: Promise<FakeS3> | undefined;

/** The worker's fake S3, started on first use. */
export function benchS3(): Promise<FakeS3> {
  fakeS3 ??= startFakeS3();
  return fakeS3;
}

/** An `s3` connection config for the fake, confined under `prefix`. */
export function benchS3Config(s3: FakeS3, prefix: string): Record<string, unknown> {
  return {
    region: FAKE_S3_REGION,
    bucket: s3.bucket,
    prefix,
    endpoint: s3.endpoint,
    accessKeyId: FAKE_S3_CREDENTIALS.accessKeyId,
  };
}

/** A delimited store on the fake S3, under a prefix of its own, writable (#1404 S3a). */
export async function s3Store(h: Harness): Promise<SinkStore> {
  const s3 = await benchS3();
  const prefix = unique('s3');
  const connectionId = await h.createConnection({
    kind: 's3',
    config: { ...benchS3Config(s3, prefix), writable: true },
    secret: FAKE_S3_CREDENTIALS.secretAccessKey,
  });
  return {
    connectionId,
    perItemParam: 'path',
    async plant(fixture) {
      const path = `${unique('src')}.csv`;
      s3.put(`${prefix}/${path}`, csvText(fixtureRows(fixture)));
      return { kind: 'delimited', config: fileConfig('delimited', path) };
    },
    async sinkAddress() {
      return { kind: 'delimited', config: fileConfig('delimited', `${unique('sink')}.csv`) };
    },
    async readBack(address) {
      const key = `${prefix}/${String(address.config['path'])}`;
      const body = s3.get(key);
      if (body === undefined) throw new Error(`the fake S3 holds no object at ${key}`);
      return csvRows(body.toString('utf8'));
    },
  };
}

// ---------------------------------------------------------------------------
// azure_blob — a fake Blob service in this process (`fake-azure-blob.ts`), one per worker

let fakeAzureBlob: Promise<FakeAzureBlob> | undefined;

/** The worker's fake Blob service, started on first use. */
export function benchAzureBlob(): Promise<FakeAzureBlob> {
  fakeAzureBlob ??= startFakeAzureBlob();
  return fakeAzureBlob;
}

/** An `azure_blob` connection config for the fake, confined under `prefix`. */
export function benchAzureBlobConfig(blob: FakeAzureBlob, prefix: string): Record<string, unknown> {
  return {
    account: blob.account,
    container: blob.container,
    prefix,
    endpoint: blob.endpoint,
  };
}

/** A delimited store on the fake Blob service, under a prefix of its own, writable (#1404 S4b). */
export async function azureBlobStore(h: Harness): Promise<SinkStore> {
  const blob = await benchAzureBlob();
  const prefix = unique('azure');
  const connectionId = await h.createConnection({
    kind: 'azure_blob',
    config: { ...benchAzureBlobConfig(blob, prefix), writable: true },
    secret: FAKE_AZURE_BLOB_KEY,
  });
  return {
    connectionId,
    perItemParam: 'path',
    async plant(fixture) {
      const path = `${unique('src')}.csv`;
      blob.put(`${prefix}/${path}`, csvText(fixtureRows(fixture)));
      return { kind: 'delimited', config: fileConfig('delimited', path) };
    },
    async sinkAddress() {
      return { kind: 'delimited', config: fileConfig('delimited', `${unique('sink')}.csv`) };
    },
    async readBack(address) {
      const name = `${prefix}/${String(address.config['path'])}`;
      const body = blob.get(name);
      if (body === undefined) throw new Error(`the fake Blob service holds no blob at ${name}`);
      return csvRows(body.toString('utf8'));
    },
  };
}

// ---------------------------------------------------------------------------
// gcs — a fake GCS in this process (`fake-gcs.ts`), one per worker

let fakeGcs: Promise<FakeGcs> | undefined;

/** The worker's fake GCS, started on first use. */
export function benchGcs(): Promise<FakeGcs> {
  fakeGcs ??= startFakeGcs();
  return fakeGcs;
}

/** A `gcs` connection config for the fake, confined under `prefix`. */
export function benchGcsConfig(gcs: FakeGcs, prefix: string): Record<string, unknown> {
  return { bucket: gcs.bucket, prefix, endpoint: gcs.endpoint };
}

/** A delimited source store on the fake GCS, under a prefix of its own (#1404 S5a). */
export async function gcsStore(h: Harness): Promise<EndpointStore> {
  const gcs = await benchGcs();
  const prefix = unique('gcs');
  const connectionId = await h.createConnection({
    kind: 'gcs',
    config: benchGcsConfig(gcs, prefix),
    secret: gcs.keyFile(),
  });
  return {
    connectionId,
    async plant(fixture) {
      const path = `${unique('src')}.csv`;
      gcs.put(`${prefix}/${path}`, csvText(fixtureRows(fixture)));
      return { kind: 'delimited', config: fileConfig('delimited', path) };
    },
  };
}

// ---------------------------------------------------------------------------
// mysql — a fake MySQL in this process (`fake-mysql.ts`), one per worker

let fakeMysql: Promise<FakeMysql> | undefined;

/** The worker's fake MySQL, started on first use. */
export function benchMysql(): Promise<FakeMysql> {
  fakeMysql ??= startFakeMysql();
  return fakeMysql;
}

/**
 * A table source store on the fake MySQL (#1406 OR15 S4b). Each value goes
 * out as MySQL's text protocol carries it, typed by its column: `id` a BIGINT
 * (text for the bad-row fixture), `score` a DOUBLE, `born` a DATE. `active` is
 * text, as sqlite's is: MySQL's BOOLEAN is a TINYINT, and a bare 0/1 is never
 * guessed to be a boolean.
 *
 * S4c — and a sink: a typed table the writer fills, read back from the fake's
 * own store (`rows`), not through studio's reader. `active` is text there
 * too, so a boolean lands as MySQL's `1`/`0`.
 */
export async function mysqlStore(h: Harness): Promise<SinkStore> {
  const mysql = await benchMysql();
  const connectionId = await h.createConnection({
    kind: 'mysql',
    config: {
      host: mysql.host,
      port: mysql.port,
      database: FAKE_MYSQL_DATABASE,
      user: FAKE_MYSQL_USER,
      sslmode: 'disable',
      writable: true,
    },
    secret: FAKE_MYSQL_PASSWORD,
  });
  const columns = (idType: 'LONGLONG' | 'VAR_STRING'): FakeMysqlTable['columns'] => [
    { name: 'id', type: idType },
    { name: 'name', type: 'VAR_STRING' },
    { name: 'score', type: 'DOUBLE' },
    { name: 'active', type: 'VAR_STRING' },
    { name: 'born', type: 'DATE' },
    { name: 'note', type: 'VAR_STRING' },
  ];
  return {
    connectionId,
    async plant(fixture) {
      const table = unique('src');
      const text = (v: unknown): string | null =>
        v === null || v === undefined ? null : String(v);
      const planted: FakeMysqlTable = {
        columns: columns(fixture === 'badRow' ? 'VAR_STRING' : 'LONGLONG'),
        rows: fixtureRows(fixture).map((r) =>
          ['id', 'name', 'score', 'active', 'born', 'note'].map((c) => text(r[c])),
        ),
      };
      mysql.put(table, planted);
      return { kind: 'table', config: { table } };
    },
    async sinkAddress() {
      const table = unique('sink');
      mysql.put(table, { columns: columns('LONGLONG'), rows: [] });
      return { kind: 'table', config: { table } };
    },
    async readBack(address) {
      const names = columns('LONGLONG').map((c) => c.name);
      const rows = mysql
        .rows(String(address.config['table']))
        .map((row) => Object.fromEntries(names.map((n, i) => [n, row[i]])));
      return byId(rows.map(canonical));
    },
  };
}

// ---------------------------------------------------------------------------
// sqlite

export async function sqliteStore(h: Harness): Promise<SinkStore> {
  const root = join(h.tmpDir, unique('sqlite'));
  mkdirSync(root, { recursive: true });
  const path = join(root, 'store.db');
  new Database(path).close();
  const connectionId = await h.createConnection({
    kind: 'sqlite',
    config: { roots: [root], path, writable: true },
  });
  const exec = (fn: (db: Database.Database) => void): void => {
    const db = new Database(path);
    try {
      fn(db);
    } finally {
      db.close();
    }
  };
  const createTyped = (db: Database.Database, table: string, idType: string): void => {
    db.exec(
      `CREATE TABLE "${table}" (id ${idType}, name TEXT, score REAL, active, born TEXT, note TEXT)`,
    );
  };
  return {
    connectionId,
    async plant(fixture) {
      const table = unique('src');
      exec((db) => {
        createTyped(db, table, fixture === 'badRow' ? 'TEXT' : 'INTEGER');
        const insert = db.prepare(
          `INSERT INTO "${table}" (id, name, score, active, born, note) VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const r of fixtureRows(fixture)) {
          // SQLite has no BOOLEAN: the source spells it as text, the one form
          // `boolean` coerces from (a bare 0/1 is refused, never guessed).
          insert.run(r['id'], r['name'], r['score'], String(r['active']), r['born'], r['note']);
        }
      });
      return { kind: 'table', config: { table }, mapAs: { born: 'string' } };
    },
    async sinkAddress() {
      const table = unique('sink');
      exec((db) => createTyped(db, table, 'INTEGER'));
      return { kind: 'table', config: { table } };
    },
    async readBack(address) {
      let rows: Record<string, unknown>[] = [];
      exec((db) => {
        rows = db.prepare(`SELECT * FROM "${String(address.config['table'])}"`).all() as Record<
          string,
          unknown
        >[];
      });
      return byId(rows.map(canonical));
    },
  };
}

// ---------------------------------------------------------------------------
// postgres — the CI service container, or a developer's own via the same env

const LIVE_HOST = process.env['STUDIO_TEST_POSTGRES_HOST'];

/** Whether the postgres cells can run here. Under CI a missing host is a FAILURE, not a skip. */
export function postgresAvailable(): boolean {
  if (LIVE_HOST !== undefined) return true;
  if (liveSuiteMustRun(process.env)) {
    throw new Error(
      'the conformance matrix needs postgres under CI: set STUDIO_TEST_POSTGRES_HOST (see .github/workflows/studio-ci.yml)',
    );
  }
  return false;
}

export function postgresConfig(): { config: Record<string, unknown>; password: string } {
  return {
    config: {
      host: LIVE_HOST ?? '127.0.0.1',
      port: Number(process.env['STUDIO_TEST_POSTGRES_PORT'] ?? DEFAULT_POSTGRES_PORT),
      database: process.env['STUDIO_TEST_POSTGRES_DATABASE'] ?? 'postgres',
      user: process.env['STUDIO_TEST_POSTGRES_USER'] ?? 'postgres',
      sslmode: 'disable',
      writable: true,
    },
    password: process.env['STUDIO_TEST_POSTGRES_PASSWORD'] ?? '',
  };
}

async function withPg<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const { config, password } = postgresConfig();
  const client = new pg.Client({
    host: String(config['host']),
    port: Number(config['port']),
    database: String(config['database']),
    user: String(config['user']),
    password,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const schemas: string[] = [];

/** Drop every schema `postgresStore` made; a suite's `afterAll`. */
export async function dropPostgresSchemas(): Promise<void> {
  if (schemas.length === 0) return;
  const all = schemas.splice(0);
  await withPg(async (c) => {
    for (const s of all) await c.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
  });
}

/** A postgres store in a schema of its own, dropped by `dropPostgresSchemas`. */
export async function postgresStore(h: Harness): Promise<SinkStore> {
  const schema = unique('or39');
  await withPg((c) => c.query(`CREATE SCHEMA "${schema}"`));
  schemas.push(schema);
  const { config, password } = postgresConfig();
  const connectionId = await h.createConnection({ kind: 'postgres', config, secret: password });
  const createTyped = (table: string, idType: string): string =>
    `CREATE TABLE "${schema}"."${table}" (id ${idType}, name text, score double precision, active boolean, born date, note text)`;
  return {
    connectionId,
    async plant(fixture) {
      const table = unique('src');
      await withPg(async (c) => {
        await c.query(createTyped(table, fixture === 'badRow' ? 'text' : 'integer'));
        for (const r of fixtureRows(fixture)) {
          await c.query(
            `INSERT INTO "${schema}"."${table}" (id, name, score, active, born, note) VALUES ($1, $2, $3, $4, $5, $6)`,
            [r['id'], r['name'], r['score'], r['active'], r['born'], r['note']],
          );
        }
      });
      return { kind: 'table', config: { schema, table } };
    },
    async sinkAddress() {
      const table = unique('sink');
      await withPg((c) => c.query(createTyped(table, 'integer')));
      return { kind: 'table', config: { schema, table } };
    },
    async readBack(address) {
      const rows = await withPg(
        async (c) =>
          (
            await c.query(
              `SELECT id, name, score, active, born::text AS born, note FROM "${schema}"."${String(address.config['table'])}"`,
            )
          ).rows as Record<string, unknown>[],
      );
      return byId(rows.map(canonical));
    },
  };
}

// ---------------------------------------------------------------------------
// Copy endpoints

/** A query endpoint: a table planted as usual, read through `SELECT *`. */
function asQuery(store: Store, qualify: (config: Record<string, unknown>) => string): Store {
  return {
    connectionId: store.connectionId,
    async plant(fixture) {
      const table = await store.plant(fixture);
      return {
        ...table,
        kind: 'query',
        config: { sql: `SELECT * FROM ${qualify(table.config)}` },
      };
    },
  };
}

export type EndpointStore = Store &
  Partial<Pick<SinkStore, 'sinkAddress' | 'readBack' | 'perItemParam'>>;

/**
 * How the matrix opens each copy endpoint (`copy-endpoints.ts`). The copy
 * matrix's guard compares these KEYS with the derived endpoints, so an endpoint
 * the catalog gains without an entry here turns the suite red.
 */
export const ENDPOINT_STORES: Record<string, (h: Harness) => Promise<EndpointStore>> = {
  'fs:delimited': (h) => fsStore(h, 'delimited'),
  'fs:excel': (h) => fsStore(h, 'excel'),
  'fs:json': (h) => fsStore(h, 'json'),
  'fs:jsonl': (h) => fsStore(h, 'jsonl'),
  'fs:parquet': (h) => fsStore(h, 'parquet'),
  'sqlite:table': (h) => sqliteStore(h),
  'sqlite:query': async (h) => asQuery(await sqliteStore(h), (c) => `"${String(c['table'])}"`),
  'postgres:table': (h) => postgresStore(h),
  'postgres:query': async (h) =>
    asQuery(await postgresStore(h), (c) => `"${String(c['schema'])}"."${String(c['table'])}"`),
  's3:delimited': (h) => s3Store(h),
  'azure_blob:delimited': (h) => azureBlobStore(h),
  'gcs:delimited': (h) => gcsStore(h),
  'mysql:table': (h) => mysqlStore(h),
  'mysql:query': async (h) => asQuery(await mysqlStore(h), (c) => `\`${String(c['table'])}\``),
};

/** Whether an endpoint needs the live postgres. */
export const needsPostgres = (endpoint: string): boolean => endpoint.startsWith('postgres:');
