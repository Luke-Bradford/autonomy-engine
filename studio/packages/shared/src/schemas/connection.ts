import { z } from 'zod';
import { annotationsWriteSchema, DESCRIPTION_MAX_CHARS } from './pipeline.js';

/**
 * A named worker binding (ADF "Linked Service" analog). `kind` selects which
 * `ConnectorAdapter` handles it; `config` is adapter-specific non-secret
 * settings; secrets are referenced by `secretRef` (→ `Secret.ref`), never
 * inlined — see `secret.ts`.
 */
export const ConnectionKindSchema = z.enum([
  'anthropic_api',
  'openai_api',
  'ollama',
  'agent_cli',
  'http',
  // #4 A11 — the local filesystem connector: the FIRST non-http/LLM connector.
  // Credential-less (no `secretRef`); its non-secret `config.roots` is the
  // server-side allowlist the `fs` adapter confines every file activity to.
  'fs',
  // #1119 M4 (data-movement spec §2.6) — the first STORE kind: a linked service
  // that HOLDS data rather than one that computes. Credential-less (a SQLite
  // file needs no password), so it stays out of
  // `SECRET_REQUIRING_CONNECTION_KINDS`; its guard is `config.roots`, the same
  // allowlist model `fs` uses, because a SQLite database IS a file.
  //
  // APPENDED, never inserted. `ConnectionsPage` seeds a new connection with
  // `CONNECTION_KINDS[0]`, so a kind added at the front would silently change
  // the default kind of every new connection (and break the e2e that pins it).
  'sqlite',
  // #1189 M10 slice 1 (data-movement spec §2.6/§12) — the first NETWORKED store
  // kind, and the first store kind that carries a CREDENTIAL. Unlike `sqlite`
  // and `fs`, whose guard is a `config.roots` filesystem allowlist, a postgres
  // connection's guard is the password it holds, so it JOINS
  // `SECRET_REQUIRING_CONNECTION_KINDS` below — see that set's docblock, and
  // §8, which calls that join a build step rather than a detail.
  //
  // APPENDED, for the reason `sqlite` states above.
  'postgres',
  // #1404 OR13 S1 — the first REMOTE FILE store: an S3 bucket (or an
  // S3-compatible one, such as MinIO). Its guard is the credential it holds, as
  // `postgres`'s is, so it joins `SECRET_REQUIRING_CONNECTION_KINDS`; its
  // `config.prefix` plays the part `roots` plays for `fs`. APPENDED, as above.
  's3',
  // #1404 OR13 S4 — an Azure Blob Storage container (and an ADLS Gen2 one,
  // through its Blob endpoint). Credentialled as `s3` is: the account key or a
  // SAS token is the connection secret, and `config.prefix` is its root.
  // APPENDED, as above.
  'azure_blob',
  // #1404 OR13 S5 — a Google Cloud Storage bucket. Credentialled as `s3` is:
  // a service account's JSON key is the connection secret, and `config.prefix`
  // is its root. APPENDED, as above.
  'gcs',
  // #1406 OR15 S4a — a MySQL (or MariaDB) server: the second networked SQL
  // store. Credentialled as `postgres` is, so it joins
  // `SECRET_REQUIRING_CONNECTION_KINDS`. APPENDED, as above.
  'mysql',
]);
export type ConnectionKind = z.infer<typeof ConnectionKindSchema>;

/**
 * #1396 — what a form or a list CALLS each kind. The enum value stays the
 * identifier everywhere it is stored or sent; this is display only, and a
 * `Record` so a new kind cannot ship without a name.
 */
export const CONNECTION_KIND_LABELS: Record<ConnectionKind, string> = {
  anthropic_api: 'Anthropic API',
  openai_api: 'OpenAI API',
  ollama: 'Ollama',
  agent_cli: 'Agent CLI (subscription)',
  http: 'HTTP',
  fs: 'File system',
  sqlite: 'SQLite',
  postgres: 'PostgreSQL',
  s3: 'Amazon S3',
  azure_blob: 'Azure Blob storage',
  gcs: 'Google Cloud storage',
  mysql: 'MySQL',
};

/**
 * #1413 OR22 — what each kind IS, in one sentence, shown under the form's Kind
 * picker so choosing one does not need the docs. A `Record` for the reason the
 * labels are one; `kind-descriptions.test.ts` holds the house rule.
 */
