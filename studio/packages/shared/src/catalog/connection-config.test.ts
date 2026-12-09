import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { CONNECTION_KIND_LABELS, ConnectionKindSchema } from '../schemas/connection.js';
import {
  fieldLabelOf,
  fieldLabelThrough,
  unnamedEnumValues,
} from '../schemas/field-presentation.js';
import { getActivity } from './registry.js';
import {
  CONNECTION_CONFIG_SCHEMAS,
  CONNECTION_KINDS,
  CONNECTION_SECRET_USE,
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_ANTHROPIC_VERSION,
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_LLM_TIMEOUT_MS,
  DEFAULT_MAX_LIST_ENTRIES,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS,
  DEFAULT_POSTGRES_PORT,
  DEFAULT_POSTGRES_STATEMENT_TIMEOUT_MS,
  agentConnectionConfigSchema,
  connectionConfigAdvisory,
  connectionConfigSchema,
  fsConnectionConfigSchema,
  looksAbsolutePath,
  MAX_TIMER_DELAY_MS,
  CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS,
  isNonOverridableConnectionConfigKey,
  ROOT_CONFINED_CONNECTION_KINDS,
  sqliteConnectionConfigSchema,
  postgresConnectionConfigSchema,
  s3ConnectionConfigSchema,
  azureBlobConnectionConfigSchema,
  gcsConnectionConfigSchema,
  quotaActivityTypeSchema,
} from './connection-config.js';

