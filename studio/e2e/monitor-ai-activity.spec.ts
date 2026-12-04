import { expect, test, type Page } from '@playwright/test';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { fluentRootReady } from './support/theme';

/**
 * #917 — Monitor › AI activity.
 *
 * WHY THE QUOTA HALF IS STUBBED AND THE ACTIVITY HALF IS NOT. The activity panel
 * reads the server's own SQLite, so the real endpoint is exercised end to end.
 * The quota panel reads the PROVIDER through the macOS Keychain, which means the
 * real endpoint answers `no_credential` forever on CI (Linux) and answers
 * something different, and unrepeatable, on the operator's Mac. Intercepting the
 * response is what makes BOTH renderings — a real reading and an unreadable one —
 * assertable at all; without it the most important behaviour on this page (an
 * unreadable quota never rendering as a number) could only ever be observed by
 * luck.
 */

/** A reading far enough in the future that the relative "in …" half is stable. */
const RESETS_AT_SECONDS = Math.floor(Date.UTC(2099, 0, 1) / 1000);

/**
 * #987 — the panel reads `/api/quota/display`, NOT `/api/quota`.
 *
 * Playwright matches a route glob against the path EXACTLY, so stubbing the
 * guard's endpoint here would intercept nothing and every assertion below would
 * pass or fail for reasons unrelated to what it stubbed — the UNREADABLE ones
 * vacuously, because CI's real endpoint genuinely answers `no_credential`.
 */
async function stubQuota(page: Page, body: unknown): Promise<void> {
  await page.route('**/api/quota/display', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    }),
  );
}

/**
 * Counts every request the page makes to `glob`, passing each one through. Two
 * different questions are asked with it: that an endpoint is NEVER called, and
 * that one stops being called — so it counts rather than merely flagging.
 */
async function countEndpointCalls(page: Page, glob: string): Promise<() => number> {
  let calls = 0;
  await page.route(glob, (route) => {
    calls += 1;
    return route.continue();
  });
  return () => calls;
}

/**
 * Counts calls to `fetch` at the point the page issues them, before CDP has to
 * carry the request to Playwright's route handler. Polling assertions advance
 * virtual time, so this is the causal boundary they need: it is synchronous
 * with the timer callback rather than a runner-speed-dependent round trip.
 */
async function countFetchCalls(page: Page, pathname: string): Promise<() => Promise<number>> {
  await page.addInitScript((expectedPathname: string) => {
    const originalFetch = window.fetch;
    let calls = 0;

    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const input = args[0];
      const url = input instanceof Request ? input.url : input;
      if (new URL(url, window.location.href).pathname === expectedPathname) {
        calls += 1;
      }
      return originalFetch(...args);
    };

    Object.defineProperty(window, '__e2eFetchCalls', {
      value: () => calls,
      configurable: true,
    });
  }, pathname);

  return () =>
    page.evaluate(() =>
      (window as unknown as Window & { __e2eFetchCalls: () => number }).__e2eFetchCalls(),
    );
}

/**
 * Counts every request to the SPEND GUARD's endpoint. The browser has no reason
 * to call it and must not: it is the surface that carries no last-known value,
 * and the one whose consumer is `loop/drive.sh`.
 */
async function countGuardEndpointCalls(page: Page): Promise<() => number> {
  return countEndpointCalls(page, '**/api/quota');
}

/**
 * #1001 — virtual time for the polling specs. The page polls every 5s, and
 * waiting that out for real cost about 90s of the suite. `install` swaps the
 * page's timers for Playwright's clock BEFORE the app boots, so its
 * `setInterval` is the fake one; `freezeClock` then stops time flowing, so
 * the only ticks that fire are the ones `tickWindow` asks for.
 */
const CLOCK_START = new Date('2030-01-01T00:00:00Z');
/** The page's poll cadence (`ACTIVITY_POLL_MS`). */
const POLL_MS = 5_000;
/** Two full cadences: exactly two ticks, whatever the phase. */
const WINDOW_TICKS = 2;

async function installClock(page: Page): Promise<void> {
  await page.clock.install({ time: CLOCK_START });
}

/**
 * Stops the flow of virtual time once the page has booted (the app needs live
 * timers to get that far). Then waits out any request that the small jump
 * itself fired, so the next tick lands on an idle hook rather than being
 * dropped by its one-load-at-a-time guard.
 */