export const CONNECTION_KIND_DESCRIPTIONS: Record<ConnectionKind, string> = {
  anthropic_api: "Calls Anthropic's Claude models over the API, authenticated with an API key.",
  openai_api: 'Calls OpenAI models, or an OpenAI-compatible server, authenticated with an API key.',
  ollama: 'Calls models served by a local or self-hosted Ollama server.',
  agent_cli: 'Runs an agent CLI, such as claude or codex, as a process on this machine.',
  http: 'Sends HTTP requests, optionally against a base URL with default headers.',
  fs: 'Reads and writes files inside the folders you allow.',
  sqlite: 'Opens one SQLite database file inside the folders you allow.',
  postgres: 'Connects to a PostgreSQL server with a user name and password.',
  s3: 'Reads files in an S3 bucket, or an S3-compatible store such as MinIO, with an access key.',
  azure_blob:
    'Reads files in an Azure Blob Storage or ADLS Gen2 container, with an account key or a SAS token.',
  gcs: 'Reads files in a Google Cloud Storage bucket, with a service account key.',
  mysql: 'Connects to a MySQL or MariaDB server with a user name and password.',
};

/**
 * #1477 — the groups the New-connection gallery lists kinds under, in display
 * order (ADF's "New linked service" groups its gallery the same way). Display
 * only, like the labels. Every kind is in exactly one group, which
 * `connection-kind-groups.test.ts` pins, so a new kind cannot ship ungrouped.
 */
export const CONNECTION_KIND_GROUPS: readonly {
  readonly key: string;
  readonly label: string;
  readonly kinds: readonly ConnectionKind[];
}[] = [
  { key: 'database', label: 'Database', kinds: ['sqlite', 'postgres', 'mysql'] },
  { key: 'file', label: 'File', kinds: ['fs', 's3', 'azure_blob', 'gcs'] },
  { key: 'http', label: 'HTTP/API', kinds: ['http'] },
  { key: 'ai', label: 'AI', kinds: ['anthropic_api', 'openai_api', 'ollama', 'agent_cli'] },
];

/**
 * The CLI/subscription connection kind (`claude -p` / `codex exec`). Named here
 * so the equality checks that gate subscription-only behaviour — the #2 L14c
 * quota admission gate (executor pre-flight) and its window writer (driver) —
 * share ONE typed identifier instead of a bare `'agent_cli'` string in each.
 */
export const AGENT_CLI_CONNECTION_KIND: ConnectionKind = 'agent_cli';

/**
 * #3 G8a — the connection kinds that REQUIRE a connection-level `secretRef`
 * credential to dispatch. The single source of truth for `deriveSecretStatus`
 * (server) and any UI readiness affordance — never a bare `kind === 'anthropic_api'`
 * string re-spelled at a call site. `ollama` (local) and `agent_cli`
 * (subscription CLI) run credential-less, `fs` and `sqlite` are explicitly
 * credential-less (`config.roots` allowlist), and `http` carries auth as a
 * config-sink `{$secret}` marker (item 7 / S4), NOT a connection `secretRef`. A
 * future kind that needs a connection credential adds itself HERE; the 0030
 * migration's one-time SQL backfill snapshots this set.
 *
 * #1189 M10: this used to read "Only the hosted-API LLM kinds need a connection
 * secret", which `postgres` retires — a STORE can need one too. The membership
 * axis was never "is it an LLM", it is "does dispatch need a credential this
 * connection holds", and postgres is the first non-LLM kind where it does.
 *
 * Omitting a credentialled kind here is NOT a cosmetic miss, which is why §8 of
 * the data-movement spec names the join a build step: `deriveSecretStatus` would
 * return `not_required`, so a postgres connection with NO password would sail
 * straight through the `CONNECTION_NOT_READY` dispatch gate — and the 0030
 * backfill snapshots this set, so the miss would be baked into stored rows too.
 */
export const SECRET_REQUIRING_CONNECTION_KINDS: ReadonlySet<ConnectionKind> =
  new Set<ConnectionKind>([
    'anthropic_api',
    'openai_api',
    'postgres',
    's3',
    'azure_blob',
    'gcs',
    'mysql',
  ]);

