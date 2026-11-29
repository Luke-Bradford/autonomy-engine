-- #1404 (OR13 S1): add the `s3` STORE connector to the `connections.kind` enum.
--
-- 0038's table-recreate, run again for the same reason: Drizzle emits
-- `ConnectionKindSchema` as a SQL CHECK constraint and SQLite has no
-- `ALTER TABLE ... ALTER CONSTRAINT`. Its notes still hold: `PRAGMA foreign_keys`
-- is OFF around the batch (`db/migrate.ts`), so the DROP cascades nothing, and the
-- column list is spelled out on both sides of the copy.
--
-- The column set is 0038's plus 0046's `description` and `annotations`, checked
-- against `db/schema.ts`'s `connections` table: fourteen columns, two indexes.
--
-- NO BACKFILL: no row can carry `kind = 's3'` before this widens the CHECK, so
-- no stored `secret_status` predates `s3` joining `SECRET_REQUIRING_CONNECTION_KINDS`.

CREATE TABLE connections_new (
  id TEXT PRIMARY KEY,
  resource_id TEXT,
  owner_id TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('anthropic_api', 'openai_api', 'ollama', 'agent_cli', 'http', 'fs', 'sqlite', 'postgres', 's3')),
  config TEXT NOT NULL,
  parameters TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL DEFAULT '',
  annotations TEXT NOT NULL DEFAULT '[]',
  secret_ref TEXT REFERENCES secrets (ref) ON DELETE RESTRICT,
  secret_status TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO connections_new
  (id, resource_id, owner_id, name, kind, config, parameters, description, annotations, secret_ref, secret_status, enabled, created_at, updated_at)
SELECT
  id, resource_id, owner_id, name, kind, config, parameters, description, annotations, secret_ref, secret_status, enabled, created_at, updated_at
FROM connections;

DROP TABLE connections;

ALTER TABLE connections_new RENAME TO connections;

CREATE INDEX IF NOT EXISTS connections_owner_id_idx ON connections (owner_id);
CREATE UNIQUE INDEX IF NOT EXISTS connections_owner_resource_id_idx ON connections (owner_id, resource_id);