describe('connection config catalog', () => {
  it('covers every kind, and nothing that is not a kind', () => {
    // The `Record<ConnectionKind, …>` type makes a MISSING kind a compile
    // error; this catches the other direction (a stale key left behind when a
    // kind is renamed or removed), which the type cannot.
    expect(Object.keys(CONNECTION_CONFIG_SCHEMAS).sort()).toEqual(
      [...ConnectionKindSchema.options].sort(),
    );
    expect(Object.keys(CONNECTION_SECRET_USE).sort()).toEqual(
      [...ConnectionKindSchema.options].sort(),
    );
    expect(CONNECTION_KINDS).toEqual(ConnectionKindSchema.options);
  });

  it('accepts a representative config for each kind', () => {
    const samples: Record<(typeof CONNECTION_KINDS)[number], Record<string, unknown>> = {
      anthropic_api: { model: 'claude-opus-5', anthropicVersion: '2023-06-01' },
      openai_api: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
      ollama: { baseUrl: 'http://localhost:11434', model: 'llama3' },
      agent_cli: { command: 'claude', args: ['-p'], timeoutMs: 60_000 },
      http: { baseUrl: 'https://example.test', headers: { accept: 'application/json' } },
      fs: { roots: ['/tmp/workspace'], maxBytes: 1024 },
      sqlite: { roots: ['/tmp/workspace'], path: '/tmp/workspace/app.db' },
      postgres: {
        host: 'db.example.test',
        database: 'app',
        user: 'app_ro',
        sslmode: 'verify-full',
      },
      s3: { region: 'us-east-1', bucket: 'landing', accessKeyId: 'example-key-id' },
      azure_blob: { account: 'landingacct', container: 'landing' },
      gcs: { bucket: 'landing' },
      mysql: { host: 'db.example.test', database: 'app', user: 'app_ro', sslmode: 'require' },
    };
    for (const kind of CONNECTION_KINDS) {
      expect(connectionConfigSchema(kind).safeParse(samples[kind]).success).toBe(true);
    }
  });

  it('still refuses the shapes each adapter refuses', () => {
    expect(connectionConfigSchema('agent_cli').safeParse({}).success).toBe(false); // command
    expect(connectionConfigSchema('fs').safeParse({ roots: [] }).success).toBe(false); // min(1)
    expect(
      agentConnectionConfigSchema.safeParse({
        command: 'claude',
        quota: { exhaustionPattern: '([', resetWindowSeconds: 60 },
      }).success,
    ).toBe(false); // an un-compilable pattern is still refused at the boundary
  });

  describe('the postgres config (#1189 M10 slice 1)', () => {
    const valid = {
      host: 'db.example.test',
      port: 5432,
      database: 'app',
      user: 'app_ro',
      sslmode: 'require',
      connectTimeoutMs: 5_000,
      statementTimeoutMs: 30_000,
    };

    it('accepts every §2.6 key', () => {
      expect(postgresConnectionConfigSchema.safeParse(valid).success).toBe(true);
    });

    it('leaves `writable` ABSENT rather than defaulting it (#1196)', () => {
      // The fail-closed polarity, at the schema. Absent must parse to `undefined`
      // and NOT to a manufactured `false`/`true`: `writePostgresDatasetRows`
      // refuses anything that is not exactly `true`, so a default either way
      // would be a fact nobody stated. `sqlite`'s test above makes the same
      // claim; this one exists because the two schemas are separate objects and
      // a default added to one would not show up in the other's test.
      const parsed = postgresConnectionConfigSchema.parse(valid);
      expect(parsed.writable).toBeUndefined();
      expect(postgresConnectionConfigSchema.parse({ ...valid, writable: true }).writable).toBe(
        true,
      );
    });

    it.each(['host', 'database', 'user'])(
      'refuses an ABSENT %s, because pg would read the ambient environment for it',
      (key) => {
        const { [key]: _dropped, ...rest } = valid as Record<string, unknown>;
        void _dropped;
        expect(postgresConnectionConfigSchema.safeParse(rest).success).toBe(false);
      },
    );

    it.each(['host', 'database', 'user'])('refuses an EMPTY %s for the same reason', (key) => {
      // MEASURED on pg@8.23.0: '' is not "the empty host", it is "no host
      // supplied", and pg falls back to PGHOST/PGDATABASE/PGUSER. An empty
      // string must be as refused as an absent key or the guard has a hole in
      // exactly the shape a form submits.
      expect(postgresConnectionConfigSchema.safeParse({ ...valid, [key]: '' }).success).toBe(false);
    });

    it('refuses a missing sslmode — there is no safe default to manufacture', () => {
      const { sslmode: _dropped, ...rest } = valid;
      void _dropped;
      expect(postgresConnectionConfigSchema.safeParse(rest).success).toBe(false);
    });

    it('refuses the libpq modes this vocabulary deliberately omits', () => {
      // `prefer`/`allow` downgrade to plaintext invisibly; `verify-ca` needs a
      // CA key §2.6 does not define. Each is refused rather than quietly
      // treated as something else.
      for (const mode of ['prefer', 'allow', 'verify-ca', 'yes']) {
        expect(postgresConnectionConfigSchema.safeParse({ ...valid, sslmode: mode }).success).toBe(
          false,
        );
      }
    });

    it('refuses a port outside the TCP range, and a non-integer one', () => {
      expect(postgresConnectionConfigSchema.safeParse({ ...valid, port: 0 }).success).toBe(false);
      expect(postgresConnectionConfigSchema.safeParse({ ...valid, port: 65_536 }).success).toBe(
        false,
      );
      expect(postgresConnectionConfigSchema.safeParse({ ...valid, port: 5432.5 }).success).toBe(
        false,
      );
    });

    it('refuses a non-positive timeout on either axis', () => {
      expect(
        postgresConnectionConfigSchema.safeParse({ ...valid, connectTimeoutMs: 0 }).success,
      ).toBe(false);
      expect(
        postgresConnectionConfigSchema.safeParse({ ...valid, statementTimeoutMs: -1 }).success,
      ).toBe(false);
    });

    it('fixes the connection IDENTITY and TRANSPORT against per-dispatch override', () => {
      // The security boundary this kind is the first to need: an overridable
      // host sends a DECRYPTED password to a server the connection's owner
      // never named, and an overridable sslmode strips what protects it.
      for (const key of ['host', 'port', 'database', 'user', 'sslmode']) {
        expect(isNonOverridableConnectionConfigKey('postgres', key)).toBe(true);
      }
    });

    it('leaves the two timeouts tunable per dispatch', () => {
      expect(isNonOverridableConnectionConfigKey('postgres', 'connectTimeoutMs')).toBe(false);
      expect(isNonOverridableConnectionConfigKey('postgres', 'statementTimeoutMs')).toBe(false);
    });

    it('is not root-confined — it addresses a server, not a file', () => {
      expect(ROOT_CONFINED_CONNECTION_KINDS.has('postgres')).toBe(false);
    });
  });

  it('leaves the ABSOLUTE-root check to the server, deliberately', () => {
    // `node:path`'s platform-aware `isAbsolute` cannot live in a browser-safe
    // package, so this schema owns the SHAPE and `connectors/fs.ts` refines it.
    // Asserted rather than left implicit: if someone later adds the check here,
    // the server's refine becomes dead code and this says where to look.
    // The form is NOT left blind by this — `connectionConfigAdvisory` below
    // carries the warning that the schema cannot.
    expect(fsConnectionConfigSchema.safeParse({ roots: ['relative/path'] }).success).toBe(true);
  });

  describe('connectionConfigAdvisory', () => {
    it('says nothing about a config the kind accepts', () => {
      expect(connectionConfigAdvisory('fs', { roots: ['/tmp'] })).toBeNull();
      expect(connectionConfigAdvisory('agent_cli', { command: 'claude' })).toBeNull();
    });

    it('reports what the schema refuses', () => {
      expect(connectionConfigAdvisory('agent_cli', {})).toMatch(/command/);
    });

    it('reports a RELATIVE fs root, which the shared schema cannot', () => {
      // The whole reason this function exists rather than a bare `safeParse`:
      // the absolute-root check is the server's (`node:path`), so without this
      // clause the one path-safety-relevant key in the catalog would be the
      // only one the form said nothing about.
      expect(fsConnectionConfigSchema.safeParse({ roots: ['relative/path'] }).success).toBe(true);
      expect(connectionConfigAdvisory('fs', { roots: ['relative/path'] })).toMatch(
        /every File system root must be an absolute path \(relative\/path\)/,
      );
    });

    it('never warns about a path the server would accept', () => {
      // Permissive on purpose — a false alarm is worse than a quiet miss here,
      // because the server check runs regardless.
      expect(looksAbsolutePath('/var/tmp')).toBe(true);
      expect(looksAbsolutePath('C:\\Users\\me')).toBe(true);
      expect(looksAbsolutePath('relative/path')).toBe(false);
      expect(looksAbsolutePath('./relative')).toBe(false);
    });
  });
});

