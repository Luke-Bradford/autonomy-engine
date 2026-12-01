import { expect, test, type Page } from '@playwright/test';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { nodeById, openSeededCanvas } from './support/seedDoc';
import { properties } from './support/panels';
import { versionDocs } from './support/versions';

/**
 * U8a — the expression-insert flyout.
 *
 * Until this ticket, wiring one activity's output into another's input meant
 * knowing `${nodes.<id>.output.<name>}` by heart AND knowing which ids and
 * output names the graph actually contained. Nothing in the app said either.
 * The unit suites pin the catalog's rules and the caret arithmetic; what only an
 * e2e can prove is the property the ticket is about — that a reference CHOSEN
 * from the list survives the save gate and reaches the stored version.
 *
 * The second test is the load-bearing one. An `if` condition must be one whole
 * `${...}` expression, so a naive insert-at-cursor would splice into it and
 * produce a doc the gate REFUSES — and the refusal would surface as a disabled
 * Save, not as a message about the picker. Saving successfully is therefore the
 * assertion: it can only pass if the picker replaced rather than spliced.
 */

/** One node's stored config, read back from the LATEST persisted version. */
async function persistedConfig(
  page: Page,
  pipelineId: string,
  nodeId: string,
): Promise<Record<string, unknown>> {
  const res = await versionDocs(page, `/api/pipelines/${encodeURIComponent(pipelineId)}`);
  expect(res.status()).toBe(200);
  const items = (await res.json()) as {
    version: number;
    nodes: { id: string; config: Record<string, unknown> }[];
  }[];
  const latest = items.reduce((a, b) => (a.version > b.version ? a : b));
  const node = latest.nodes.find((n) => n.id === nodeId);
  expect(node, `${nodeId} survived the save`).toBeTruthy();
  return node!.config;
}

const FETCH = {
  id: 'fetch',
  type: 'http_request',
  position: { x: 0, y: 0 },
  config: {
    url: 'https://seed.test',
    method: 'GET',
    outputs: [{ name: 'body', type: 'string' }],
  },
};