/** Whether `kind` requires a connection-level `secretRef` to dispatch (the G8a
 * readiness derivation's kind axis). */
export function connectionKindRequiresSecret(kind: ConnectionKind): boolean {
  return SECRET_REQUIRING_CONNECTION_KINDS.has(kind);
}

/**
 * #3 G8a — a connection's SECRET-READINESS state, a real runtime dispatch GATE
 * (git-publish spec 120-131, 742-745). Server-derived + server-maintained
 * (never client-writable), stored so export/UI/dispatch read ONE fact:
 * - `not_required` — the kind needs no connection secret and none is set.
 * - `ready` — the required secret is present (`secretRef` resolves).
 * - `needs_secret` — a secret is required (kind requires one, or a `secretRef`
 *   was declared) but is absent. A node bound to such a connection is refused at
 *   DISPATCH (`CONNECTION_NOT_READY`) — the gate is at fire time, not just
 *   enable time, so a secret removed after a trigger was enabled cannot fire a
 *   secretless run.
 */
export const SecretStatusSchema = z.enum(['not_required', 'ready', 'needs_secret']);
export type SecretStatus = z.infer<typeof SecretStatusSchema>;

/**
 * #3 G8a — derive a connection's `secretStatus` (the dispatch readiness gate)
 * from its kind + `secretRef`, the SINGLE source both write paths use so create
 * and update can never disagree on what "ready" means. `secretStatus` answers
 * "is this connection's REQUIRED credential present?", so the KIND axis decides
 * first:
 * - a credential-less kind (`connectionKindRequiresSecret` false) ⟹
 *   `not_required` — no connection secret is needed, so readiness is settled
 *   regardless of whether a stray `secretRef` happens to be set (that ref, if
 *   any, is still fetched + decrypted at dispatch; `secretStatus` is about the
 *   REQUIRED credential, not any credential).
 * - a secret-requiring kind ⟹ `ready` iff `secretRef` is present, else
 *   `needs_secret`. The `connections.secret_ref` FK onto `secrets.ref` is
 *   `onDelete: 'restrict'`, so a stored non-null ref ALWAYS resolves to a real
 *   row — no `getSecretByRef` probe needed (and `ready` means PRESENT, not
 *   decryptable; the executor's `SECRET_UNDECRYPTABLE` check is the separate,
 *   later guard for a rotated key / corrupt ciphertext).
 * Pure — no DB read — so it is trivially testable and can never partially fail.
 * Migration 0030's backfill CASE mirrors this exact ordering.
 *
 * #1211 — lifted from `server/src/repo/connections.ts` (which re-exports it, so
 * every server call site is unchanged) because the Connections page must run
 * this exact rule to say what an unsaved kind change would disable. Note the
 * one thing a CLIENT cannot supply: `ConnectionPublicSchema` omits `secretRef`,
 * so a caller holding only a public row can pass presence but not the ref.
 */
export function deriveSecretStatus(kind: ConnectionKind, secretRef: string | null): SecretStatus {
  if (!connectionKindRequiresSecret(kind)) return 'not_required';
  return secretRef !== null ? 'ready' : 'needs_secret';
}

/**
 * #3 G8b — the SINGLE readiness decision for a resolved connection row, shared by
 * the executor's DISPATCH gate (`resolveConnection`, G8a), the enable-time gate
 * (`unreadyConnectionsForVersion` → the trigger routes) and — since #1211 — the
 * Connections page's pre-save advisory. Returns WHY a connection is not
 * dispatchable, or `null` when it is ready. Extracting the boolean here (rather
 * than re-inlining `!enabled`/`secretStatus` in each caller) means the gates can
 * never drift as later readiness axes are added — the same SSOT posture as
 * `deriveSecretStatus`. The distinct human messages stay in each caller; only the
 * decision is shared. The `missing`/cross-owner case is NOT part of this
 * predicate: it is each caller's own earlier owner-scoped lookup branch (a null
 * or foreign row never reaches here).
 *
 * Takes the READABLE readiness fields rather than a whole `Connection`, so a
 * caller holding only a `ConnectionPublic` (the client) can pass its row
 * directly and a caller holding the full row (the server) is unchanged.
 */