describe('#1119 M4 — the sqlite store connection', () => {
  it('is APPENDED to the kind enum, never inserted', () => {
    // `ConnectionsPage` seeds a new connection with `CONNECTION_KINDS[0]`, and
    // an e2e pins that first kind by asserting its fields render. A kind added
    // at the front would silently change the default kind of every new
    // connection; this is the cheap assertion that says so.
    expect(CONNECTION_KINDS[0]).toBe('anthropic_api');
    // #1189 — this used to read "the LAST kind is sqlite", which asserted the
    // right thing for one release and then failed the moment `postgres`
    // appended correctly. The invariant is not "sqlite is last", it is "no kind
    // ever MOVES": an insertion shifts every index after it, so pinning
    // sqlite's own index catches exactly that and needs no edit when the next
    // kind is appended after it.
    expect(CONNECTION_KINDS.indexOf('sqlite')).toBe(6);
    expect(CONNECTION_KINDS.indexOf('postgres')).toBe(7);
    expect(CONNECTION_KINDS.indexOf('s3')).toBe(8);
    expect(CONNECTION_KINDS.indexOf('azure_blob')).toBe(9);
    expect(CONNECTION_KINDS.indexOf('gcs')).toBe(10);
  });

  it('needs both an allowlist and a path', () => {
    expect(sqliteConnectionConfigSchema.safeParse({ path: '/db/app.db' }).success).toBe(false);
    expect(sqliteConnectionConfigSchema.safeParse({ roots: ['/db'] }).success).toBe(false);
    expect(sqliteConnectionConfigSchema.safeParse({ roots: [], path: '/db/app.db' }).success).toBe(
      false,
    );
  });

  it('spells the write posture as `writable`, so absent means read-only', () => {
    // The inversion is the point (see the schema docblock): the authoring form
    // omits an unchecked optional boolean, so a `readonly` key defaulting true
    // would render an UNCHECKED "readonly" box on a read-only connection. With
    // `writable`, absent renders as unchecked AND means not-writable.
    const parsed = sqliteConnectionConfigSchema.parse({ roots: ['/db'], path: '/db/app.db' });
    expect(parsed.writable).toBeUndefined();
    expect(
      sqliteConnectionConfigSchema.safeParse({ roots: ['/db'], path: '/db/app.db', readonly: true })
        .success,
    ).toBe(true);
    // ...and `readonly` is not a key this schema knows: it parses (unknown keys
    // are stripped, as everywhere in this catalog) but carries no posture.
    expect(
      'readonly' in
        sqliteConnectionConfigSchema.parse({ roots: ['/db'], path: '/db/app.db', readonly: true }),
    ).toBe(false);
  });

  it('warns about a relative root and a relative path, naming which', () => {
    expect(connectionConfigAdvisory('sqlite', { roots: ['rel'], path: '/db/app.db' })).toContain(
      'every SQLite root must be an absolute path (rel)',
    );
    expect(connectionConfigAdvisory('sqlite', { roots: ['/db'], path: 'app.db' })).toContain(
      "path: 'app.db' is relative",
    );
    expect(connectionConfigAdvisory('sqlite', { roots: ['/db'], path: '/db/app.db' })).toBeNull();
  });
});

