import { expect, test, type Page } from '@playwright/test';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { seedTrigger } from './support/seedDoc';
import { fluentRootReady } from './support/theme';
import { triggerForm } from './support/panels';
import { chooseRowAction } from './support/rowMenu';
import { listAllTriggers } from './support/triggers';

/**
 * #1090 U14c — authoring a RUN WINDOW through controls instead of raw JSON.
 *
 * What only a real round trip can prove: that a window authored through the new
 * editor is accepted by the write boundary and stored in the shape the
 * scheduler reads (the shared `RunWindowWriteSchema` runs on both sides, so a
 * client-only test validates against the same object it just built), that
 * re-opening the trigger rebuilds the same form from what was persisted, and —
 * the one the unit tests structurally cannot reach — that the SERVER refuses a
 * window it could never open, not merely the form.
 *
 * Why the refusals matter more than they look: `isWithinRunWindows` is
 * fail-CLOSED. Before this ticket a bound like `"9am"` was accepted by the
 * write boundary, persisted, and then silently stopped the trigger ever firing
 * — no error at write time, at fire time, or anywhere on screen.
 */

async function openTriggers(page: Page): Promise<string[]> {
  const problems = collectPageProblems(page);
  await page.goto('/#/manage/triggers');
  await fluentRootReady(page);
  await expect(page.getByRole('heading', { name: 'Triggers' })).toBeVisible();
  return problems;
}

/**
 * The trigger write body for the API's own run-window checks, with
 * `runWindows` left to the caller.
 */
function triggerBody(name: string, runWindows: unknown) {
  return {
    name,
    pipelineVersionId: null,
    params: {},
    mode: 'schedule' as const,
    schedule: '0 * * * *',
    recurrence: null,
    webhook: null,
    concurrency: { policy: 'skip_if_running' as const },
    runWindows,
    enabled: false,
  };
}

