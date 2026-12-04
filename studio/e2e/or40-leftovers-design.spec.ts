import { expect, test } from '@playwright/test';
import {
  computedStyles as styles,
  DENSITIES,
  DESIGN_RUNS,
  expectAppearance,
  preferAppearance,
} from './support/appearance';
import { editorMenuItem } from './support/canvas';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { childGaps } from './support/gaps';
import { chooseRowAction } from './support/rowMenu';
import { seedTrigger, seedVersion, type SeedDoc } from './support/seedDoc';
import { fluentRootReady } from './support/theme';
import { offRampText } from './support/typeRamp';
import { revealRow } from './support/windowedRows';

/**
 * #1666 — the OR40 leftovers that are measured here, at 1440x900 in compact
 * light and comfortable dark: the Triggers page's fire notice (no browser
 * margin on its paragraphs), the secret card's prose (no trailing colon), the
 * version history's empty-state hint (no margin) and the pipeline filter as a
 * `FilterPill`.
 */

const HOLD: SeedDoc = {
  nodes: [{ id: 'hold', type: 'wait', config: { seconds: '${1}' }, position: { x: 0, y: 0 } }],
};

for (const { density, theme } of DESIGN_RUNS) {
  const d = density as (typeof DENSITIES)[number];

  test(`#1666 — fire notice, secret card, empty history and the pipeline filter pill (${density} ${theme})`, async ({
    page,
  }) => {
    const problems = collectPageProblems(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await preferAppearance(page, theme, d);
    const stamp = `${density}-${String(Date.now())}`;

    // --- Fire notice and secret card on Manage → Triggers --------------------
    const mine = `e2e-1666-${stamp}`;
    const { pipelineId, pipelineVersionId } = await seedVersion(page, mine, HOLD);
    await seedTrigger(page, pipelineVersionId, `t1666-hook-${stamp}`, {
      mode: 'webhook',
      webhook: { secretRef: 'e2e_1666_unprovisioned' },
      enabled: false,
    });
    await seedTrigger(page, pipelineVersionId, `t1666-fire-${stamp}`);
    await page.goto(`/#/manage/triggers?pipeline=${encodeURIComponent(pipelineId)}`);
    await page.getByRole('heading', { name: 'Triggers' }).waitFor();
    await fluentRootReady(page);
    await expectAppearance(page, theme, d);

    // The pipeline filter is a pill: "Pipeline: <name>", with a ✕ that clears it.
    const pill = page.getByTestId('trigger-pipeline-filter').locator('.filter-pill');
    await expect(pill).toContainText(mine);
    const pillStyle = await styles(page, ['.filter-pill'], ['border-top-left-radius', 'height']);
    expect(pillStyle['.filter-pill']!['border-top-left-radius']).not.toBe('0px');
    expect(await offRampText(page, d, '[data-testid="trigger-pipeline-filter"]')).toEqual([]);
    await expect(pill.locator('.filter-pill__axis')).toHaveText('Pipeline');

    await revealRow(page.getByRole('button', { name: `Fire now: t1666-fire-${stamp}` }));
    await page.getByRole('button', { name: `Fire now: t1666-fire-${stamp}` }).click();
    const notice = page.locator('.fire-outcomes');
    await expect(notice).toBeVisible();
    const n = await styles(
      page,
      ['.fire-outcomes > p'],
      ['margin-top', 'margin-bottom', 'padding-top'],
    );
    expect(n['.fire-outcomes > p']).toMatchObject({ 'margin-top': '0px', 'margin-bottom': '0px' });
    // Every rendered gap between the notice's parts is on the 4px scale.
    for (const g of (await childGaps(page, '.fire-outcomes')) ?? []) {
      expect(Number(g.slice(1)) % 4, `notice gap ${g}`).toBe(0);
    }

    await chooseRowAction(page, 'Provision webhook secret', `t1666-hook-${stamp}`);
    const reveal = page.locator('.secret-reveal').filter({ hasText: 'Webhook secret for' });
    await expect(reveal).toBeVisible();
    const prose = (await reveal.locator('> p').first().innerText()).trim();
    expect(prose, 'prose').toContain('shown only once');
    expect(prose.endsWith(':'), 'no trailing colon').toBe(false);
    expect(await childGaps(page, '.secret-reveal'), 'secret card').toEqual(['↓8', '↓8', '↓8']);
    // Fire notice → secret card: no browser margin between them (the 13px).
    const between = await reveal.evaluate((card) => {
      const above = document.querySelector('.fire-outcomes')!.getBoundingClientRect();
      return Math.round(card.getBoundingClientRect().top - above.bottom);
    });
    expect(between % 4, 'notice → secret card').toBe(0);
    expect(await offRampText(page, d, '.secret-reveal'), 'secret card: ramp').toEqual([]);

    // The ✕ clears the filter and keeps the page on Triggers.
    await page.getByRole('button', { name: 'Remove Pipeline filter' }).click();
    await expect(page).toHaveURL(/#\/manage\/triggers$/);
    await expect(page.getByTestId('trigger-pipeline-filter')).toHaveCount(0);

    // --- Version history, empty ----------------------------------------------
    const created = await page.request.post('/api/pipelines', {
      data: { name: `e2e-1666-h-${stamp}` },
    });
    expect(created.status()).toBe(201);
    const { id } = (await created.json()) as { id: string };
    await page.goto(`/#/author/pipelines/${encodeURIComponent(id)}`);
    await fluentRootReady(page);
    await (await editorMenuItem(page, /^(Show|Hide) version history/)).click();
    const hint = page.locator('.version-history > .page-hint');
    await expect(hint).toBeVisible();
    const h = await styles(
      page,
      ['.version-history > .page-hint'],
      ['margin-top', 'margin-bottom'],
    );
    expect(h['.version-history > .page-hint']).toMatchObject({
      'margin-top': '0px',
      'margin-bottom': '0px',
    });
    expect(await childGaps(page, '.version-history'), 'heading → hint').toEqual(['↓8']);
    expect(await offRampText(page, d, '.version-history'), 'history: ramp').toEqual([]);

    await expectQuiet(page, problems);
  });
}