describe('#1119 M4 — config keys no per-dispatch override may set', () => {
  it('covers every kind, and nothing that is not a kind', () => {
    expect(Object.keys(CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS).sort()).toEqual(
      [...ConnectionKindSchema.options].sort(),
    );
  });

  it('protects the path-confinement allowlist on every root-confined kind', () => {
    // The invariant this table exists for: an allowlist the confined party can
    // rewrite is not an allowlist. Derived from ROOT_CONFINED_CONNECTION_KINDS
    // rather than spelled per kind, so a future root-confined kind cannot be
    // added with `roots` left overridable.
    for (const kind of ROOT_CONFINED_CONNECTION_KINDS) {
      expect(isNonOverridableConnectionConfigKey(kind, 'roots')).toBe(true);
    }
    expect(isNonOverridableConnectionConfigKey('sqlite', 'path')).toBe(true);
  });

  it('protects the store write PERMISSION before anything consumes it', () => {
    // `writable` has no consumer until M5's copy sink. Pinned now precisely
    // because it has none: an overridable permission is only observably wrong
    // once something reads it, by which point a node could already have granted
    // itself write access to a store its owner marked read-only.
    expect(isNonOverridableConnectionConfigKey('sqlite', 'writable')).toBe(true);
  });

  it('protects the POSTGRES store write permission too (#1196)', () => {
    // Slice 3a gives `writable` a consumer on this kind — `writePostgresDatasetRows`
    // refuses a sink whose connection is not marked writable. That runtime gate is
    // only worth anything if a per-dispatch `Connection.parameters` override cannot
    // set the key, so the invariant is pinned HERE as well as at the writer: the
    // writer's own test proves it READS the flag, and this proves nothing can
    // forge it. On a networked kind the store being written to is somebody else's
    // database rather than a local file, which is why it is closed on the same
    // reasoning as `sqlite`'s and not a weaker one.
    expect(isNonOverridableConnectionConfigKey('postgres', 'writable')).toBe(true);
  });

  it('closes the fs write permission too, and leaves it absent = read-only (#1600 C1a)', () => {
    // Copy · Files as-is refuses a sink (or a delete/move source) without it, so
    // an override that could set it would grant itself writes.
    expect(isNonOverridableConnectionConfigKey('fs', 'writable')).toBe(true);
    expect(fsConnectionConfigSchema.parse({ roots: ['/data'] }).writable).toBeUndefined();
    expect(fsConnectionConfigSchema.parse({ roots: ['/data'], writable: true }).writable).toBe(
      true,
    );
  });

  it('fixes credential destinations and secret execution controls', () => {
    for (const kind of ['anthropic_api', 'openai_api', 'http'] as const) {
      expect(isNonOverridableConnectionConfigKey(kind, 'baseUrl')).toBe(true);
    }
    for (const key of ['command', 'secretEnv', 'cwd', 'env']) {
      expect(isNonOverridableConnectionConfigKey('agent_cli', key)).toBe(true);
    }
  });

  it('leaves ordinary settings overridable', () => {
    expect(isNonOverridableConnectionConfigKey('anthropic_api', 'model')).toBe(false);
    expect(isNonOverridableConnectionConfigKey('http', 'timeoutMs')).toBe(false);
    expect(isNonOverridableConnectionConfigKey('agent_cli', 'args')).toBe(false);
    expect(isNonOverridableConnectionConfigKey('ollama', 'baseUrl')).toBe(false);
    expect(isNonOverridableConnectionConfigKey('fs', 'maxBytes')).toBe(false);
  });
});