async function freezeClock(page: Page): Promise<void> {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(new Date(now + 1_000));
  await page.waitForTimeout(500);
}

/** Advances virtual time by the window, one cadence at a time. */
async function tickWindow(page: Page, afterEachTick?: (tick: number) => Promise<void>) {
  for (let tick = 1; tick <= WINDOW_TICKS; tick += 1) {
    await page.clock.runFor(POLL_MS);
    await afterEachTick?.(tick);
  }
}

/**
 * Advances one completed activity cadence at a time. The hook intentionally
 * drops a timer tick while its previous fetch is in flight, so the response is
 * the structural boundary between ticks — not an arbitrary real-time wait.
 */
async function tickActivityWindow(
  page: Page,
  activityCalls: () => Promise<number>,
): Promise<number> {
  const beforeWindow = await activityCalls();
  for (let tick = 0; tick < WINDOW_TICKS; tick += 1) {
    const response = page.waitForResponse('**/api/monitor/ai-activity*');
    await page.clock.runFor(POLL_MS);
    await response;
    await page.waitForTimeout(0);
  }
  return (await activityCalls()) - beforeWindow;
}

function quotaPanel(page: Page) {
  return page.getByRole('region', { name: 'Account quota' });
}

test.describe('#917 Monitor › AI activity', () => {
  test('is reachable from the Monitor hub pane', async ({ page }) => {
    const problems = collectPageProblems(page);
    await page.goto('/');
    await fluentRootReady(page);

    await page
      .getByRole('navigation', { name: 'Primary' })
      .getByRole('link', { name: 'Monitor' })
      .click();
    // The section link lives in the secondary pane — the only thing that makes a
    // hub's second section reachable by clicking rather than by typing a URL.
    await page.getByRole('link', { name: 'AI activity', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'AI activity', exact: true })).toBeVisible();
    await expect.poll(() => new URL(page.url()).hash).toBe('#/monitor/ai');

    await expectQuiet(page, problems);
  });

  /**
   * #1233 — this test used to assert a GLOBALLY empty window on the strength of
   * a comment reading "a fresh e2e DB has no runs at all". That was never a
   * property of the spec; it was a property of its position in the ALPHABET.
   * `playwright.config.ts` runs `workers: 1, fullyParallel: false` against ONE
   * shared database, so "fresh" only meant "no earlier-sorting spec has billed
   * an exchange yet".
   *
   * Measured, not theorised: #1231 added `child-run-drill.spec.ts`, which sorts
   * before this file, and seeding an `agent_cli` child in it turned exactly
   * these two assertions red — 304 passed, 1 failed — with the new spec itself
   * green. It was worked around there by not needing an exchange, which fixes
   * that spec and not this one: the next early-sorting spec to need a real
   * `agent_cli` breaks it again, and the failure points HERE rather than at the
   * spec that caused it.
   *
   * Scoping the window cannot fix it. `RunSinceSchema` is a closed relative
   * enum and the server resolves `windowStart = generatedAt - RUN_SINCE_MS[w]`
   * (`routes/monitor.ts`), so every window ends at *now* and therefore contains
   * any recent pollution. There is no window this spec can pick that another
   * spec's activity cannot enter.
   *
   * So the premise this test owns is not "the window is empty" but "the panel
   * states whatever the server reports, and never renders blank". It reads the
   * server's own answer first and asserts the rendering AGREES with it, in both
   * directions. That cannot go red for another spec's activity.
   *
   * WHAT THIS DOES NOT PIN, said plainly rather than left to be discovered: on
   * a polluted database the empty-state STRINGS go unexercised here. They are
   * pinned unconditionally one layer down, in `AiActivityPage.test.tsx`, which
   * renders the empty snapshot directly and needs no cooperation from the DB.
   * The end-to-end value this keeps is the one the unit test cannot have — that
   * the real endpoint, real SQLite and real render agree.
   *
   * The activity half stays UNSTUBBED for the reason the file docblock gives:
   * stubbing it would make the agreement vacuous, since both sides would then
   * be this spec's own fixture.
   *
   * There IS a window between the snapshot read and the page's own mount-time
   * fetch, and both windows end at *now*, so activity billed in the gap is in
   * the second and not the first. Left rather than closed: the suite is
   * `workers: 1, fullyParallel: false`, so the gap is sub-second and nothing
   * else is running to fill it — and the failure it could cause is a RED, the
   * render honestly disagreeing with a stale snapshot. That is the safe
   * polarity. It cannot manufacture a green.
   */
  test('the panel states what the server reports, and never renders blank', async ({ page }) => {
    const problems = collectPageProblems(page);
    await stubQuota(page, {
      generated_at: Math.floor(Date.now() / 1000),
      account: { claude: null },
      unavailable: { claude: 'no_credential' },
    });

    // The window the page requests on mount (`AiActivityPage`'s `since` state).
    const res = await page.request.get('/api/monitor/ai-activity?since=1h');
    expect(res.status()).toBe(200);
    const snapshot = (await res.json()) as {
      models?: unknown;
      agentCli?: { invocations?: unknown };
      external?: { invocations?: unknown };
    };

    /* Read by NAME and checked here rather than parsed through the shared Zod
       schema. NO e2e file imports `@autonomy-studio/shared` — these specs drive
       the app through its HTTP surface as an operator does, which
       `support/seedDoc.ts` and `canvas-issue-legibility.spec.ts` both record.
       It is not merely a convention: `e2e/` is outside `pnpm-workspace.yaml`'s
       `packages/*` glob and the root manifest does not depend on the package, so
       under pnpm's non-hoisted layout the import does not resolve at all — and
       `tsconfig.e2e.json` maps no `paths` that would rescue it. The check is what
       keeps that cheap: a drifted shape fails by name on the line below instead
       of as a downstream "cannot read properties of undefined". */
    const invocations = (label: string, value: unknown): number => {
      expect(typeof value, `ai-activity snapshot: ${label} must be a number`).toBe('number');
      return value as number;
    };
    expect(Array.isArray(snapshot.models), 'ai-activity snapshot: models must be an array').toBe(
      true,
    );
    /* Both read BEFORE the predicate below, not inside it: `&&` short-circuits,
       so folding these into it would skip the check on everything after the
       first zero and let a drifted field through unvalidated. */
    const agentCliInvocations = invocations('agentCli.invocations', snapshot.agentCli?.invocations);
    const externalInvocations = invocations('external.invocations', snapshot.external?.invocations);

    // The page's own two predicates, derived identically (`AiActivityPage.tsx`).
    const nothing =
      (snapshot.models as unknown[]).length === 0 &&
      agentCliInvocations === 0 &&
      externalInvocations === 0;
    const noAgentCli = agentCliInvocations === 0;

    await page.goto('/#/monitor/ai');
    await fluentRootReady(page);

    // Scope this to the activity page. The shell's live announcer repeats the
    // sentence after route changes, so a page-wide text locator is ambiguous
    // despite the panel itself having rendered the right state.
    const idleNotice = page
      .locator('section[aria-labelledby="ai-activity-heading"]')
      .getByText('No AI or agent activity in this window.');
    const noSubprocesses = page.getByText('None in this window', { exact: true });

    /* `toHaveCount(0)` rather than `not.toBeVisible()` for the absent side: a
       locator that matches nothing satisfies `not.toBeVisible()` for the wrong
       reason, so it would pass against a panel that rendered neither branch —
       which is the blank panel this test exists to refuse. */
    if (nothing) {
      await expect(idleNotice).toBeVisible();
    } else {
      await expect(idleNotice).toHaveCount(0);
      /* "The idle line is gone" is only half of "never renders blank" — a panel
         that drew NOTHING satisfies it too. So whichever side made the window
         non-empty is asserted to have rendered its own content. Each is checked
         under its own predicate rather than as one `or`, so the branch that was
         actually taken is the branch that gets proved. */
      if ((snapshot.models as unknown[]).length > 0) {
        /* The metered block is gated on `!noMeteredActivity`, which any model row
           satisfies. `toBeAttached` and not `toBeVisible`: the claim being made is
           "the block rendered", and a chart's own height is a layout question this
           test has no business failing on. The table is NOT used for this — its
           `.ai-model-table` class is shared with the reported table below it, so it
           would pass on the wrong element. */
        await expect(page.locator('.token-flow')).toBeAttached();
      }
      if (externalInvocations > 0) {
        await expect(page.locator('.reported-activity-summary')).toBeVisible();
      }
    }

    if (noAgentCli) {
      await expect(noSubprocesses).toBeVisible();
    } else {
      await expect(noSubprocesses).toHaveCount(0);
      // Not merely "the empty line is gone" — the populated summary is what the
      // server's non-zero count must render as.
      await expect(page.getByText(/^\d+ — \d+ completed, \d+ did not, last at/)).toBeVisible();
    }

    // Unconditional: the run-count tile is on the page whatever the window holds.
    await expect(page.getByText(/Runs executing/)).toBeVisible();

    await expectQuiet(page, problems);
  });

  test('renders a real quota reading with its reset instant, not just a percentage', async ({
    page,
  }) => {
    const problems = collectPageProblems(page);
    await stubQuota(page, {
      generated_at: Math.floor(Date.now() / 1000),
      account: {
        claude: {
          five_hour: { utilization: 0.08, resets_at: RESETS_AT_SECONDS },
          seven_day: { utilization: 0.96, resets_at: RESETS_AT_SECONDS },
        },
      },
    });
    await page.goto('/#/monitor/ai');
    await fluentRootReady(page);

    const panel = quotaPanel(page);
    // The wire carries FRACTIONS. 0.08 must read as 8%, not 0.08%.
    await expect(panel.getByRole('row', { name: /5-hour/ })).toContainText('8%');
    // …and its headroom, which is the number an operator actually acts on.
    await expect(panel.getByRole('row', { name: /5-hour/ })).toContainText('92%');
    await expect(panel.getByRole('row', { name: /7-day/ })).toContainText('96%');

    // THE RESET INSTANT — the ticket's explicit requirement. `resets_at` is epoch
    // SECONDS, so a missing ×1000 would date this to 1970; asserting the year is
    // what catches that, since either way renders a plausible-looking date.
    const fiveHour = panel.getByRole('row', { name: /5-hour/ });
    await expect(fiveHour).toContainText('2099');
    await expect(fiveHour).toContainText(/\(in .+\)/);

    // A reading is a reading: no "unreadable" wording anywhere near it.
    await expect(panel).not.toContainText(/unreadable/i);

    await expectQuiet(page, problems);
  });

  /**
   * #1023 — the shape the provider actually sends for most of the day.
   *
   * There is no 5-hour window while there is no active session, and the reset
   * instant of a window with no active period comes back as a literal `null`.
   * Both used to make the entire reading UNREADABLE, which is what left the
   * spend guard's primary source on `unrecognized_payload` for 31 reads in
   * three days.
   *
   * The two failures this pins are the quiet ones. A 5-hour row rendered with a
   * blank or zeroed cell would state a figure nobody reported, and "0%" here
   * means "wide open, spend freely". A null reset coalesced to `0` renders as a
   * perfectly plausible 1970 date — which is why the year is asserted rather
   * than the mere presence of text.
   */
  test('renders a partly-reported reading: the window that came, and no fiction for the one that did not', async ({
    page,
  }) => {
    const problems = collectPageProblems(page);
    await stubQuota(page, {
      generated_at: Math.floor(Date.now() / 1000),
      account: { claude: { seven_day: { utilization: 0.96, resets_at: null } } },
    });
    await page.goto('/#/monitor/ai');
    await fluentRootReady(page);

    const panel = quotaPanel(page);
    // The window that WAS reported reads exactly as it would in a full reading.
    await expect(panel.getByRole('row', { name: /7-day/ })).toContainText('96%');
    // The one that was not is ABSENT — not a blank row, not a zero.
    await expect(panel.getByRole('row', { name: /5-hour/ })).toHaveCount(0);
    // An unknown reset instant is an em-dash, and never epoch 0. `1970` is the
    // canary: the sibling test above asserts `2099` for a real instant, so these
    // two together pin both directions of the seconds/ms conversion.
    const sevenDay = panel.getByRole('row', { name: /7-day/ });
    await expect(sevenDay).toContainText('—');
    await expect(sevenDay).not.toContainText('1970');
    // No relative countdown computed against an instant we do not have.
    await expect(sevenDay).not.toContainText('(in ');
    // Still a reading. The whole defect was this saying UNREADABLE.
    await expect(panel).not.toContainText(/unreadable/i);

    await expectQuiet(page, problems);
  });

  /**
   * The one that matters most. "0%" on this panel means "wide open, spend
   * freely" — the exact opposite of "I could not read it" — so an unreadable
   * quota must reach NO percentage at all.
   */
  test('renders an unreadable quota as a named reason and never as a number', async ({ page }) => {
    const problems = collectPageProblems(page);
    await stubQuota(page, {
      generated_at: Math.floor(Date.now() / 1000),
      account: { claude: null },
      unavailable: { claude: 'rate_limited' },
    });
    await page.goto('/#/monitor/ai');
    await fluentRootReady(page);

    const panel = quotaPanel(page);
    await expect(panel).toContainText('Claude quota unreadable.');
    // The REASON, in the operator's terms — a contended account is not a broken
    // reader, and the panel has to be able to tell them that.
    await expect(panel).toContainText(/rate-limiting/i);

    // No percentage anywhere in the panel, and no quota table to hold one.
    await expect(panel).not.toContainText('%');
    await expect(panel.getByRole('table')).toHaveCount(0);

    await expectQuiet(page, problems);
  });

  test('does not poll the provider on a timer while the page sits open', async ({ page }) => {
    await installClock(page);
    const problems = collectPageProblems(page);
    let quotaCalls = 0;
    await page.route('**/api/quota/display', (route) => {
      quotaCalls += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          generated_at: Math.floor(Date.now() / 1000),
          account: { claude: null },
          unavailable: { claude: 'no_credential' },
        }),
      });
    });

    await page.goto('/#/monitor/ai');
    await fluentRootReady(page);
    await expect(quotaPanel(page)).toContainText('Claude quota unreadable.');
    await freezeClock(page);
    const afterMount = quotaCalls;

    // Two activity polls (5s) go out in this window. The quota endpoint reaches
    // the provider, and exactly one process may poll it — so this must NOT rise
    // on its own.
    await tickWindow(page);
    // A request is counted a CDP round trip after the browser issues it.
    await page.waitForTimeout(500);
    expect(quotaCalls).toBe(afterMount);

    // …but an explicit click still refreshes it, which is the whole trade.
    await quotaPanel(page).getByRole('button', { name: 'Refresh quota' }).click();
    await expect.poll(() => quotaCalls).toBe(afterMount + 1);

    await expectQuiet(page, problems);
  });

  /**
   * #989 — the poller stops when you navigate AWAY.
   *
   * The tab on this page crashed once and auto-reloaded, which is an OOM or a
   * runaway allocation rather than an exception, and an orphan poller surviving
   * unmount is the shape that produces it: cost grows with how many times the
   * page has been VISITED instead of staying flat with elapsed time, so a long
   * session degrades and a short one looks fine.
   *
   * The hook's own teardown is pinned in `usePolledResource.test.ts`, and this
   * is deliberately NOT a duplicate of it. That suite unmounts with
   * `renderHook().unmount()`, which always runs React's cleanup; the question
   * only production can answer is whether the route swap unmounts the page AT
   * ALL. Hence a CLICK through the hub pane rather than a `page.goto` — a full
   * navigation would tear down the whole JS context and this would hold
   * vacuously.
   *
   * WHAT THIS PINS, EXACTLY, because the mutation testing was surprising: it
   * reds when the effect's cleanup does not run (an orphan poller then issues
   * REAL requests after the swap). It does NOT red when only `stop()` is
   * removed from that cleanup — the orphan interval still fires, but
   * `controller.abort()` has already run, so each tick's `fetch` rejects on an
   * aborted signal without touching the network and nothing is counted here.
   * That single-line case is caught by the hook suite, which counts fetcher
   * INVOCATIONS rather than network traffic. Neither level subsumes the other,
   * and this comment is here so the next reader does not assume this one covers
   * the case it cannot see.
   *
   * The test has two halves, and the second is the one the ticket asked for: the
   * freeze proves the poller STOPS, and the revisit loop proves coming back does
   * not make it cost more. A leak that survives cleanup would pass the first and
   * fail the second.
   */
  test('stops polling activity once you navigate away, and revisits cost what one visit costs', async ({
    page,
  }) => {
    await installClock(page);
    const problems = collectPageProblems(page);
    await stubQuota(page, {
      generated_at: Math.floor(Date.now() / 1000),
      account: { claude: null },
      unavailable: { claude: 'no_credential' },
    });

    const activityCalls = await countFetchCalls(page, '/api/monitor/ai-activity');
    const aiLink = page.getByRole('link', { name: 'AI activity', exact: true });
    const runsLink = page.getByRole('link', { name: 'Runs', exact: true });
    const onAiPage = async (): Promise<void> => {
      await expect(page.getByRole('heading', { name: 'AI activity', exact: true })).toBeVisible();
    };

    await page.goto('/#/monitor/ai');
    await fluentRootReady(page);
    await onAiPage();
    await freezeClock(page);

    // Asserting the count ROSE is what keeps the freeze below non-vacuous: a
    // page that never polled at all would also "stop polling", and would pass
    // an assertion that only checked for silence. Virtual time makes it exact:
    // two cadences, two requests.
    const whileOpen = await tickActivityWindow(page, activityCalls);
    expect(whileOpen).toBe(WINDOW_TICKS);

    await runsLink.click();
    await expect.poll(() => new URL(page.url()).hash).toBe('#/monitor/runs');
    await expect(page.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();

    // React runs passive-effect cleanup after it commits the replacement route.
    // Yield one task so that cleanup has run; this is a lifecycle boundary, not
    // a polling window or a request-counting delay.
    await page.waitForTimeout(0);

    // The count is frozen from the completed route swap — not merely slower.
    // The fetch wrapper runs before a request can become a CDP event, so no
    // runner-speed-dependent settling delay is part of this baseline.
    const atNavigation = await activityCalls();
    await tickWindow(page);
    expect(await activityCalls()).toBe(atNavigation);

    /*
     * THE ARITHMETIC THE TICKET ACTUALLY ASKS FOR: "navigate away and back a few
     * times, then count requests" — the rate must stay proportional to ELAPSED
     * TIME, not to visit count. The freeze above cannot show this. A cleanup
     * that ran but left something behind (a listener that re-registers, a timer
     * the next mount does not replace) would still freeze while the page is
     * unmounted and then poll at 2x, 3x, 4x once you come back, which is
     * precisely the profile of a tab that dies only after a long session.
     *
     * Three round trips take the mount count to FOUR (each `aiLink` click is a
     * fresh mount), and the click after the loop makes the measured one the
     * FIFTH. Counting matters here only because the numbers are the claim, so
     * they are spelled out rather than left to the reader.
     *
     * The window is then the same two cadences as the first visit, and the cost
     * is exactly the same two requests: virtual time has no runner-speed jitter
     * to tolerate, so no slack is needed.
     */
    for (let revisit = 0; revisit < 3; revisit += 1) {
      await aiLink.click();
      await expect.poll(() => new URL(page.url()).hash).toBe('#/monitor/ai');
      await onAiPage();
      await runsLink.click();
      await expect.poll(() => new URL(page.url()).hash).toBe('#/monitor/runs');
    }

    await aiLink.click();
    await expect.poll(() => new URL(page.url()).hash).toBe('#/monitor/ai');
    await onAiPage();

    const fifthVisitCost = await tickActivityWindow(page, activityCalls);

    // Same window as visit one, so the same cost: not five times the traffic.
    expect(fifthVisitCost).toBe(whileOpen);

    await expectQuiet(page, problems);
  });

  /**
   * #987 — the panel said "Quota UNREADABLE" while the build loop's spend guard
   * had read 58% minutes earlier. The reader deliberately keeps no last-good
   * value, which is right for a gate and useless for a person; the split is in
   * the contract, and these walk both halves of it.
   */
  test.describe('#987 a last-known reading, with its age', () => {
    const LAST_KNOWN_BODY = (ageSeconds: number) => {
      const generatedAt = Math.floor(Date.now() / 1000);
      return {
        generated_at: generatedAt,
        account: { claude: null },
        unavailable: { claude: 'rate_limited' },
        last_known: {
          claude: {
            five_hour: { utilization: 0.31, resets_at: RESETS_AT_SECONDS },
            seven_day: { utilization: 0.58, resets_at: RESETS_AT_SECONDS },
          },
          read_at: generatedAt - ageSeconds,
        },
      };
    };

    test('shows the number beneath the UNREADABLE statement, aged', async ({ page }) => {
      const problems = collectPageProblems(page);
      const guardCalls = await countGuardEndpointCalls(page);
      await stubQuota(page, LAST_KNOWN_BODY(750));

      await page.goto('/#/monitor/ai');
      await fluentRootReady(page);

      const panel = quotaPanel(page);
      // BOTH facts on screen at once: it is unreadable NOW, and this is what it
      // was. Neither displaces the other.
      await expect(panel).toContainText('Claude quota unreadable.');
      await expect(panel).toContainText('Last known reading');
      await expect(panel).toContainText('12m 30s ago');
      await expect(panel).toContainText('not a current figure');
      await expect(panel).toContainText('58%');
      // Past the reader's own refresh cadence, so it says so in words rather
      // than leaving the operator to judge from a duration.
      await expect(panel).toContainText('treat it as out of date');
      // The freshness claim attached to the NUMBER is the number's own age; the
      // request stamp names what it stamps.
      await expect(panel).toContainText('Last checked');
      await expect(panel).not.toContainText('Quota as of');

      // The guard's endpoint is not something a browser has any business
      // calling — this is the honest replacement for the stub that used to
      // sit on that path.
      expect(guardCalls()).toBe(0);

      await expectQuiet(page, problems);
    });

    test('still shows no number when nothing has ever been read', async ({ page }) => {
      const problems = collectPageProblems(page);
      await stubQuota(page, {
        generated_at: Math.floor(Date.now() / 1000),
        account: { claude: null },
        unavailable: { claude: 'no_credential' },
      });

      await page.goto('/#/monitor/ai');
      await fluentRootReady(page);

      const panel = quotaPanel(page);
      await expect(panel).toContainText('Claude quota unreadable.');
      // No last-known block, no manufactured percentage. "Nothing has been
      // read" is a real state and stays representable.
      await expect(panel).not.toContainText('Last known reading');
      await expect(panel).not.toContainText('%');
      await expect(panel.getByRole('table')).toHaveCount(0);

      await expectQuiet(page, problems);
    });
  });

  /**
   * #990 — codex on the panel, through the real render path.
   *
   * The unit tests pin the derivation; these pin that a body carrying a second
   * provider actually reaches the DOM, that an absent one leaves no trace, and
   * that an unreadable one still puts no number on screen.
   */
  test.describe('codex quota (#990)', () => {
    const CLAUDE = {
      five_hour: { utilization: 0.08, resets_at: RESETS_AT_SECONDS },
      seven_day: { utilization: 0.07, resets_at: RESETS_AT_SECONDS },
    };

    test('renders codex beside claude, with its reset instant and its scrape age', async ({
      page,
    }) => {
      const problems = collectPageProblems(page);
      const generatedAt = Math.floor(Date.now() / 1000);
      await stubQuota(page, {
        generated_at: generatedAt,
        account: {
          claude: CLAUDE,
          codex: {
            seven_day: { utilization: 0.64, resets_at: RESETS_AT_SECONDS },
            read_at: generatedAt - 750,
          },
        },
      });

      await page.goto('/#/monitor/ai');
      const panel = quotaPanel(page);

      await expect(panel).toContainText('Codex');
      await expect(panel).toContainText('64%');
      // Both providers, not one displacing the other.
      await expect(panel).toContainText('Claude');
      await expect(panel).toContainText('7%');
      // The reset INSTANT, which is the thing a bare percentage cannot say.
      await expect(panel).toContainText('2099');
      // And the age, because this figure is scraped rather than polled.
      await expect(panel).toContainText('12m 30s ago');
      await expectQuiet(page, problems);
    });

    test('says nothing whatsoever about codex when it is absent from the host', async ({
      page,
    }) => {
      const problems = collectPageProblems(page);
      await stubQuota(page, {
        generated_at: Math.floor(Date.now() / 1000),
        account: { claude: CLAUDE },
      });

      await page.goto('/#/monitor/ai');
      const panel = quotaPanel(page);

      await expect(panel).toContainText('Claude');
      await expect(panel).not.toContainText('Codex');
      await expect(panel).not.toContainText(/unreadable/i);
      await expectQuiet(page, problems);
    });

    test('an unreadable codex names a reason and puts no number on the page', async ({ page }) => {
      const problems = collectPageProblems(page);
      await stubQuota(page, {
        generated_at: Math.floor(Date.now() / 1000),
        account: { claude: null, codex: null },
        unavailable: { claude: 'rate_limited', codex: 'no_reading' },
      });

      await page.goto('/#/monitor/ai');
      const panel = quotaPanel(page);

      await expect(panel).toContainText('Codex quota unreadable.');
      await expect(panel).toContainText('has not run recently enough');
      // Neither provider has a reading, and neither may show a percentage —
      // "0%" would read as wide open, the opposite of "unknown".
      await expect(panel).not.toContainText('%');
      await expectQuiet(page, problems);
    });
  });
});
