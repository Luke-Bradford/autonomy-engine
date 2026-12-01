import { expect, type Page } from '@playwright/test';

/**
 * #1410 OR19 — every trigger the caller owns, read over the REST API.
 *
 * `GET /api/triggers` is keyset-paginated (`{ items, nextCursor }`), and the
 * shared e2e database holds more triggers than one page, so a spec that looks
 * its trigger up by name has to walk every page: the newest trigger is on the
 * LAST one. The row type is the spec's own, as before.
 */
export async function listAllTriggers<T>(page: Page): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
    const res = await page.request.get(`/api/triggers?limit=100${query}`);
    expect(res.status(), `GET /api/triggers → ${await res.text()}`).toBe(200);
    const body = (await res.json()) as { items: T[]; nextCursor: string | null };
    all.push(...body.items);
    cursor = body.nextCursor;
  } while (cursor !== null);
  return all;
}