test.describe('U14c run-window editor', () => {
  test('authors a day-restricted window, and it round-trips through the server', async ({
    page,
  }) => {
    const problems = await openTriggers(page);

    await page.getByRole('button', { name: /New trigger/i }).click();
    const form = triggerForm(page);
    await form.getByLabel('Name').fill('Weekday office hours');
    // A new schedule trigger opens on the RECURRENCE builder, whose blank form
    // is already a valid daily schedule — nothing else needs authoring here.
    await form.getByLabel(/^Mode/).selectOption('schedule');

    // Unrestricted until asked — the rows only appear once there is a window.
    await expect(form.getByRole('group', { name: 'Window 1' })).toBeHidden();
    await form.getByRole('button', { name: 'Add window' }).click();

    const window1 = form.getByRole('group', { name: 'Window 1' });
    await window1.getByLabel(/Window 1 start/).fill('09:00');
    await window1.getByLabel(/Window 1 end/).fill('17:00');
    await window1.getByRole('checkbox', { name: /Only on selected days/ }).check();
    await window1.getByRole('checkbox', { name: 'Mon' }).check();
    await window1.getByRole('checkbox', { name: 'Fri' }).check();

    await form.getByRole('button', { name: /Create trigger/i }).click();
    await expect(triggerForm(page)).toBeHidden();

    // The SERVER holds the shape `isWithinRunWindows` reads — the point of the
    // whole ticket is that this is now structurally impossible to get wrong.
    const list = await listAllTriggers<{ name: string; runWindows: unknown }>(page);
    expect(list.find((t) => t.name === 'Weekday office hours')?.runWindows).toEqual([
      { start: '09:00', end: '17:00', days: [1, 5] },
    ]);

    // Re-opening rebuilds the SAME form from what was persisted.
    const row = page.getByRole('row', { name: /Weekday office hours/ });
    await chooseRowAction(row, 'Edit');
    const reopened = triggerForm(page).getByRole('group', { name: 'Window 1' });
    await expect(reopened.getByLabel(/Window 1 start/)).toHaveValue('09:00');
    await expect(reopened.getByLabel(/Window 1 end/)).toHaveValue('17:00');
    await expect(reopened.getByRole('checkbox', { name: 'Mon' })).toBeChecked();
    await expect(reopened.getByRole('checkbox', { name: 'Fri' })).toBeChecked();
    await expect(reopened.getByRole('checkbox', { name: 'Tue' })).not.toBeChecked();

    await expectQuiet(page, problems);
  });

  test('#1396 — a refused window is marked on ITS row, and Save takes focus there', async ({
    page,
  }) => {
    const problems = await openTriggers(page);
    await page.getByRole('button', { name: /New trigger/i }).click();
    const form = triggerForm(page);
    await form.getByLabel('Name').fill('Two windows');
    await form.getByLabel(/^Mode/).selectOption('schedule');
    await form.getByRole('button', { name: 'Add window' }).click();
    await form.getByLabel('Window 1 start').fill('09:00');
    await form.getByLabel('Window 1 end').fill('17:00');
    await form.getByRole('button', { name: 'Add window' }).click();
    await form.getByLabel('Window 2 start').fill('12:00');
    await form.getByLabel('Window 2 end').fill('12:00');

    // #1922 — leave End 2 first and let its blur mark it, so that blur cannot
    // overlap the Save press's own refusal and focus move (flaky in CI).
    const end2 = form.getByLabel('Window 2 end');
    await page.keyboard.press('Tab');
    await expect(end2).toHaveAttribute('aria-invalid', 'true');

    await form.getByRole('button', { name: /Create trigger/i }).click();
    // Equal bounds are refused on `end`: window 2's End, not the list's first control.
    // Wait for the Save's own refusal (the summary) before asking where focus is.
    await expect(form.getByRole('alert')).toContainText('Window 2 end:');
    // A failure names what held focus instead.
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const a = document.activeElement;
            return a === null
              ? 'none'
              : `${a.tagName.toLowerCase()}#${a.id}[${a.getAttribute('aria-label') ?? a.textContent?.trim().slice(0, 30) ?? ''}]`;
          }),
        { message: 'focus after a refused Save should be on Window 2 end' },
      )
      .toMatch(/^input#/);
    await expect(end2).toBeFocused();
    await expect(end2).toHaveAttribute('aria-invalid', 'true');
    await expect(end2).toHaveAccessibleDescription(/are equal/);
    await expect(form.getByLabel('Window 1 end')).toHaveAttribute('aria-invalid', 'false');
    await expect(form.getByRole('alert')).toContainText('Window 2 end:');
    await expectQuiet(page, problems);
  });

  test('the SERVER refuses a window it could never open, not just the form', async ({ page }) => {
    // The client and the server share one schema, so a form-only assertion
    // proves nothing about the boundary. Posted directly, past the UI.
    for (const badWindow of [
      [{ start: '9am', end: '5pm' }], // unreadable bound
      [{ start: '09:00', end: '09:00' }], // zero-width: no instant is inside it
      [{ start: '09:00', end: '17:00', days: [] }], // no weekday satisfies it
    ]) {
      const res = await page.request.post('/api/triggers', {
        data: triggerBody(`Refused ${JSON.stringify(badWindow)}`, badWindow),
        failOnStatusCode: false,
      });
      expect(res.status(), `expected a refusal for ${JSON.stringify(badWindow)}`).toBe(400);
    }

    // ...and the well-formed neighbours of each are still accepted, so the gate
    // refuses the never-opening window rather than run windows generally.
    const ok = await page.request.post('/api/triggers', {
      data: triggerBody('Accepted overnight window', [
        { start: '22:00', end: '02:00', days: [0, 6] },
      ]),
    });
    expect(ok.status()).toBe(201);
  });

  test('a trigger configured with NO windows stays never-open across an unrelated edit', async ({
    page,
  }) => {
    // `[]` means "windows configured, none of them" — permanently CLOSED, and a
    // legitimate thing to mean. An editor that rendered it as "no rows" and
    // wrote back `null` would silently convert never-fires into always-open on
    // a rename. This is that guard, end to end.
    await seedTrigger(page, null, 'Held closed', {
      mode: 'schedule',
      schedule: '0 * * * *',
      recurrence: null,
      runWindows: [],
      enabled: false,
    });

    const problems = await openTriggers(page);
    await chooseRowAction(page.getByRole('row', { name: /Held closed/ }), 'Edit');
    const form = triggerForm(page);

    await expect(
      form.getByRole('checkbox', { name: /Restrict when this trigger may fire/ }),
    ).toBeChecked();
    await expect(form.getByText(/can never fire automatically/)).toBeVisible();

    await form.getByLabel('Name').fill('Held closed (renamed)');
    await form.getByRole('button', { name: /Save changes/i }).click();
    await expect(triggerForm(page)).toBeHidden();

    const list = await listAllTriggers<{ name: string; runWindows: unknown }>(page);
    expect(list.find((t) => t.name === 'Held closed (renamed)')?.runWindows).toEqual([]);

    await expectQuiet(page, problems);
  });
});