export function connectionNotReadyReason(connection: {
  enabled: boolean;
  secretStatus: SecretStatus;
}): 'disabled' | 'needs_secret' | null {
  if (!connection.enabled) return 'disabled';
  if (connection.secretStatus === 'needs_secret') return 'needs_secret';
  return null;
}

export const ConnectionSchema = z.object({
  id: z.string().min(1),
  /**
   * #3 G1 — stable cross-workspace identity (see `PipelineSchema.resourceId`
   * for the full contract): server-minted, never client-writable, unique per
   * owner, backfilled for pre-G1 rows by migration 0024.
   */
  resourceId: z.string().min(1),
  ownerId: z.string().min(1).nullable(),
  name: z.string().min(1),
  kind: ConnectionKindSchema,
  config: z.record(z.string(), z.unknown()),
  /**
   * #2 L13b — the per-dispatch override ALLOWLIST: the `config` keys a node may
   * override via its `${}`-bound `connectionParams` (resolved at dispatch,
   * shallow-merged over `config` — the static value IS the default). Declared
   * on the CONNECTION, not the node, because connections can be shared
   * (null-owner) and carry a secret: without the owner's opt-in per key, a
   * borrower node could override e.g. `baseUrl` and point the decrypted
   * credential at a hostile host. Names only in v1 — richer metadata
   * (types/defaults) is a widening, not a break. `.default([])` is the READ
   * heal for pre-L13b rows/exports and is fail-closed here (an absent
   * allowlist declares NOTHING overridable); the WRITE body must NOT inherit
   * this default — Zod applies a `.default()` even through `.partial()`, so a
   * defaulted PATCH field would silently reset a stored allowlist to `[]`
   * (see `routes/connections.ts`).
   *
   * Parameters are NON-secret by design: the dispatch merge refuses any
   * resolved value that is `{$secret:…}`-marker-shaped (executor). Connection
   * `config` itself carries no secret sinks today (see the A10
   * marker-subsumption note below) — if A11/S4 ever adds them, the merge must
   * also refuse a declared parameter naming a sink path.
   */
  parameters: z.array(z.string().min(1)).default([]),
  /**
   * #1477 — what the connection is for, and its tags (ADF's linked-service
   * Description and Annotations). Unbounded on READ, like a pipeline version's:
   * the bounds are the WRITE rules (`ConnectionMetadataWriteSchema`), which the
   * repo layer applies on every create and patch — the route, an import and a
   * git apply alike. The DB columns are NOT NULL with a DEFAULT, so the
   * `.default()`s here only ever fill a file written before the fields existed,
   * where "none" is the true value.
   */
  description: z.string().default(''),
  annotations: z.array(z.string()).default([]),
  secretRef: z.string().min(1).nullable(),
  /**
   * #3 G8a — secret-readiness (see `SecretStatusSchema`) + operator enable flag.
   * BOTH server-maintained and REQUIRED with NO `.default()`: an absent stored
   * value must fail loudly at this read boundary, never be manufactured as a
   * benign default (the #473 lesson — the same fail-closed shape as `resourceId`
   * and the merge-gate's "a `gh` failure is never CI-green"). Derived on every
   * connection write (`deriveSecretStatus`); the 0030 migration backfills every
   * existing row. `enabled` defaults truthfully to `true` for pre-G8 rows at the
   * DB layer (they were all usable), never here.
   */
  secretStatus: SecretStatusSchema,
  enabled: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Connection = z.infer<typeof ConnectionSchema>;

/** Insert shape: server sets `id`/`createdAt`/`updatedAt`. */
export const NewConnectionSchema = ConnectionSchema.omit({
  id: true,
  // Server-minted, like `id` — no write path (create OR patch) may supply it.
  resourceId: true,
  // #3 G8a — server-derived (`deriveSecretStatus`) / server-set (`enabled`),
  // never client-writable: readiness is a runtime fact, not authoring input.
  // Create sets `enabled: true` + derives `secretStatus`; a toggle/supply flow
  // is G8b.
  secretStatus: true,
  enabled: true,
  createdAt: true,
  updatedAt: true,
});
// `z.input` (not `z.infer`/`z.output`): every `New*` insert type in this
// package uses the PRE-parse type, so a field with `.default()` elsewhere
// stays optional for callers instead of appearing spuriously required.
export type NewConnection = z.input<typeof NewConnectionSchema>;

/**
 * #1477 — the write-body shape of a connection's Description and Annotations,
 * shared by the server's route body and the web form's `ConnectionWriteSchema`
 * so both refuse the same thing. `.optional()`, NEVER `.default()`: the PATCH
 * handler parses the body through `.partial()`, and Zod still applies a default
 * there, so a rename that omits them would silently wipe both (the L13b
 * `parameters` trap). Absent leaves the stored value alone; `createConnection`
 * fills a create's absent keys from `NewConnectionSchema`'s read defaults.
 */
export const ConnectionMetadataWriteShape = {
  description: z
    .string()
    .max(DESCRIPTION_MAX_CHARS, {
      message: `the description can be at most ${DESCRIPTION_MAX_CHARS} characters`,
    })
    .optional(),
  annotations: annotationsWriteSchema('connection').optional(),
};

/**
 * #1477 — the same rules as one object, for the repo layer: every write path
 * (the route, an import, a git apply) reaches `createConnection` /
 * `updateConnection`, so the bounds are enforced there once rather than only on
 * the HTTP body — as a pipeline version's are by its write schema.
 */
export const ConnectionMetadataWriteSchema = z.object(ConnectionMetadataWriteShape);

/**
 * Client-facing projection with `secretRef` stripped, so a value never
 * reveals which secret record backs a connection. NOTE (deferred decision,
 * per the ticket): whether `config` itself can carry secret-adjacent values
 * for some connector kinds is NOT resolved here — today `config` is assumed
 * non-secret for every kind, matching the architecture doc's "secrets
 * referenced, never inlined." Revisit if a future connector kind's config
 * needs a secret-shaped field.
 *
 * A10 marker-subsumption note (item 7 / S4): when that revisit lands (the
 * `fs`/S3 connectors A11/A14, NOT item 7), the resolution is the SAME
 * `{$secret:name}` marker the unified secret model already uses at a node's
 * config sink (`ActivityCatalogEntry.secretSinkFields`) — one mechanism across
 * node config and connection config, rather than more `secretRef` columns. Item
 * 7 records the mechanism; it does not build the connection-config sink.
 */
export const ConnectionPublicSchema = ConnectionSchema.omit({ secretRef: true });
export type ConnectionPublic = z.infer<typeof ConnectionPublicSchema>;

/**
 * #1191 — the result of a "test connection" probe (`ConnectorAdapter.
 * testConnection`), shared FE/BE so the form renders exactly what the adapter
 * returned.
 *
 * `probed` is REQUIRED on success, and that is the whole point of the type.
 * Two of the eight adapters cannot answer a liveness question at all:
 * `agent_cli` deliberately does not spawn (running an arbitrary command as a
 * probe would be an unsafe, costly side effect — see `connectors/agent.ts`),
 * and `http` has nothing to reach when no `baseUrl` is configured. Both of them
 * legitimately return `ok: true` having checked only that the config parses. A
 * bare `{ok:true}` would render as "this connection works", which for an
 * `agent_cli` bound to a command that does not exist is simply false — and a
 * button that lies is worse than no button.
 *
 * So the field is required rather than an optional `probed?: 'liveness'` with
 * liveness as the default: an absent-means-liveness default is the fail-open
 * shape this codebase refuses everywhere else (an absent fact must never be
 * manufactured as the reassuring one). A NEW adapter that only validates its
 * config cannot silently inherit a liveness claim it never made — it will not
 * compile until it says which it did.
 *
 * A failure carries no `probed`: an error sentence already says what was
 * attempted, and there is no reassuring claim to qualify.
 */
export const ConnectionProbeResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    /**
     * `liveness` — the adapter actually reached the thing: opened the socket,
     * ran `select 1`, listed the models, stat-ed the root.
     * `config` — the adapter asserted a VALID CONFIG ONLY and deliberately
     * reached nothing. Truthful, but it proves the settings parse, not that
     * anything is there.
     */
    probed: z.enum(['liveness', 'config']),
  }),
  z.object({ ok: z.literal(false), error: z.string().min(1) }),
]);
export type ConnectionProbeResult = z.infer<typeof ConnectionProbeResultSchema>;
