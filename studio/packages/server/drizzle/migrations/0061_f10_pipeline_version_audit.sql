-- F10: immutable version audit facts. Existing versions and non-interactive
-- mints have no authenticated author or operator note, so NULL is truthful and
-- needs no synthetic backfill. The existing no-update trigger covers both.
ALTER TABLE pipeline_versions ADD COLUMN author_id TEXT;
ALTER TABLE pipeline_versions ADD COLUMN change_note TEXT;
