import type { Locator } from '@playwright/test';

/** A table drawing only the rows in view (`useVirtualRows` sets this). */
const WINDOWED_TABLE = 'main table[aria-rowcount]';

/**
 * #1411 OR20 — bring a list row into the DOM before a spec uses it.
 *
 * Past a hundred rows the runs, triggers, audit and activity tables draw only
 * the rows in view, and the e2e database gathers rows across the whole run, so
 * a row a spec looks for by name may not be drawn at the top of the page.
 * This scrolls the page from its END upward, a screen at a time, until the row
 * is attached: lists put a spec's own new rows last (triggers) or first (runs,
 * newest first), so either end finds them in a step or two.
 *
 * It waits first for the row OR a windowed table, so it returns at once when
 * the row is already drawn and never races the list's first load. On a table
 * that draws every row it does nothing.
 */
export async function revealRow(row: Locator): Promise<void> {
  const page = row.page();
  const target = row.first();
  await target.or(page.locator(WINDOWED_TABLE)).first().waitFor();
  if ((await target.count()) > 0) return;
  const main = page.locator('main');
  const toEnd = () =>
    main.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
  // Bounded, and from the end again on reaching the top: a row the spec just
  // created may arrive with the list's next refresh, part way through a pass.
  const deadline = Date.now() + 10_000;
  await toEnd();
  while (Date.now() < deadline) {
    const found = await target
      .waitFor({ state: 'attached', timeout: 250 })
      .then(() => true)
      .catch(() => false);
    if (found) return;
    const moved = await main.evaluate((el) => {
      const before = el.scrollTop;
      el.scrollTop = Math.max(0, before - el.clientHeight);
      return el.scrollTop !== before;
    });
    if (!moved) await toEnd();
  }
  // Not found: the caller's own assertion reports the row missing.
}
