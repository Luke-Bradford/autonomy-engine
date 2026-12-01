import { and, eq, isNotNull, sql } from 'drizzle-orm';
import {
  NewSecretSchema,
  SecretSchema,
  type NewSecret,
  type Secret,
  type Paginated,
} from '@autonomy-studio/shared';
import { secrets } from '../db/schema.js';
import { newId } from './ids.js';
import { afterCursor, nameContains, pageOrder, toPage, type PageArgs } from './pagination.js';
import type { Db } from './types.js';

/**
 * Stores an already-encrypted blob (`ciphertext`, produced by
 * `../secrets/secrets.ts`'s `encrypt()`) under a stable `ref`. This module
 * never sees plaintext and never validates ciphertext contents — it is a
 * pure key/value store keyed by `ref` (unique).
 */
export function createSecret(db: Db, input: NewSecret): Secret {
  const parsed = NewSecretSchema.parse(input);
  const row: Secret = {
    id: newId('sec'),
    ...parsed,
    createdAt: Date.now(),
  };
  db.insert(secrets).values(row).run();
  return SecretSchema.parse(row);
}

export function getSecret(db: Db, id: string): Secret | null {
  const row = db.select().from(secrets).where(eq(secrets.id, id)).get();
  return row ? SecretSchema.parse(row) : null;
}

/** The lookup `Connection.secretRef` resolution actually uses. */
export function getSecretByRef(db: Db, ref: string): Secret | null {
  const row = db.select().from(secrets).where(eq(secrets.ref, ref)).get();
  return row ? SecretSchema.parse(row) : null;
}

export function listSecrets(db: Db): Secret[] {
  return db
    .select()
    .from(secrets)
    .all()
    .map((row) => SecretSchema.parse(row));
}

/**
 * The STANDALONE secrets for one owner (item 7 / S1) — the surface `GET
 * /api/secrets` exposes. Filters `name IS NOT NULL` so a connection-owned
 * secret (minted internally, `name`/`ownerId` = `NULL`) is never listed here:
 * those are managed only through the connection they belong to. Owner-scoped,
 * mirroring `listConnections`.
 */
export function listNamedSecrets(db: Db, ownerId: string): Secret[] {
  return db
    .select()
    .from(secrets)
    .where(and(eq(secrets.ownerId, ownerId), isNotNull(secrets.name)))
    .all()
    .map((row) => SecretSchema.parse(row));
}

/**
 * The paginated form of `listNamedSecrets` — the surface `GET /api/secrets`
 * exposes (#534). Same owner-scope + `name IS NOT NULL` filter (a
 * connection-owned secret is never listed), keyset over `created_at ASC, id
 * ASC`. A SEPARATE fn from `listNamedSecrets` (not a changed return type):
 * pagination is its own bounded query, and `listNamedSecrets` stays the
 * array-returning form the repo tests exercise.
 */
export function listNamedSecretsPage(
  db: Db,
  ownerId: string,
  args: PageArgs,
  opts: { q?: string } = {},
): Paginated<Secret> {
  const rows = db
    .select()
    .from(secrets)
    .where(
      and(
        eq(secrets.ownerId, ownerId),
        isNotNull(secrets.name),
        args.cursor ? afterCursor(secrets.createdAt, secrets.id, args.cursor) : undefined,
        nameContains(secrets.name, opts.q),
      ),
    )
    .orderBy(...pageOrder(secrets.createdAt, secrets.id))
    .limit(args.limit + 1)
    .all()
    .map((row) => SecretSchema.parse(row));
  return toPage(rows, args.limit);
}

/**
 * DISPATCH-time resolution (item 7 / S3) of a `{ "$secret": "<name>" }` marker:
 * the ONE standalone secret named `name` owned by `ownerId`. Owner-scoped by
 * construction — a node can only ever reach a secret its run's owner holds, and
 * NEVER a connection-owned secret (those carry `name = NULL`, so a name lookup
 * cannot match one). `ownerId` is required (non-null): a null-owner run has no
 * owner namespace to resolve within, and the executor short-circuits before
 * calling this. Mirrors `listNamedSecrets`' owner scope.
 *
 * The name comparison collates `NOCASE` (#533): `{ "$secret": "Stripe-Key" }`
 * resolves the secret stored as `"stripe-key"`. This MATCHES the unique index
 * (`schema.ts` `secrets_owner_name_idx`, also `name COLLATE NOCASE`) — the index
 * guarantees at most one case-variant row per owner, so this `.get()` is
 * deterministic (an owner cannot have two rows a fold would both match).
 * `ownerId` compares BINARY (exact) — it is an opaque machine id, not folded.
 */
export function getSecretByName(db: Db, name: string, ownerId: string): Secret | null {
  const row = db
    .select()
    .from(secrets)
    .where(and(eq(secrets.ownerId, ownerId), sql`${secrets.name} = ${name} COLLATE NOCASE`))
    .get();
  return row ? SecretSchema.parse(row) : null;
}

/** Rotation: replaces the ciphertext under the same stable `ref` so every
 * `Connection.secretRef` pointing at it keeps resolving. */
export function updateSecretCiphertext(db: Db, id: string, ciphertext: string): Secret | null {
  const existing = getSecret(db, id);
  if (!existing) return null;
  const updated = SecretSchema.parse({ ...existing, ciphertext });
  db.update(secrets).set(updated).where(eq(secrets.id, id)).run();
  return updated;
}

export function deleteSecret(db: Db, id: string): boolean {
  const result = db.delete(secrets).where(eq(secrets.id, id)).run();
  return result.changes > 0;
}
