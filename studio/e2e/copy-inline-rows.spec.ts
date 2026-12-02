import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Page } from '@playwright/test';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { fireAndSettle, nodeById, openSeededCanvas } from './support/seedDoc';
import { problemsToggle, properties } from './support/panels';
import { seedConnection, seedDataset } from './support/seedResources';
import { versionDocs } from './support/versions';

/**
 * #1600 OR41 C2b — a rows Copy from Inline rows (activity catalogue §4.1's
 * Inline source): the rows are written in the Source tab as a JSON array of
 * objects, previewed, saved, and copied into a table by a real run, at
 * 1440x900. They are read by no store, so the source end keeps its connection
 * and nothing is read from it.
 */

const sourceTab = (page: Page) =>
  properties(page).getByRole('tab', { name: 'Source', exact: true });

test.describe('#1600 C2b — Inline rows', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('rows written in the Source tab preview, save and land in the sink table', async ({
    page,
  }) => {
    const problems = collectPageProblems(page);
    // `realpathSync`: macOS `/var` is a symlink, and roots compare REAL paths.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'e2e-1600-c2b-')));
    try {
      const dbPath = join(root, 'warehouse.db');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE orders (id INTEGER); CREATE TABLE stage (id INTEGER, name TEXT);');
      db.close();
      const conn = await seedConnection(page, {
        name: 'e2e 1600 c2b warehouse',
        kind: 'sqlite',
        config: { roots: [root], path: dbPath, writable: true },
      });
      const sink = await seedDataset(page, {
        name: 'e2e 1600 c2b stage',
        kind: 'table',
        connectionId: conn,
        config: { table: 'stage' },
        columns: [
          { name: 'id', type: 'integer', nullable: true },
          { name: 'name', type: 'string', nullable: true },
        ],
      });
      const pipelineId = await openSeededCanvas(page, 'e2e 1600 c2b inline rows', {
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
            inlineDatasets: { source: { kind: 'table', config: { table: 'orders' } } },
            position: { x: 0, y: 0 },
          },
        ],
      });

      await nodeById(page, 'copy1').click();
      await sourceTab(page).click();
      const pane = properties(page);
      const use = pane.getByRole('combobox', { name: 'Use' });
      await use.selectOption('inline');
      await expect(use.locator('option:checked')).toHaveText('Inline rows');
      // No store is read: the table fields are gone.
      await expect(pane.getByRole('textbox', { name: 'Table' })).toHaveCount(0);

      const rows = pane.getByRole('textbox', { name: /^Rows/ });
      await expect(rows).toBeInViewport();
      // It takes dynamic content (ⓕ), and has a `?`.
      await expect(pane.getByRole('button', { name: 'Insert reference into Rows' })).toHaveCount(1);
      await expect(pane.getByLabel('About Rows', { exact: true })).toHaveCount(1);
      await rows.fill('[{"id": 1, "name": "Ada"}, {"id": 2}]');

      // Preview reads the rows themselves.
      const previewRows = pane.getByRole('table', { name: 'Preview rows' });
      await pane.getByRole('button', { name: 'Preview data' }).click();
      await expect(pane.getByText('2 rows', { exact: true })).toBeVisible();
      await expect(previewRows.locator('thead th')).toHaveText(['id', 'name']);

      await expect(problemsToggle(page)).not.toHaveText(/[1-9]/);
      await page.getByRole('button', { name: 'Save version' }).click();
      await expect(page.locator('.notice')).toHaveText('Saved v2.');
      const versions = (await (
        await versionDocs(page, `/api/pipelines/${encodeURIComponent(pipelineId)}`)
      ).json()) as {
        id: string;
        version: number;
        catalogVersion: number;
        nodes: Record<string, unknown>[];
      }[];
      const latest = versions.sort((a, b) => b.version - a.version)[0]!;
      expect(latest.catalogVersion).toBe(95); // #1788 OR41 C6f-3b — partitioned reads
      expect(latest.nodes.find((n) => n['id'] === 'copy1')!['inlineDatasets']).toEqual({
        source: { kind: 'inline', config: { content: '[{"id": 1, "name": "Ada"}, {"id": 2}]' } },
      });

      const runId = await fireAndSettle(page, latest.id, 'e2e 1600 c2b run');
      const run = await (await page.request.get(`/api/runs/${encodeURIComponent(runId)}`)).json();
      expect(run.status, `run: ${JSON.stringify(run)}`).toBe('success');
      const check = new DatabaseSync(dbPath);
      expect(check.prepare('SELECT id, name FROM stage ORDER BY id').all()).toEqual([
        { id: 1, name: 'Ada' },
        { id: 2, name: null },
      ]);
      check.close();
      await expectQuiet(page, problems);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