test.describe('U8a — expression insert flyout', () => {
  test('a FUNCTION goes around the selected part, then around the whole, and reaches the stored version', async ({
    page,
  }) => {
    // #864 — the functions half. What only a real browser proves: the author's
    // SELECTION survives the click on the toggle (focus moves, the selection
    // must not), and the caret the wrap restores is where a second wrap reads.
    const problems = collectPageProblems(page);
    const id = await openSeededCanvas(page, 'u8a wrap in a function', {
      nodes: [
        FETCH,
        { id: 'call', type: 'http_request', position: { x: 260, y: 0 }, config: { method: 'GET' } },
      ],
      edges: [{ id: 'e1', from: 'fetch', to: 'call', on: 'success' }],
    });

    await nodeById(page, 'call').click();
    const url = properties(page).getByRole('textbox', { name: 'Request URL' });
    const text = '${concat(nodes.fetch.output.body, "x")}';
    await url.fill(text);
    const [from, to] = [text.indexOf('nodes'), text.indexOf(',')];
    // Selected the way an author does, with the keyboard: a programmatic
    // `setSelectionRange` raises none of the events React's `onSelect` reads,
    // and the control only trusts a selection the author actually made.
    // Arrows from the END, where `fill` leaves the caret: `Home` is not
    // start-of-line on macOS, so it would pass on the Linux CI and silently
    // select nothing on a developer's machine.
    for (let i = text.length; i > to; i -= 1) await url.press('ArrowLeft');
    for (let i = to; i > from; i -= 1) await url.press('Shift+ArrowLeft');

    const wrap = properties(page).getByRole('button', {
      name: 'Functions for url',
    });
    await wrap.click();
    // Offered by what the save gate accepts: a two-argument function is not.
    await expect(properties(page).getByRole('button', { name: /^substring\(/ })).toHaveCount(0);
    // #1413 — a row names its parameters, says what the function does and shows
    // an example, the last two as the button's accessible description.
    const toUpperRow = properties(page).getByRole('button', {
      name: 'toUpper(text: string) → string',
    });
    await expect(toUpperRow).toHaveAccessibleDescription(
      'Converts a string to upper case. Example: toUpper(\'hello\') → "HELLO"',
    );
    await expect(toUpperRow).toContainText('Converts a string to upper case.');
    await properties(page)
      .getByRole('button', { name: /^toUpper\(/ })
      .click();
    await expect(url).toHaveValue('${concat(toUpper(nodes.fetch.output.body), "x")}');

    // No selection now: the caret sits after `toUpper(...)`, so the next wrap
    // takes the WHOLE expression it is in.
    await wrap.click();
    await properties(page)
      .getByRole('button', { name: /^toLower\(/ })
      .click();
    await expect(url).toHaveValue('${toLower(concat(toUpper(nodes.fetch.output.body), "x"))}');

    await properties(page).getByRole('button', { name: 'Apply config' }).click();
    await page.getByRole('button', { name: 'Save version' }).click();
    await expect(page.locator('.notice')).toHaveText('Saved v2.');
    expect(await persistedConfig(page, id, 'call')).toMatchObject({
      url: '${toLower(concat(toUpper(nodes.fetch.output.body), "x"))}',
    });

    await expectQuiet(page, problems);
  });

  test('an EXAMPLE is inserted at the caret outside every ${}, and reaches the stored version', async ({
    page,
  }) => {
    // #1413 — outside an expression the same list offers worked examples. What
    // only a real browser proves: the caret the author left survives the click
    // on the toggle, so the example lands there and not at the end.
    const problems = collectPageProblems(page);
    const id = await openSeededCanvas(page, 'or22 insert an example', {
      nodes: [
        FETCH,
        { id: 'call', type: 'http_request', position: { x: 260, y: 0 }, config: { method: 'GET' } },
      ],
      edges: [{ id: 'e1', from: 'fetch', to: 'call', on: 'success' }],
    });

    await nodeById(page, 'call').click();
    const url = properties(page).getByRole('textbox', { name: 'Request URL' });
    await url.fill('https://a.test/?q=');
    // A caret placed with the keyboard, before `?q=`, so an append would differ.
    for (let i = 0; i < '?q='.length; i += 1) await url.press('ArrowLeft');

    await properties(page).getByRole('button', { name: 'Functions for url' }).click();
    const insert = properties(page).getByRole('button', { name: "Insert ${toUpper('hello')}" });
    await expect(insert).toHaveAccessibleDescription('→ "HELLO" Converts a string to upper case.');
    // No wrap row: there is no expression here to go around.
    await expect(
      properties(page).getByRole('button', { name: 'toUpper(text: string) → string' }),
    ).toHaveCount(0);
    await insert.click();
    await expect(url).toHaveValue("https://a.test/${toUpper('hello')}?q=");
    await expect(url).toBeFocused();

    await properties(page).getByRole('button', { name: 'Apply config' }).click();
    await page.getByRole('button', { name: 'Save version' }).click();
    await expect(page.locator('.notice')).toHaveText('Saved v2.');
    expect(await persistedConfig(page, id, 'call')).toMatchObject({
      url: "https://a.test/${toUpper('hello')}?q=",
    });

    await expectQuiet(page, problems);
  });

  test('an upstream output can be CHOSEN, and reaches the stored version', async ({ page }) => {
    const problems = collectPageProblems(page);
    const id = await openSeededCanvas(page, 'u8a insert a reference', {
      nodes: [
        FETCH,
        { id: 'call', type: 'http_request', position: { x: 260, y: 0 }, config: { method: 'GET' } },
      ],
      edges: [{ id: 'e1', from: 'fetch', to: 'call', on: 'success' }],
    });

    await nodeById(page, 'call').click();
    // The save gate requires a url, so the seed carries one (#1480); the operator
    // clears it first, which is what makes this the empty-field insert it tests.
    await properties(page).getByRole('textbox', { name: 'Request URL' }).fill('');
    await properties(page).getByRole('button', { name: 'Insert reference into url' }).click();

    // The discovery this ticket exists for: the producer is named by the text
    // its BOX carries, and its declared output name is spelled out — neither of
    // which the author had any way to read off the canvas before. This doc has
    // TWO `http_request` nodes, and #878's ordinal is what says which box the
    // reference points at; it used to be the raw doc id in brackets, a string
    // shown nowhere on the canvas.
    const option = properties(page).getByRole('button', { name: /Web 1 → body/ });
    await expect(properties(page).getByRole('button', { name: /Web 2 → / })).toHaveCount(0);
    await expect(option).toBeVisible();
    await option.click();

    await expect(properties(page).getByRole('textbox', { name: 'Request URL' })).toHaveValue(
      '${nodes.fetch.output.body}',
    );
    await properties(page).getByRole('button', { name: 'Apply config' }).click();

    await page.getByRole('button', { name: 'Save version' }).click();
    await expect(page.locator('.notice')).toHaveText('Saved v2.');
    expect(await persistedConfig(page, id, 'call')).toMatchObject({
      url: '${nodes.fetch.output.body}',
    });

    await expectQuiet(page, problems);
  });

  test('a declared pipeline VARIABLE is offered, and the read reaches the stored version (#844 V2)', async ({
    page,
  }) => {
    // Seeded through the API: the Variables tab is V3. What this proves is the
    // whole read path a browser sees — the flyout lists the variable (so the
    // canvas validator it probes through knows it is declared), and the server
    // gate accepts `${vars.<name>}` on save.
    const problems = collectPageProblems(page);
    const id = await openSeededCanvas(page, 'v2 read a variable', {
      nodes: [
        { id: 'call', type: 'http_request', position: { x: 0, y: 0 }, config: { method: 'GET' } },
      ],
      variables: [{ name: 'baseUrl', type: 'string', default: 'https://seed.test' }],
    });

    await nodeById(page, 'call').click();
    // The save gate requires a url, so the seed carries one (#1480); the operator
    // clears it first, which is what makes this the empty-field insert it tests.
    await properties(page).getByRole('textbox', { name: 'Request URL' }).fill('');
    await properties(page).getByRole('button', { name: 'Insert reference into url' }).click();
    await expect(properties(page).getByText('Pipeline variables')).toBeVisible();
    await properties(page)
      .getByRole('button', { name: /^baseUrl/ })
      .click();
    await expect(properties(page).getByRole('textbox', { name: 'Request URL' })).toHaveValue(
      '${vars.baseUrl}',
    );
    await properties(page).getByRole('button', { name: 'Apply config' }).click();

    await page.getByRole('button', { name: 'Save version' }).click();
    await expect(page.locator('.notice')).toHaveText('Saved v2.');
    expect(await persistedConfig(page, id, 'call')).toMatchObject({ url: '${vars.baseUrl}' });

    await expectQuiet(page, problems);
  });

  test('a workspace GLOBAL is offered, and the read reaches the stored version (#844 GL4)', async ({
    page,
  }) => {
    // The global is created through the API: the Manage page is GL2's. What
    // this proves is that the canvas hands the SAME globals to the catalog and
    // to the validator that probes each offer — the flyout lists it under its
    // own heading — and that the server gate accepts `${global.<name>}` on save.
    // The suite shares one SQLite file, so the name is unique to this test and
    // cleared on both sides of it.
    const name = 'e2e_844_gl4_env';
    const clear = async () => {
      const res = await page.request.get('/api/global-params?limit=100');
      expect(res.ok()).toBe(true);
      const { items } = (await res.json()) as { items: { id: string; name: string }[] };
      for (const g of items.filter((i) => i.name.toLowerCase() === name)) {
        expect((await page.request.delete(`/api/global-params/${g.id}`)).ok()).toBe(true);
      }
    };
    await clear();
    const created = await page.request.post('/api/global-params', {
      data: { name, type: 'string', value: 'prod' },
    });
    expect(created.status(), await created.text()).toBe(201);

    const problems = collectPageProblems(page);
    const id = await openSeededCanvas(page, 'gl4 read a global', {
      nodes: [
        { id: 'call', type: 'http_request', position: { x: 0, y: 0 }, config: { method: 'GET' } },
      ],
    });

    await nodeById(page, 'call').click();
    // The save gate requires a url, so the seed carries one (#1480); the operator
    // clears it first, which is what makes this the empty-field insert it tests.
    await properties(page).getByRole('textbox', { name: 'Request URL' }).fill('');
    await properties(page).getByRole('button', { name: 'Insert reference into url' }).click();
    await expect(properties(page).getByText('Global parameters')).toBeVisible();
    await properties(page)
      .getByRole('button', { name: new RegExp(`^${name}`) })
      .click();
    await expect(properties(page).getByRole('textbox', { name: 'Request URL' })).toHaveValue(
      `\${global.${name}}`,
    );
    await properties(page).getByRole('button', { name: 'Apply config' }).click();

    await page.getByRole('button', { name: 'Save version' }).click();
    await expect(page.locator('.notice')).toHaveText('Saved v2.');
    expect(await persistedConfig(page, id, 'call')).toMatchObject({ url: `\${global.${name}}` });

    await expectQuiet(page, problems);
    await clear();
  });

  test('a type-checked field offers only what it would accept', async ({ page }) => {
    // A `filter`'s `items` must resolve to an ARRAY and is whole-value, so the
    // picker is in REPLACE mode there. Offering a string reference would destroy
    // the author's working expression and leave the doc unsavable — the one
    // combination that must never ship.
    const problems = collectPageProblems(page);
    await openSeededCanvas(page, 'u8a type checked field', {
      nodes: [
        {
          id: 'src',
          type: 'http_request',
          position: { x: 0, y: 0 },
          config: {
            url: 'https://seed.test',
            method: 'GET',
            outputs: [
              { name: 'rows', type: 'json' },
              { name: 'label', type: 'string' },
            ],
          },
        },
        {
          id: 'pick',
          type: 'filter',
          position: { x: 260, y: 0 },
          config: { items: '${nodes.src.output.rows}', predicate: '${item}' },
        },
      ],
      edges: [{ id: 'e1', from: 'src', to: 'pick', on: 'success' }],
    });

    await nodeById(page, 'pick').click();
    await properties(page).getByRole('button', { name: 'Insert reference into items' }).click();

    await expect(
      properties(page).getByRole('button', { name: /HTTP request 1 → rows/ }),
    ).toBeVisible();
    await expect(
      properties(page).getByRole('button', { name: /HTTP request 1 → label/ }),
    ).toHaveCount(0);
    await expect(properties(page).getByRole('button', { name: /^runId/ })).toHaveCount(0);

    await expectQuiet(page, problems);
  });

  test("a filter's predicate offers ${item} outside any foreach, and it saves (#864)", async ({
    page,
  }) => {
    // `${item}` is bound in a filter's PREDICATE by the filter itself — the
    // lambda position of `filter(items, predicate)` — and in its `items` only
    // inside a foreach body. This filter is in no foreach, so the two fields of
    // ONE node must get different lists, and the chosen `${item}` must save.
    const problems = collectPageProblems(page);
    const id = await openSeededCanvas(page, 'u8a filter item scope', {
      nodes: [
        {
          id: 'src',
          type: 'http_request',
          position: { x: 0, y: 0 },
          config: {
            url: 'https://seed.test',
            method: 'GET',
            outputs: [{ name: 'rows', type: 'json' }],
          },
        },
        {
          id: 'pick',
          type: 'filter',
          position: { x: 260, y: 0 },
          config: { items: '${nodes.src.output.rows}', predicate: '${greater(2, 1)}' },
        },
      ],
      edges: [{ id: 'e1', from: 'src', to: 'pick', on: 'success' }],
    });

    await nodeById(page, 'pick').click();
    const item = properties(page).getByRole('button', { name: /^item — / });

    await properties(page).getByRole('button', { name: 'Insert reference into items' }).click();
    await expect(
      properties(page).getByRole('button', { name: /HTTP request 1 → rows/ }),
    ).toBeVisible();
    await expect(item).toHaveCount(0);

    await properties(page).getByRole('button', { name: 'Insert reference into predicate' }).click();
    await item.click();
    await properties(page).getByRole('button', { name: 'Apply config' }).click();

    await expect(page.locator('.badge-list')).toHaveCount(0);
    await page.getByRole('button', { name: 'Save version' }).click();
    await expect(page.locator('.notice')).toHaveText('Saved v2.');
    expect(await persistedConfig(page, id, 'pick')).toMatchObject({ predicate: '${item}' });

    await expectQuiet(page, problems);
  });

  test('a whole-value field is REPLACED, so the doc it produces still saves', async ({ page }) => {
    const problems = collectPageProblems(page);
    const id = await openSeededCanvas(page, 'u8a whole value field', {
      nodes: [
        FETCH,
        {
          id: 'gate',
          type: 'if',
          position: { x: 260, y: 0 },
          // A pre-existing value, so an insert-at-cursor has something to splice
          // INTO. With an empty field the two behaviours are indistinguishable
          // and this spec would pass either way.
          config: { condition: '${default(nodes.fetch.output.body, "")}' },
        },
      ],
      edges: [{ id: 'e1', from: 'fetch', to: 'gate', on: 'success' }],
    });

    await nodeById(page, 'gate').click();
    await properties(page).getByRole('button', { name: 'Insert reference into condition' }).click();

    // Said BEFORE the author commits: this field takes one expression, so the
    // choice is destructive.
    await expect(properties(page).getByText(/REPLACES its current value/)).toBeVisible();
    await properties(page)
      .getByRole('button', { name: /Web 1 → body/ })
      .click();
    await properties(page).getByRole('button', { name: 'Apply config' }).click();

    // The whole point. A spliced value (`${default(…)}${nodes.…}`) is not a
    // whole-value expression, `validatePipelineDoc` refuses it, and Save is
    // gated on that — so this line fails outright if the mode probe regresses.
    await expect(page.locator('.badge-list')).toHaveCount(0);
    await page.getByRole('button', { name: 'Save version' }).click();
    await expect(page.locator('.notice')).toHaveText('Saved v2.');
    expect(await persistedConfig(page, id, 'gate')).toMatchObject({
      condition: '${nodes.fetch.output.body}',
    });

    await expectQuiet(page, problems);
  });
});
