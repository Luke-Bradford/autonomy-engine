import { expect, test, type Page } from '@playwright/test';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { seedTrigger } from './support/seedDoc';
import { fluentRootReady } from './support/theme';
import { triggerForm } from './support/panels';
import { chooseRowAction } from './support/rowMenu';

/**
 * #854 — the trigger modes that were selectable but not configurable.
 *
 * `TriggerModeSchema` has six modes and the form's Mode select iterates the
 * whole enum, so all six could be CHOSEN — but only `manual`, `schedule` and
 * `webhook` could be configured. Choosing `event` or `tumbling` and enabling the
 * trigger produced a 400 from `assertEventConsistent` / `assertWindowConsistent`
 * with no control anywhere on the page that could satisfy them.
 *
 * What only a real round trip can prove: that the config this form builds is
 * ACCEPTED by the write boundary (the shared write schemas run on both sides, so
 * a client-only test validates against the object it just built), and that a
 * trigger already configured in one of these modes can be switched OUT of it —
 * the second half of the defect. On a PATCH an omitted key means "untouched", so
 * before this the stale `event`/`window` came back with every save and the
 * trigger was stuck in a mode the UI could not leave.
 */

async function openTriggers(page: Page): Promise<string[]> {
  const problems = collectPageProblems(page);
  await page.goto('/#/manage/triggers');
  await fluentRootReady(page);
  await expect(page.getByRole('heading', { name: 'Triggers' })).toBeVisible();
  return problems;
}

/** Read a trigger back from the API by name — what was actually PERSISTED. */
async function storedTrigger(page: Page, name: string) {
  const res = await page.request.get('/api/triggers');
  expect(res.status()).toBe(200);
  const list = (await res.json()) as Array<Record<string, unknown> & { name: string }>;
  const found = list.find((t) => t.name === name);
  expect(found, `no trigger named ${name}`).toBeDefined();
  return found!;
}

test.describe('#854 event mode', () => {
  test('authors an event subscription the write boundary accepts', async ({ page }) => {
    const problems = await openTriggers(page);

    await page.getByRole('button', { name: /New trigger/i }).click();
    const form = triggerForm(page);
    await form.getByLabel('Name').fill('On order placed');
    await form.getByLabel(/^Mode/).selectOption('event');
    await form.getByLabel('Event', { exact: true }).fill('order.placed');
    await form.getByRole('button', { name: /Create trigger/i }).click();
    await expect(form).toBeHidden();

    const created = await storedTrigger(page, 'On order placed');
    expect(created.mode).toBe('event');
    expect(created.event).toEqual({ name: 'order.placed' });

    // Re-opening rebuilds the same form from what was persisted.
    await chooseRowAction(page.getByRole('row', { name: /On order placed/ }), 'Edit');
    await expect(triggerForm(page).getByLabel('Event', { exact: true })).toHaveValue(
      'order.placed',
    );

    await expectQuiet(page, problems);
  });

  test('lets a configured event trigger leave the mode', async ({ page }) => {
    // Seeded through the API, so this is a row the new form did not create.
    await seedTrigger(page, null, 'Seeded subscription', {
      mode: 'event',
      event: { name: 'order.placed' },
      enabled: false,
    });

    const problems = await openTriggers(page);
    const row = page.getByRole('row', { name: /Seeded subscription/ });
    await chooseRowAction(row, 'Edit');
    const form = triggerForm(page);
    await expect(form.getByLabel('Event', { exact: true })).toHaveValue('order.placed');

    await form.getByLabel(/^Mode/).selectOption('manual');
    await form.getByRole('button', { name: /Save changes/i }).click();

    // The save SUCCEEDS — no 400 — and the stale subscription is gone.
    await expect(form).toBeHidden();
    const saved = await storedTrigger(page, 'Seeded subscription');
    expect(saved.mode).toBe('manual');
    expect(saved.event).toBeNull();

    await expectQuiet(page, problems);
  });
});

