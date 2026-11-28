-- #1483 — `triggers.version_binding`, how a fire picks the version it runs:
-- `pin` (the stored `pipeline_version_id` itself), `latest` (the newest saved
-- version of that version's pipeline) or `live` (its published version).
--
-- NOT NULL with a `pin` default: every trigger that exists before this column
-- keeps running exactly the version it is bound to, so nothing changes
-- behaviour on upgrade. A new trigger's default (`live` / `latest`) is chosen by
-- the create route, never by this column. The CHECK is the runtime gate on the
-- value set, as for `triggers.mode`.

ALTER TABLE triggers ADD COLUMN version_binding TEXT NOT NULL DEFAULT 'pin' CHECK (version_binding IN ('pin', 'latest', 'live'));