describe('connection form labels (#1396)', () => {
  // Every top-level key a connection form renders has a human title, so a new
  // field cannot ship showing only its camelCase key. The title may sit on the
  // field or on its `.optional()` wrapper, the two layers a form reads.
  it.each(CONNECTION_KINDS)('every %s config field has a title', (kind) => {
    const shape = connectionConfigSchema(kind).shape as Record<string, z.ZodType>;
    const untitled = Object.entries(shape)
      .filter(([, field]) => fieldLabelThrough(field) === undefined)
      .map(([name]) => name);
    expect(untitled).toEqual([]);
  });

  it.each(CONNECTION_KINDS)('every %s enum value has a display name (#1396)', (kind) => {
    expect(unnamedEnumValues(connectionConfigSchema(kind).shape)).toEqual([]);
  });

  it('names the quota activity types with the catalog titles (#1396)', () => {
    // Written out because `registry.ts` imports this module; pinned here instead.
    const options = fieldLabelOf(quotaActivityTypeSchema)?.options ?? {};
    for (const type of quotaActivityTypeSchema.options) {
      expect(options[type]).toBe(getActivity(type)?.title);
    }
  });

  it.each(CONNECTION_KINDS)('%s has a display name', (kind) => {
    expect(CONNECTION_KIND_LABELS[kind]).toMatch(/\S/);
  });
});

/**
 * #1712 — a field the server fills when it is absent says so, and its note is
 * built from the constant the server applies, so the two cannot drift.
 */
describe('server-applied defaults in the connection notes', () => {
  it.each([
    ['anthropic_api', 'timeoutMs', `Defaults to ${String(DEFAULT_LLM_TIMEOUT_MS)} (2 minutes).`],
    ['anthropic_api', 'anthropicVersion', `Defaults to ${DEFAULT_ANTHROPIC_VERSION}.`],
    ['http', 'timeoutMs', `Defaults to ${String(DEFAULT_HTTP_TIMEOUT_MS)} (30 seconds).`],
    ['fs', 'maxBytes', `Defaults to ${String(DEFAULT_MAX_READ_BYTES)} (10 MiB).`],
    ['fs', 'maxEntries', `Defaults to ${String(DEFAULT_MAX_LIST_ENTRIES)}.`],
    ['postgres', 'port', `Defaults to ${String(DEFAULT_POSTGRES_PORT)}.`],
    [
      'postgres',
      'connectTimeoutMs',
      `Defaults to ${String(DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS)} (10 seconds).`,
    ],
    [
      'postgres',
      'statementTimeoutMs',
      `Defaults to ${String(DEFAULT_POSTGRES_STATEMENT_TIMEOUT_MS)} (30 seconds).`,
    ],
    ['agent_cli', 'timeoutMs', `Defaults to ${String(DEFAULT_AGENT_TIMEOUT_MS)} (30 minutes).`],
    ['agent_cli', 'maxOutputBytes', `Defaults to ${String(DEFAULT_MAX_OUTPUT_BYTES)} (10 MiB).`],
  ] as const)('%s %s', (kind, key, note) => {
    const field = connectionConfigSchema(kind).shape[key];
    expect(fieldLabelThrough(field)?.description).toContain(note);
  });
});

