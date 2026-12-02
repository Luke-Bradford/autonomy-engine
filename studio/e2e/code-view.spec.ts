import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { fluentRootReady } from './support/theme';
import { nodeById } from './support/seedDoc';
import { editorMenuItem } from './support/canvas';
import { WIDE_CANVAS } from './support/canvasGraph';
import { versionDocs } from './support/versions';

/**
 * #1573 OR38 — the editor's Code view on the demo's pipeline 3 (Clean and
 * aggregate): the draft as JSON round-trips to the same document, an edited If
 * condition applies to the canvas as one undoable edit, and text the canvas
 * cannot hold is refused on its line. The unit tests own every demo pipeline
 * and every starter template (`demo-code-view.test.ts`, `pipelineCode.test.ts`);
 * this spec owns what the operator sees.
 */

const DEMO_3 = 'Demo — 3 Clean and aggregate';
const CONDITION = '${greater(nodes.count_rejects.output.rows[0].n, 0)}';
const EDITED = '${greater(nodes.count_rejects.output.rows[0].n, 5)}';

interface Seeded {
  pipelines: { name: string; pipelineId: string; versionId: string }[];
}

const DOC_KEYS = [
  'description',
  'annotations',
  'params',
  'variables',
  'outputs',
  'nodes',
  'edges',
  'containers',
] as const;

async function openDemo3(page: Page): Promise<Record<string, unknown>> {
  const res = await page.request.post('/api/demo/seed');
  expect(res.ok(), await res.text()).toBe(true);
  const seeded = (await res.json()) as Seeded;
  const demo = seeded.pipelines.find((p) => p.name === DEMO_3);
  if (demo === undefined) throw new Error('no demo pipeline 3');
  const versions = (await (
    await versionDocs(page, `/api/pipelines/${demo.pipelineId}`)
  ).json()) as Record<string, unknown>[];
  const stored = versions.find((v) => v['id'] === demo.versionId);
  if (stored === undefined) throw new Error('no demo pipeline 3 version');
  await page.goto(`/#/author/pipelines/${encodeURIComponent(demo.pipelineId)}`);
  await fluentRootReady(page);
  await expect(nodeById(page, 'has_rejects')).toBeVisible();
  return Object.fromEntries(DOC_KEYS.map((k) => [k, stored[k]]));
}

/**
 * `shown` is `stored` as the canvas opens it. #1600 C2a (PR 1825): Demo 3's
 * stored Write file (`write_rejects_summary`) opens as Copy · Files as-is ·
 * Inline content, the same text to the same file on the same connection, so the
 * Code view prints that node as its Copy. Every other field is the stored one.
 */
function expectOpenedAs(shown: Record<string, unknown>, stored: Record<string, unknown>): void {
  const WRITE = 'write_rejects_summary';
  type N = Record<string, unknown> & { id: string };
  const shownNodes = shown['nodes'] as N[];
  const storedNodes = stored['nodes'] as N[];
  expect({ ...shown, nodes: shownNodes.filter((n) => n.id !== WRITE) }).toEqual({
    ...stored,
    nodes: storedNodes.filter((n) => n.id !== WRITE),
  });
  const write = storedNodes.find((n) => n.id === WRITE)!;
  expect(write['type']).toBe('file_write');
  const { path, content } = write['config'] as { path: string; content: string };
  const cut = path.lastIndexOf('/');
  expect(shownNodes.map((n) => n.id)).toEqual(storedNodes.map((n) => n.id));
  expect(shownNodes.find((n) => n.id === WRITE)).toMatchObject({
    type: 'copy_files',
    position: write['position'],
    connectionIds: { source: write['connectionId'], sink: write['connectionId'] },
    config: {
      pathType: 'inline',
      content,
      sinkFolder: path.slice(0, cut),
      sinkFileName: path.slice(cut + 1),
      ifExists: 'overwrite',
    },
  });
}

const codeArea = (page: Page) => page.getByRole('textbox', { name: 'Pipeline JSON' });