test.describe('#854 tumbling mode', () => {
  test('authors a window, on the only concurrency policy the server allows', async ({ page }) => {
    const problems = await openTriggers(page);

    await page.getByRole('button', { name: /New trigger/i }).click();
    const form = triggerForm(page);
    await form.getByLabel('Name').fill('Two-hourly windows');
    await form.getByLabel(/^Mode/).selectOption('tumbling');

    // EXACT label match, deliberately: this select is labelled by `htmlFor`/`id`,
    // so its accessible name is the label text ALONE. Wrapping a select in its
    // label folds every option's text into that name (#857) — this assertion is
    // what stops the new control regressing to it.
    //
    // THIS spec is the only guard for that. Playwright's text extraction
    // recurses into <option>, so a re-wrapped select fails here; the vitest
    // counterpart does NOT catch it, because RTL strips nested labelled controls
    // when computing a label's text. Do not read the unit assertion as cover.
    await form.getByLabel('Window frequency', { exact: true }).selectOption('hour');
    await form.getByLabel(/Each window covers/).fill('2');
    await form.getByLabel(/^Start time/).fill('2026-08-01T09:00');

    // `assertWindowConsistent` refuses a tumbling trigger on any other policy,
    // so the form settles it rather than letting the save be rejected.
    const concurrency = form.getByRole('combobox', { name: 'Concurrency', exact: true });
    await expect(concurrency).toHaveValue('queue');
    await expect(concurrency).toBeDisabled();

    // The advisory says what the window WILL be, computed — not a vibe.
    await expect(form.getByTestId('window-preview')).toContainText('7200s');

    await form.getByRole('button', { name: /Create trigger/i }).click();
    await expect(form).toBeHidden();

    const created = await storedTrigger(page, 'Two-hourly windows');
    expect(created.mode).toBe('tumbling');
    expect(created.concurrency).toEqual({ policy: 'queue' });
    // The epoch is anchored in the display zone, the browser's by default, so
    // assert the shape and the geometry here and prove the instant survives via
    // the round trip below.
    expect(created.window).toMatchObject({ frequency: 'hour', interval: 2 });
    expect(typeof (created.window as { startTime: unknown }).startTime).toBe('string');

    await chooseRowAction(page.getByRole('row', { name: /Two-hourly windows/ }), 'Edit');
    const reopened = triggerForm(page);
    await expect(reopened.getByLabel('Window frequency')).toHaveValue('hour');
    await expect(reopened.getByLabel(/Each window covers/)).toHaveValue('2');
    await expect(reopened.getByLabel(/^Start time/)).toHaveValue('2026-08-01T09:00');

    await expectQuiet(page, problems);
  });

  test('authors a retry policy and a self-dependency, and refuses half a policy (#861)', async ({
    page,
  }) => {
    const problems = await openTriggers(page);

    await page.getByRole('button', { name: /New trigger/i }).click();
    const form = triggerForm(page);
    await form.getByLabel('Name').fill('Retrying windows');
    await form.getByLabel(/^Mode/).selectOption('tumbling');
    await form.getByLabel('Window frequency', { exact: true }).selectOption('hour');
    await form.getByLabel(/Each window covers/).fill('1');
    await form.getByLabel(/^Start time/).fill('2026-08-01T09:00');

    // Half a policy is refused where it was typed AND blocks the save.
    await form.getByLabel(/Retry a failed window/).fill('3');
    await expect(form.getByTestId('window-problem')).toContainText('needs an interval');
    await form.getByRole('button', { name: /Create trigger/i }).click();
    await expect(form.getByRole('alert')).toContainText('needs an interval');

    await form.getByLabel(/Seconds between retries/).fill('120');
    // A NEGATIVE offset must pass the browser's own constraint check: the form
    // validates natively before its own alert path, so a copied `min` would
    // silently make every legal offset unsubmittable.
    await form.getByLabel(/offset in seconds/).fill('-7200');
    await expect(form.getByTestId('window-retry-preview')).toContainText(
      'up to 3 more times, 120s apart',
    );
    await expect(form.getByTestId('window-dependency-preview')).toContainText(
      'overlapping 7200s before its start to 3600s before its start',
    );

    await form.getByRole('button', { name: /Create trigger/i }).click();
    await expect(form).toBeHidden();

    const created = await storedTrigger(page, 'Retrying windows');
    expect(created.window).toMatchObject({
      retry: { count: 3, intervalInSeconds: 120 },
      selfDependency: { offsetInSeconds: -7200 },
    });
    // ABSENT span stays absent — it means one window, and is not stored as a number.
    expect((created.window as { selfDependency: object }).selfDependency).not.toHaveProperty(
      'sizeInSeconds',
    );

    await chooseRowAction(page.getByRole('row', { name: /Retrying windows/ }), 'Edit');
    const reopened = triggerForm(page);
    await expect(reopened.getByLabel(/Retry a failed window/)).toHaveValue('3');
    await expect(reopened.getByLabel(/Seconds between retries/)).toHaveValue('120');
    await expect(reopened.getByLabel(/offset in seconds/)).toHaveValue('-7200');
    await expect(reopened.getByLabel(/Dependency span/)).toHaveValue('');

    await expectQuiet(page, problems);
  });

  test('lets a configured tumbling trigger leave the mode', async ({ page }) => {
    // Seeded with params that carry NO `${trigger.windowStart}` binding: those
    // are refused off tumbling by `assertWindowBindingsConsistent`, which is a
    // separate rule this ticket does not clear (see the PR body).
    await seedTrigger(page, null, 'Seeded windows', {
      mode: 'tumbling',
      window: { frequency: 'hour', interval: 1, startTime: '2026-08-01T08:00:00.000Z' },
      concurrency: { policy: 'queue' },
      enabled: false,
    });

    const problems = await openTriggers(page);
    const row = page.getByRole('row', { name: /Seeded windows/ });
    await chooseRowAction(row, 'Edit');
    const form = triggerForm(page);
    await expect(form.getByLabel('Window frequency')).toHaveValue('hour');

    await form.getByLabel(/^Mode/).selectOption('schedule');
    await form.getByRole('button', { name: /Save changes/i }).click();

    // The save SUCCEEDS — no 400 — and the stale window is gone.
    await expect(form).toBeHidden();
    const saved = await storedTrigger(page, 'Seeded windows');
    expect(saved.mode).toBe('schedule');
    expect(saved.window).toBeNull();

    await expectQuiet(page, problems);
  });
});

test.describe('#1408 continuous mode', () => {
  // Nothing dispatches a continuous trigger, so a new one cannot pick it. The
  // API refuses to create one too, which is why no existing row is seeded here;
  // storageEventForm.test.ts covers a stored continuous row keeping its mode.
  test('offers no Continuous mode on a new trigger', async ({ page }) => {
    const problems = await openTriggers(page);

    await page.getByRole('button', { name: /New trigger/i }).click();
    const form = triggerForm(page);
    const mode = form.getByLabel(/^Mode/);
    await expect(mode.locator('option[value="schedule"]')).toHaveCount(1);
    await expect(mode.locator('option[value="continuous"]')).toHaveCount(0);

    await expectQuiet(page, problems);
  });
});
