import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { fireAndSettle, nodeById, openSeededCanvas } from './support/seedDoc';
import { properties } from './support/panels';
import { seedConnection, seedDataset } from './support/seedResources';
import { versionDocs } from './support/versions';

/**
 * #1573 S3 — ADF's "Add dynamic content" on a typed field. Copy's Write
 * behaviour is a choice; its ƒx toggle swaps the choice for one line of `${}`
 * text. Set to `${params.mode}`, with the param's default Overwrite, the
 * version saves and the run overwrites rather than appends.
 */
test.describe('#1573 S3 — ƒx dynamic content', () => {
  test('Write behaviour as ${params.mode} saves and runs with the param', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const problems = collectPageProblems(page);
    // `realpathSync`: macOS `/var` is a symlink, and roots compare REAL paths.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'e2e-1573-s3-')));
    try {
      const dbPath = join(root, 'crm.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE incoming (id INTEGER, name TEXT);
        INSERT INTO incoming VALUES (2, 'Bea'), (3, 'Cal');
        CREATE TABLE customers (id INTEGER, name TEXT);
        INSERT INTO customers VALUES (1, 'Ann'), (2, 'Bee');
      `);
      db.close();
      const conn = await seedConnection(page, {
        name: 'e2e 1573 s3 crm',
        kind: 'sqlite',
        config: { roots: [root], path: dbPath, writable: true },
      });
      const sink = await seedDataset(page, {
        name: 'e2e 1573 s3 customers',
        kind: 'table',
        connectionId: conn,
        config: { table: 'customers' },
        columns: [
          { name: 'id', type: 'integer', nullable: true },
          { name: 'name', type: 'string', nullable: true },
        ],
      });
      const pipelineId = await openSeededCanvas(page, 'e2e 1573 s3 dynamic mode', {
        params: [{ name: 'mode', type: 'string', required: false, default: 'overwrite' }],
        nodes: [
          {
            id: 'copy1',
            type: 'copy',
            config: {
              mapping: [
                { source: 'id', sink: 'id', type: 'integer' },
                { source: 'name', sink: 'name', type: 'string' },
              ],
              mode: 'append',
            },
            connectionIds: { source: conn, sink: conn },
            datasetIds: { sink },
            inlineDatasets: { source: { kind: 'table', config: { table: 'incoming' } } },
            position: { x: 0, y: 0 },
          },
        ],
        edges: [],
      });

      await nodeById(page, 'copy1').click();
      const pane = properties(page);
      await pane.getByRole('tab', { name: 'Sink', exact: true }).click();
      await expect(pane.getByRole('combobox', { name: 'Write behaviour' })).toBeVisible();
      // A literal-only field shows its toggle disabled.
      await expect(
        pane.getByRole('button', { name: 'Dynamic content for Pre-copy script' }),
      ).toBeDisabled();

      // By keyboard: the toggle presses with Space and keeps focus, and Tab
      // reaches the expression box.
      const fx = pane.getByRole('button', { name: 'Dynamic content for Write behaviour' });
      await expect(fx).toHaveAttribute('aria-pressed', 'false');
      await fx.focus();
      await page.keyboard.press('Space');
      await expect(fx).toHaveAttribute('aria-pressed', 'true');
      await expect(fx).toBeFocused();
      const expression = pane.getByRole('textbox', { name: 'Write behaviour' });
      await expect(pane.getByRole('combobox', { name: 'Write behaviour' })).toHaveCount(0);
      await expression.fill('${params.mode}');

      // A CSS selector, so the dock's element: a `<section>` is a region by its
      // implicit role, which `[role="region"]` does not match.
      const axe = await new AxeBuilder({ page })
        .include('section.property-panel[aria-label="Properties"]')
        .analyze();
      expect(axe.passes.length).toBeGreaterThan(0);
      expect(axe.violations).toEqual([]);

      await pane.getByRole('button', { name: 'Apply config' }).click();
      await page.getByRole('button', { name: 'Save version' }).click();
      await expect(page.locator('.notice')).toHaveText('Saved v2.');
      const versions = (await (
        await versionDocs(page, `/api/pipelines/${encodeURIComponent(pipelineId)}`)
      ).json()) as { id: string; version: number; nodes: Record<string, unknown>[] }[];
      const latest = versions.sort((a, b) => b.version - a.version)[0]!;
      const copy = latest.nodes.find((n) => n['id'] === 'copy1')!;
      expect(copy['config']).toMatchObject({ mode: '${params.mode}' });

      const runId = await fireAndSettle(page, latest.id, 'e2e 1573 s3 run');
      const run = await (await page.request.get(`/api/runs/${encodeURIComponent(runId)}`)).json();
      expect(run.status, `run: ${JSON.stringify(run)}`).toBe('success');
      const back = new DatabaseSync(dbPath, { readOnly: true });
      try {
        // Overwrite, from the param: the incoming rows alone, Ann gone.
        expect(back.prepare('SELECT id, name FROM customers ORDER BY id').all()).toEqual([
          { id: 2, name: 'Bea' },
          { id: 3, name: 'Cal' },
        ]);
      } finally {
        back.close();
      }

      // Reopened, the saved expression shows in ƒx mode.
      await page.reload();
      await nodeById(page, 'copy1').click();
      await properties(page).getByRole('tab', { name: 'Sink', exact: true }).click();
      await expect(properties(page).getByRole('textbox', { name: 'Write behaviour' })).toHaveValue(
        '${params.mode}',
      );

      await expectQuiet(page, problems);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