test.describe('#1573 the Code view', () => {
  test.afterAll(async ({ request }) => {
    const res = await request.delete('/api/demo');
    expect(res.status(), `removing the demo: ${await res.text()}`).toBe(200);
  });

  test('Demo 3 round-trips, an edited If applies as one undo step, and bad text is refused on its line', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    // The If is read on the canvas beside the open Code column. Demo 3 spans
    // 1800px, and a node outside the pane is not drawn at all
    // (`onlyRenderVisibleElements`), so the window leaves the canvas room for it.
    await page.setViewportSize(WIDE_CANVAS);
    const problems = collectPageProblems(page);
    const stored = await openDemo3(page);

    await page.getByRole('button', { name: 'Code', exact: true }).click();
    const column = page.getByTestId('pipeline-code');
    await expect(column).toBeVisible();

    // The JSON is the stored document, field for field, positions included,
    // as the canvas opens it.
    const shown = JSON.parse(await codeArea(page).inputValue()) as Record<string, unknown>;
    expectOpenedAs(shown, stored);
    // And applying it unchanged is no edit.
    await column.getByRole('button', { name: 'Apply' }).click();
    await expect(column.locator('[data-status]:visible')).toHaveText(
      'Nothing to apply: the JSON matches the canvas.',
    );
    await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();

    // The If's condition, edited in JSON and applied, is on the canvas.
    const ifCard = nodeById(page, 'has_rejects');
    await expect(ifCard).toContainText(CONDITION.slice(2, -1));
    await codeArea(page).fill((await codeArea(page).inputValue()).replace(CONDITION, EDITED));
    await column.getByRole('button', { name: 'Apply' }).click();
    await expect(column.locator('[data-status]:visible')).toHaveText(
      'Applied to the canvas. Undo reverts it.',
    );
    await expect(ifCard).toContainText(EDITED.slice(2, -1));
    // One Undo puts it back, on the canvas and in the JSON that follows it.
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(ifCard).toContainText(CONDITION.slice(2, -1));
    await expect(codeArea(page)).toHaveValue(new RegExp(escapeRe(CONDITION)));
    await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();

    // An unknown activity type is refused, on the line that names it.
    const text = await codeArea(page).inputValue();
    const typed = text.replace('"type": "if"', '"type": "no_such_activity"');
    const typeLine = typed.split('\n').findIndex((l) => l.includes('no_such_activity')) + 1;
    await codeArea(page).fill(typed);
    const problemsList = column.getByRole('list', { name: 'Code problems' });
    await expect(problemsList).toContainText(`Line ${String(typeLine)} Refused: nodes[`);
    await expect(problemsList).toContainText("unknown activity type 'no_such_activity'");
    await expect(column.getByRole('button', { name: 'Apply' })).toBeDisabled();
    await expect(column.locator(`.pipeline-code__gutter > div[data-mark="refused"]`)).toContainText(
      String(typeLine),
    );

    // Text that is not JSON is refused on the line of the fault.
    await codeArea(page).fill('{\n  "nodes": [\n    ,\n  ]\n}');
    await expect(problemsList).toContainText('Line 3 Refused: Not JSON');
    await expect(column.getByRole('button', { name: 'Apply' })).toBeDisabled();

    // Reset brings the draft back; nothing was applied.
    await column.getByRole('button', { name: 'Reset' }).click();
    expectOpenedAs(
      JSON.parse(await codeArea(page).inputValue()) as Record<string, unknown>,
      stored,
    );

    await expectQuiet(page, problems);
  });

  test('axe finds nothing, and the editor works from the keyboard', async ({ page }) => {
    const problems = collectPageProblems(page);
    await openDemo3(page);
    const codeButton = page.getByRole('button', { name: 'Code', exact: true });
    await codeButton.focus();
    await page.keyboard.press('Enter');
    const column = page.getByTestId('pipeline-code');
    await expect(column).toBeVisible();

    const result = await new AxeBuilder({ page })
      .include('[data-testid="pipeline-code"]')
      .analyze();
    expect(result.passes.length).toBeGreaterThan(0);
    expect(result.violations).toEqual([]);

    // Into the editor; Tab indents there rather than leaving.
    await codeArea(page).focus();
    await page.keyboard.press('Control+Home');
    await page.keyboard.press('Tab');
    await expect(codeArea(page)).toBeFocused();
    expect((await codeArea(page).inputValue()).startsWith('  {')).toBe(true);
    // Escape, then Tab, leaves it for Apply; the indent changed no field.
    await page.keyboard.press('Escape');
    await page.keyboard.press('Tab');
    const apply = column.getByRole('button', { name: 'Apply' });
    await expect(apply).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(column.locator('[data-status]:visible')).toHaveText(
      'Nothing to apply: the JSON matches the canvas.',
    );

    // A problem's line button takes the keyboard to that line.
    await codeArea(page).fill('{\n  "nodes": [,]\n}');
    const line2 = column.getByRole('button', { name: 'Line 2' });
    await line2.focus();
    await page.keyboard.press('Enter');
    await expect(codeArea(page)).toBeFocused();
    await column.getByRole('button', { name: 'Reset' }).click();

    // Close returns focus to the Code button.
    await column.getByRole('button', { name: 'Close code view' }).click();
    await expect(codeButton).toBeFocused();

    await expectQuiet(page, problems);
  });

  // Last in the file: it saves a version of Demo 3, which the tests above read
  // as the demo's only one. It starts from a fresh demo so a retry does too.
  test('Changes since vN shows the applied edit, and the history compares two versions (S2)', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const problems = collectPageProblems(page);
    const removed = await page.request.delete('/api/demo');
    expect(removed.status(), await removed.text()).toBe(200);
    await openDemo3(page);

    await page.getByRole('button', { name: 'Code', exact: true }).click();
    const column = page.getByTestId('pipeline-code');
    await codeArea(page).fill((await codeArea(page).inputValue()).replace(CONDITION, EDITED));
    await column.getByRole('button', { name: 'Apply' }).click();

    const changes = column.getByRole('button', { name: /^Changes since v\d+$/ });
    const saved = ((await changes.textContent()) ?? '').replace('Changes since ', '');
    await changes.click();
    await expect(changes).toHaveAttribute('aria-pressed', 'true');
    await expect(column.getByTestId('code-diff-summary')).toHaveText(
      '1 line removed, 1 line added.',
    );
    const diff = column.getByRole('region', { name: `${saved} compared with Draft` });
    await expect(diff.locator('td[data-mark="removed"]')).toContainText(CONDITION);
    await expect(diff.locator('td[data-mark="added"]')).toContainText(EDITED);
    const axeDiff = await new AxeBuilder({ page })
      .include('[data-testid="pipeline-code"]')
      .analyze();
    expect(axeDiff.violations).toEqual([]);
    // The diff scrolls from the keyboard: its region takes focus.
    await diff.focus();
    await expect(diff).toBeFocused();

    // Saved, the draft is the new version: nothing has changed since it.
    await page.getByRole('button', { name: 'Save version' }).click();
    const next = `v${String(Number(saved.slice(1)) + 1)}`;
    await expect(column.getByRole('button', { name: `Changes since ${next}` })).toBeVisible();
    await expect(column.getByTestId('code-diff-summary')).toHaveText(
      'No changes: the two are the same document.',
    );

    // The history compares the two saved versions, the older on the left.
    await (await editorMenuItem(page, /^Show version history/)).click();
    const history = page.getByTestId('version-history');
    await history.getByRole('button', { name: `Actions for ${next}` }).click();
    await page.getByRole('menuitem', { name: 'Compare with…' }).click();
    const other = history.getByRole('combobox', { name: `Compare ${next} with` });
    await expect(other).toHaveValue(saved.slice(1));
    await history.getByRole('button', { name: 'Compare', exact: true }).click();
    const compare = page.getByTestId('pipeline-compare');
    await expect(
      compare.getByRole('heading', { name: `Compare ${saved} and ${next}` }),
    ).toBeVisible();
    await expect(compare.getByTestId('code-diff-summary')).toHaveText(
      '1 line removed, 1 line added.',
    );
    const axeCompare = await new AxeBuilder({ page })
      .include('[data-testid="pipeline-compare"]')
      .analyze();
    expect(axeCompare.violations).toEqual([]);
    await compare.getByRole('button', { name: 'Close comparison' }).click();
    await expect(compare).toBeHidden();
    await expect(history.getByRole('button', { name: `Actions for ${next}` })).toBeFocused();

    await expectQuiet(page, problems);
  });
});

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
