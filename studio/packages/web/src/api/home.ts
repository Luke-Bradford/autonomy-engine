import { HomeSummarySchema, type HomeSummary } from '@autonomy-studio/shared';
import { apiFetch } from './client';

/**
 * #1399 OR8 — the Home page's tiles, lists and first-run checklist, one
 * owner-scoped read. Windows are resolved by the server against its own clock.
 */
export function fetchHomeSummary(signal?: AbortSignal): Promise<HomeSummary> {
  return apiFetch('/api/home', { schema: HomeSummarySchema, signal });
}
