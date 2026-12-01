-- #1410 OR19 — indexes for the hot reads that had none. Each one's query plan
-- is pinned by `src/db/__tests__/hygiene-indexes.test.ts`, against the real repo
-- read it serves.
--
-- `run_events (type, ts)`: the AI activity aggregate (`repo/ai-activity.ts`),
-- polled every 5 s, filters events by type and window across ALL runs.
CREATE INDEX run_events_type_ts_idx ON run_events (type, ts);

-- `runs (owner_id, started_at, id)`: the runs list orders by `started_at DESC,
-- id DESC` inside one owner. With only `runs_owner_id_idx` every page sorted the
-- owner's whole history in a temp b-tree to return 50 rows.
CREATE INDEX runs_owner_started_idx ON runs (owner_id, started_at, id);

-- `runs (trigger_id, status, queued_at)`: the admission-queue head pick
-- (`nextQueuedRunForTrigger`). `rowid`, its tie-break, rides at the end of every
-- index, so the whole `ORDER BY queued_at, rowid` is served by the index.
CREATE INDEX runs_trigger_status_queued_idx ON runs (trigger_id, status, queued_at);

-- `triggers (owner_id, mode)`: the events fan-out lists one owner's event-mode
-- triggers on every `POST /api/events`.
CREATE INDEX triggers_owner_mode_idx ON triggers (owner_id, mode);

-- `webhook_deliveries (run_id)`: the runs list's Triggered by column asks, per
-- row, whether a webhook delivery started that run; without it every listed run
-- scanned the whole delivery ledger.
CREATE INDEX webhook_deliveries_run_id_idx ON webhook_deliveries (run_id);
