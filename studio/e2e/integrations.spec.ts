import { expect, test, type Page } from '@playwright/test';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { seedConnection } from './support/seedResources';

/**
 * #1418 OR25 — Settings › Integrations. Switching a concern's default takes
 * effect: picking JSON as the Dataset formats default makes a new dataset on a
 * file-system store open on JSON instead of the shipped Delimited text.
 *
 * The choice is workspace-wide and the e2e server is shared, so every test puts
 * the shipped defaults back afterwards.
 */

const INTEGRATIONS_URL = '/api/workspace/integrations';

async function resetChoices(page: Page): Promise<void> {
  const res = await page.request.put(INTEGRATIONS_URL, { data: { overrides: {}, disabled: {} } });
  expect(res.status()).toBe(200);
}

test.describe('#1418 the Integrations page', () => {
  test.afterEach(async ({ page }) => {
    await resetChoices(page);
  });

  test('lists every concern with its default and a version status', async ({ page }) => {
    const problems = collectPageProblems(page);
    await page.goto('/#/settings/integrations');
    await expect(page.getByRole('heading', { name: 'Integrations', level: 1 })).toBeVisible();
    for (const label of [
      'Connection kinds',
      'Dataset formats',
      'Script runtimes',
      'Transform engines',
      'Alert channels',
      'Storage backends',
      'LLM providers',
      'Quota providers',
      'Host tools',
    ]) {
      await expect(page.getByRole('region', { name: label })).toBeVisible();
    }
    // Node is the server's own runtime, so it is always found.
    const node = page.getByRole('region', { name: 'Host tools' }).getByRole('row', {
      name: /Node\.js/,
    });
    await expect(node.getByText(/^(OK|Update available)$/)).toBeVisible();
    await expectQuiet(page, problems);
  });

  test('switching the Dataset formats default opens a new dataset on it', async ({ page }) => {
    const problems = collectPageProblems(page);
    const storeName = `e2e-integrations-files-${Date.now()}`;
    const storeId = await seedConnection(page, {
      name: storeName,
      kind: 'fs',
      config: { roots: ['/tmp'] },
    });

    await page.goto('/#/settings/integrations');
    const formats = page.getByRole('region', { name: 'Dataset formats' });
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(INTEGRATIONS_URL) && r.request().method() === 'PUT',
    );
    await formats.getByRole('combobox', { name: 'Default' }).selectOption('json');
    expect((await saved).status()).toBe(200);
    await expect(formats.getByRole('row', { name: /JSON \(in use\)/ })).toBeVisible();

    // A new dataset opens on the FIRST store listed, and the suite's database is
    // shared, so the list is narrowed to the store this test owns. The choice
    // itself is read from the real server.
    await page.route(
      (url) => url.pathname === '/api/connections',
      async (route) => {
        const res = await route.fetch();
        const body = (await res.json()) as { items: { id: string }[] };
        await route.fulfill({
          response: res,
          json: { items: body.items.filter((c) => c.id === storeId), nextCursor: null },
        });
      },
    );

    const choices = page.waitForResponse((r) => r.url().endsWith(`${INTEGRATIONS_URL}/choices`));
    await page.goto('/#/manage/datasets');
    await page.getByRole('heading', { name: 'Datasets' }).waitFor();
    await choices;
    await page.getByRole('button', { name: 'New dataset' }).click();
    const form = page.getByRole('form', { name: 'Dataset form' });
    await expect(form.getByLabel('Store')).toHaveValue(storeId);
    await expect(form.getByLabel('Kind', { exact: true })).toHaveValue('json');
    await expectQuiet(page, problems);
  });
});
