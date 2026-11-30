-- #1408 OR17 — the storage-event trigger: the `storage_event` mode, its
-- `storage_event` watch column on `triggers`, and the two tables a poll keeps
-- (which files it has seen, and whether this watch has taken its baseline).
--
-- PART 1 — recreate `triggers`, because SQLite cannot widen a CHECK in place
-- (the procedure 0019 used: CREATE the new shape, copy, DROP, RENAME, recreate
-- the indexes). `runMigrations` turns `PRAGMA foreign_keys` OFF around the
-- batch, so the DROP does not fire `runs.trigger_id`'s SET NULL or the CASCADE
-- of the tables that hang off a trigger.
--
-- `storage_event` is nullable with no default: NULL is the honest value for
-- every existing row, as `window` was in 0019.

CREATE TABLE triggers_new (
  id TEXT PRIMARY KEY,
  owner_id TEXT,
  name TEXT NOT NULL,
  pipeline_version_id TEXT REFERENCES pipeline_versions (id) ON DELETE CASCADE,
  params TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('manual', 'schedule', 'webhook', 'event', 'continuous', 'tumbling', 'storage_event')),
  schedule TEXT,
  recurrence TEXT,
  webhook TEXT,
  event TEXT,
  window TEXT,
  storage_event TEXT,
  concurrency TEXT NOT NULL,
  run_windows TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resource_id TEXT,
  version_binding TEXT NOT NULL DEFAULT 'pin' CHECK (version_binding IN ('pin', 'latest', 'live'))
);

INSERT INTO triggers_new
  (id, owner_id, name, pipeline_version_id, params, mode, schedule, recurrence, webhook, event, window, concurrency, run_windows, enabled, created_at, updated_at, resource_id, version_binding)
SELECT
  id, owner_id, name, pipeline_version_id, params, mode, schedule, recurrence, webhook, event, window, concurrency, run_windows, enabled, created_at, updated_at, resource_id, version_binding
FROM triggers;

DROP TABLE triggers;

ALTER TABLE triggers_new RENAME TO triggers;

CREATE INDEX IF NOT EXISTS triggers_pipeline_version_id_idx ON triggers (pipeline_version_id);
CREATE INDEX IF NOT EXISTS triggers_owner_id_idx ON triggers (owner_id);
CREATE UNIQUE INDEX IF NOT EXISTS triggers_owner_resource_id_idx ON triggers (owner_id, resource_id);

-- PART 2 — a watch's baseline. `config_epoch` is the hash of the watch
-- (connection, folder, file name, subfolders), so editing it starts a new
-- epoch, and the first poll under an epoch with no row here records what is
-- already in the folder without firing.
CREATE TABLE storage_event_baselines (
  trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
  config_epoch TEXT NOT NULL,
  taken_at INTEGER NOT NULL,
  PRIMARY KEY (trigger_id, config_epoch)
);

-- PART 3 — the files a watch has seen. `version` is the file's size and
-- modified time; a new path, or a path whose version changed, fires once. A
-- path gone from the folder loses its row, so a file that comes back fires.
CREATE TABLE storage_event_objects (
  trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
  config_epoch TEXT NOT NULL,
  path TEXT NOT NULL,
  version TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (trigger_id, config_epoch, path)
);
