-- #1402 OR11 — alerts (spec `studio/docs/2026-11-30-foundation-alerts.md`).
--
-- `alert_channels`: where an alert goes. The credential is a standalone secret
-- named by `secret_name` (owner-scoped, resolved at send time), so no secret
-- column lives here.
-- `alert_rules`: when to send, for one pipeline (`pipeline_id`) or the whole
-- workspace (NULL). Deleting a pipeline deletes its rules; a channel still
-- named by a rule cannot be deleted (RESTRICT, a 409).
-- `alert_deliveries`: the delivery log. `(rule_id, run_id)` is UNIQUE, so a
-- rule alerts a run at most once (the long-run sweep re-finds the same run
-- every tick). Rule and channel names are copied in, and their ids go NULL on
-- delete, so the log outlives them. A run's deliveries go with the run.

CREATE TABLE alert_channels (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  config TEXT NOT NULL,
  secret_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX alert_channels_owner_id_idx ON alert_channels (owner_id);

CREATE TABLE alert_rules (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  pipeline_id TEXT REFERENCES pipelines (id) ON DELETE CASCADE,
  "on" TEXT NOT NULL,
  duration_ms INTEGER,
  channel_id TEXT NOT NULL REFERENCES alert_channels (id) ON DELETE RESTRICT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX alert_rules_owner_id_idx ON alert_rules (owner_id);
CREATE INDEX alert_rules_channel_id_idx ON alert_rules (channel_id);

CREATE TABLE alert_deliveries (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  rule_id TEXT REFERENCES alert_rules (id) ON DELETE SET NULL,
  rule_name TEXT NOT NULL,
  channel_id TEXT REFERENCES alert_channels (id) ON DELETE SET NULL,
  channel_name TEXT NOT NULL,
  channel_kind TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE UNIQUE INDEX alert_deliveries_rule_id_run_id_idx ON alert_deliveries (rule_id, run_id);
CREATE INDEX alert_deliveries_owner_created_idx ON alert_deliveries (owner_id, created_at);
CREATE INDEX alert_deliveries_run_id_idx ON alert_deliveries (run_id);
