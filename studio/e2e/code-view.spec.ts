import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { fluentRootReady } from './support/theme';
import { nodeById } from './support/seedDoc';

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
    await page.request.get(`/api/pipelines/${demo.pipelineId}/versions`)
  ).json()) as Record<string, unknown>[];
  const stored = versions.find((v) => v['id'] === demo.versionId);
  if (stored === undefined) throw new Error('no demo pipeline 3 version');
  await page.goto(`/#/author/pipelines/${encodeURIComponent(demo.pipelineId)}`);
  await fluentRootReady(page);
  await expect(nodeById(page, 'has_rejects')).toBeVisible();
  return Object.fromEntries(DOC_KEYS.map((k) => [k, stored[k]]));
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
    const problems = collectPageProblems(page);
    const stored = await openDemo3(page);

    await page.getByRole('button', { name: 'Code', exact: true }).click();
    const column = page.getByTestId('pipeline-code');
    await expect(column).toBeVisible();

    // The JSON is the stored document, field for field, positions included.
    const shown = JSON.parse(await codeArea(page).inputValue()) as Record<string, unknown>;
    expect(shown).toEqual(stored);
    // And applying it unchanged is no edit.
    await column.getByRole('button', { name: 'Apply' }).click();
    await expect(column.getByRole('status')).toHaveText(
      'Nothing to apply: the JSON matches the canvas.',
    );
    await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();

    // The If's condition, edited in JSON and applied, is on the canvas.
    const ifCard = nodeById(page, 'has_rejects');
    await expect(ifCard).toContainText(CONDITION.slice(2, -1));
    await codeArea(page).fill((await codeArea(page).inputValue()).replace(CONDITION, EDITED));
    await column.getByRole('button', { name: 'Apply' }).click();
    await expect(column.getByRole('status')).toHaveText('Applied to the canvas. Undo reverts it.');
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
    expect(JSON.parse(await codeArea(page).inputValue())).toEqual(stored);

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
    await expect(column.getByRole('status')).toHaveText(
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
});

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
