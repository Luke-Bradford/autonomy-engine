-- #1484 OR35 M4 — `runs.rerun_kind`, WHICH rerun a row with `rerun_of` is:
-- `from_failed` (the reseed: it resumes from the failure and copies what had
-- succeeded) or `full` (the plain Rerun: a fresh run of the same version that
-- copies nothing). `null` on an original run. `from_activity` (a rerun from a
-- chosen activity: that activity and everything downstream re-run, the
-- successful work upstream of it is copied) is in the set from the start, so its
-- slice needs no table rebuild to widen the CHECK.
--
-- `rerun_of` alone cannot tell them apart, and the rerun spec asks for this
-- discriminator rather than a second meaning on that column. Before this column
-- only rerun-from-failed existed, so every row that already has a `rerun_of`
-- is one. The CHECK is the runtime gate on the value set, as for `runs.status`.

ALTER TABLE runs ADD COLUMN rerun_kind TEXT CHECK (rerun_kind IN ('from_failed', 'from_activity', 'full'));

UPDATE runs SET rerun_kind = 'from_failed' WHERE rerun_of IS NOT NULL;