// #1799 — a Node timer above 2^31-1 ms fires after 1 ms, so a timeout past it
// would fail every call at once. Every `…Ms` field of every kind refuses one.
describe('millisecond timeouts fit a Node timer (#1799)', () => {
  const msFields = Object.entries(CONNECTION_CONFIG_SCHEMAS).flatMap(([kind, schema]) =>
    Object.keys(schema.shape)
      .filter((key) => key.endsWith('Ms'))
      .map((key) => [kind, key] as const),
  );

  it('finds the ms fields', () => {
    expect(msFields.length).toBeGreaterThanOrEqual(6);
  });

  it.each(msFields)('%s %s', (kind, key) => {
    const field =
      CONNECTION_CONFIG_SCHEMAS[kind as keyof typeof CONNECTION_CONFIG_SCHEMAS].shape[key];
    expect(field?.safeParse(MAX_TIMER_DELAY_MS).success).toBe(true);
    expect(field?.safeParse(MAX_TIMER_DELAY_MS + 1).success).toBe(false);
  });
});

describe('#1404 OR13 — the s3 store connection', () => {
  const minio = {
    region: 'us-east-1',
    bucket: 'landing',
    prefix: 'team-a/',
    endpoint: 'http://minio.internal:9000',
    forcePathStyle: true,
    accessKeyId: 'minioadmin',
  };

  it('accepts an S3-compatible (MinIO-style) config', () => {
    expect(s3ConnectionConfigSchema.safeParse(minio).success).toBe(true);
  });

  it('refuses a config with no bucket, region or access key id', () => {
    for (const key of ['bucket', 'region', 'accessKeyId'] as const) {
      const rest: Record<string, unknown> = { ...minio };
      delete rest[key];
      expect(s3ConnectionConfigSchema.safeParse(rest).success).toBe(false);
    }
  });

  it('refuses an endpoint that is not an http(s) URL', () => {
    for (const endpoint of ['minio:9000', 'ftp://minio', 'not a url']) {
      expect(s3ConnectionConfigSchema.safeParse({ ...minio, endpoint }).success).toBe(false);
    }
  });

  it('refuses a prefix that could climb out of itself', () => {
    for (const prefix of ['/abs', '../up', 'a/../b', 'a\\b']) {
      expect(s3ConnectionConfigSchema.safeParse({ ...minio, prefix }).success).toBe(false);
    }
  });

  it('closes every key that names the store, the credential or a permission', () => {
    for (const key of [
      'region',
      'bucket',
      'prefix',
      'endpoint',
      'forcePathStyle',
      'accessKeyId',
      'writable',
    ]) {
      expect(isNonOverridableConnectionConfigKey('s3', key)).toBe(true);
    }
    expect(isNonOverridableConnectionConfigKey('s3', 'timeoutMs')).toBe(false);
  });
});

