-- #1418 OR25 — `workspace_integrations`, a workspace's integration choices:
-- the option it picked as a concern's default (`overrides`, concern → option
-- id) and the options it turned off (`disabled`, concern → option ids). Two
-- JSON columns, as `IntegrationChoices` holds two objects (the #473 parity
-- rule). One row per owner, like `workspace_settings`; a workspace with no row
-- reads the shipped defaults with everything on.

CREATE TABLE workspace_integrations (
  owner_id TEXT PRIMARY KEY,
  overrides TEXT NOT NULL DEFAULT '{}',
  disabled TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
