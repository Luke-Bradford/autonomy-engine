import { eq } from 'drizzle-orm';
import { IntegrationChoicesSchema, type IntegrationChoices } from '@autonomy-studio/shared';
import { workspaceIntegrations } from '../db/schema.js';
import type { Db } from './types.js';

/**
 * #1418 OR25 — a workspace's integration choices. Persists and decodes SHAPE
 * only; the route checks the option ids against the registry, so a row that
 * names an option a later release dropped still reads (the view ignores it).
 */
export function getIntegrationChoices(
  db: Db,
  ownerId: string,
): { choices: IntegrationChoices; stored: boolean } {
  const row = db
    .select()
    .from(workspaceIntegrations)
    .where(eq(workspaceIntegrations.ownerId, ownerId))
    .get();
  if (row === undefined) return { choices: { overrides: {}, disabled: {} }, stored: false };
  return {
    choices: IntegrationChoicesSchema.parse({ overrides: row.overrides, disabled: row.disabled }),
    stored: true,
  };
}

/** Writes the whole document: an upsert on the owner's one row. */
export function putIntegrationChoices(db: Db, ownerId: string, input: IntegrationChoices): void {
  const columns = IntegrationChoicesSchema.parse(input);
  const now = Date.now();
  db.insert(workspaceIntegrations)
    .values({ ownerId, ...columns, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: workspaceIntegrations.ownerId,
      set: { ...columns, updatedAt: now },
    })
    .run();
}