describe('#1404 OR13 S4 — the azure_blob store connection', () => {
  const azurite = {
    account: 'devstoreaccount1',
    container: 'landing',
    prefix: 'team-a/',
    endpoint: 'http://127.0.0.1:10000/devstoreaccount1',
    auth: 'shared_key',
  };

  it('accepts an Azurite-style config, and a SAS one with no endpoint', () => {
    expect(azureBlobConnectionConfigSchema.safeParse(azurite).success).toBe(true);
    expect(
      azureBlobConnectionConfigSchema.safeParse({
        account: 'landingacct',
        container: 'in-2026',
        auth: 'sas',
      }).success,
    ).toBe(true);
  });

  it('refuses a config with no account or container', () => {
    for (const key of ['account', 'container'] as const) {
      const rest: Record<string, unknown> = { ...azurite };
      delete rest[key];
      expect(azureBlobConnectionConfigSchema.safeParse(rest).success).toBe(false);
    }
  });

  it('refuses an account or container Azure would not name', () => {
    for (const account of ['Upper', 'ab', 'has-dash', 'a'.repeat(25)]) {
      expect(azureBlobConnectionConfigSchema.safeParse({ ...azurite, account }).success).toBe(
        false,
      );
    }
    for (const container of ['Upper', 'ab', '-lead', 'trail-', 'two--dash', 'a/b']) {
      expect(azureBlobConnectionConfigSchema.safeParse({ ...azurite, container }).success).toBe(
        false,
      );
    }
  });

  it('refuses an unknown auth, a bad endpoint and a prefix that could climb out', () => {
    expect(
      azureBlobConnectionConfigSchema.safeParse({ ...azurite, auth: 'password' }).success,
    ).toBe(false);
    for (const endpoint of ['azurite:10000', 'ftp://azurite', 'not a url']) {
      expect(azureBlobConnectionConfigSchema.safeParse({ ...azurite, endpoint }).success).toBe(
        false,
      );
    }
    for (const prefix of ['/abs', '../up', 'a/../b', 'a\\b']) {
      expect(azureBlobConnectionConfigSchema.safeParse({ ...azurite, prefix }).success).toBe(false);
    }
  });

  it('accepts a service principal with its tenant and client, and refuses one without', () => {
    const principal = {
      account: 'landingacct',
      container: 'landing',
      auth: 'service_principal',
      tenantId: '72f988bf-86f1-41af-91ab-2d7cd011db47',
      clientId: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
    };
    expect(azureBlobConnectionConfigSchema.safeParse(principal).success).toBe(true);
    expect(
      azureBlobConnectionConfigSchema.safeParse({
        ...principal,
        tenantId: 'contoso.onmicrosoft.com',
        authorityHost: 'https://login.microsoftonline.us',
      }).success,
    ).toBe(true);
    for (const key of ['tenantId', 'clientId'] as const) {
      const rest: Record<string, unknown> = { ...principal };
      delete rest[key];
      expect(azureBlobConnectionConfigSchema.safeParse(rest).success).toBe(false);
    }
    // A tenant is one path segment of the sign-in URL, and a client is a GUID.
    for (const tenantId of ['a/b', '../x', 'has space', '']) {
      expect(azureBlobConnectionConfigSchema.safeParse({ ...principal, tenantId }).success).toBe(
        false,
      );
    }
    expect(
      azureBlobConnectionConfigSchema.safeParse({ ...principal, clientId: 'not-a-guid' }).success,
    ).toBe(false);
    expect(
      azureBlobConnectionConfigSchema.safeParse({ ...principal, authorityHost: 'login?x=1' })
        .success,
    ).toBe(false);
  });

  it('closes every key that names the store, the credential or a permission', () => {
    for (const key of [
      'account',
      'container',
      'prefix',
      'endpoint',
      'auth',
      'writable',
      'tenantId',
      'clientId',
      'authorityHost',
    ]) {
      expect(isNonOverridableConnectionConfigKey('azure_blob', key)).toBe(true);
    }
    expect(isNonOverridableConnectionConfigKey('azure_blob', 'timeoutMs')).toBe(false);
  });
});

describe('#1404 OR13 S5 — the gcs store connection', () => {
  const emulator = {
    bucket: 'landing',
    prefix: 'team-a/',
    endpoint: 'http://127.0.0.1:4443',
  };

  it('accepts an emulator-style config, and a bare bucket', () => {
    expect(gcsConnectionConfigSchema.safeParse(emulator).success).toBe(true);
    expect(gcsConnectionConfigSchema.safeParse({ bucket: 'in.2026.example.com' }).success).toBe(
      true,
    );
  });

  it('refuses a config with no bucket, or a bucket Google would not name', () => {
    expect(gcsConnectionConfigSchema.safeParse({ prefix: 'a/' }).success).toBe(false);
    for (const bucket of ['', 'ab', 'Upper', '-lead', 'trail_', 'a/b', 'has space']) {
      expect(gcsConnectionConfigSchema.safeParse({ ...emulator, bucket }).success).toBe(false);
    }
  });

  it('refuses a bad endpoint and a prefix that could climb out', () => {
    for (const endpoint of ['gcs:4443', 'ftp://gcs', 'not a url']) {
      expect(gcsConnectionConfigSchema.safeParse({ ...emulator, endpoint }).success).toBe(false);
    }
    for (const prefix of ['/abs', '../up', 'a/../b', 'a\\b']) {
      expect(gcsConnectionConfigSchema.safeParse({ ...emulator, prefix }).success).toBe(false);
    }
  });

  it('closes every key that names the store or a permission', () => {
    for (const key of ['bucket', 'prefix', 'endpoint', 'writable']) {
      expect(isNonOverridableConnectionConfigKey('gcs', key)).toBe(true);
    }
    expect(isNonOverridableConnectionConfigKey('gcs', 'timeoutMs')).toBe(false);
  });
});
