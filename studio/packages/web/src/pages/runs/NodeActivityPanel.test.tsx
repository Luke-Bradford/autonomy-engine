import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { expectAccessibleNameContainsText } from '../../testing/accessibleName';
import { MemoryRouter } from 'react-router';
import { renderWithRouter } from '../../testing/renderWithRouter';
import { NodeActivityPanel } from './NodeActivityPanel';
import type { DrawerTab } from './drawerTab';
import { downloadTextFile } from '../../api/download';

vi.mock('../../api/download', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/download')>()),
  downloadTextFile: vi.fn(),
}));
import { emptyNodeCost } from './runSummary';
import { SECURE_REDACTED, type DatasetAddress, type RunStatus } from '@autonomy-studio/shared';
import type { NodeActivity } from './runSummary';

/**
 * #1008 — the "why is there no duration" chain, tested against the ROW rather
 * than through the page.
 *
 * The panel takes a plain `NodeActivity`, and the rows that make this chain
 * interesting are ones the page can only reach through a container timeout. The
 * page-level tests in `RunDetailPage.test.tsx` cover the routed-around case end
 * to end through a real fold; these cover the row shapes directly, which is the
 * only practical way to state the ABANDONED case — `reconcileNodeActivity` is
 * already unit-tested to produce exactly this shape (see its `#867` cases).
 */

function row(over: Partial<NodeActivity> & { nodeId: string }): NodeActivity {
  return {
    cost: emptyNodeCost(),
    costSpansInstances: false,
    toolCalls: [],
    captures: [],
    status: 'pending',
    warningCount: 0,
    attempts: 0,
    outputs: 0,
    lastOutputName: undefined,
    lastOutput: undefined,
    error: undefined,
    failureKind: undefined,
    failureCode: undefined,
    datasetAddresses: undefined,
    input: undefined,
    params: undefined,
    expressions: undefined,
    datasetSnapshots: undefined,
    evaluation: undefined,
    errorDetail: undefined,
    waiting: undefined,
    callParams: undefined,
    inputInstanceId: undefined,
    outputValues: undefined,
    copiedFromRunId: undefined,
    copiedChildRunId: undefined,
    inactive: undefined,
    variableWrite: undefined,
    instanceId: undefined,
    startedAtMs: undefined,
    endedAtMs: undefined,
    spans: [],
    childRunIds: [],
    ...over,
  };
}

/*
 * `renderWithRouter`, not a bare `render`: the Child runs section renders real
 * `<Link>`s, and `useHref` throws outside a router context. The shared helper is
 * the one `RunDetailPage.test.tsx` already uses, so there is no second opinion
 * here about what "a router that exists and goes nowhere" means.
 */
function renderPanel(
  node: NodeActivity,
  runStatus: RunStatus = 'running',
  type?: string | null,
): HTMLElement {
  renderWithRouter(
    <NodeActivityPanel
      node={node}
      name={null}
      type={type}
      runStatus={runStatus}
      live={false}
      onClose={vi.fn()}
    />,
  );
  return screen.getByRole('region', { name: /^Node / });
}

describe('NodeActivityPanel — why there is no duration', () => {
  it('says a routed-around node was never going to run', () => {
    const panel = renderPanel(row({ nodeId: 'a', status: 'skipped', attempts: 0 }));
    expect(panel.textContent).toMatch(/routed around, so it was never going to run/);
  });

  /**
   * THE CASE THE STATUS ALONE GETS WRONG, and the reason the arm tests
   * `attempts` too.
   *
   * `skipped` is not only the routed-around verdict. `abandonLiveChildren`
   * flips a LIVE child — dispatched, parked, retry-pending — straight to
   * `skipped` when its container times out ("abandoned mid-flight, not failed",
   * per the reducer), leaving `attempts` alone; `reconcileNodeActivity` then
   * clears the open span's start, because no close can ever arrive. The row
   * therefore reaches this panel with no `startedAtMs`, a `skipped` status and
   * `attempts >= 1`.
   *
   * On status alone the panel would tell the operator that a node which was
   * running when its container gave up "was never going to run" — a confident
   * wrong explanation, which is worse here than a vague right one.
   */
  it('does NOT tell an abandoned node it was never going to run, though it is skipped too', () => {
    const panel = renderPanel(row({ nodeId: 'a', status: 'skipped', attempts: 1 }));
    expect(panel.textContent).not.toMatch(/never going to run/);
    expect(panel.textContent).not.toMatch(/has not started/);
    // What is true of it, without naming a cause the row cannot support.
    expect(panel.textContent).toMatch(/No span was recorded for this attempt/);
  });

  it('still says a node that nothing has started has not started', () => {
    const panel = renderPanel(row({ nodeId: 'a', status: 'pending', attempts: 0 }));
    expect(panel.textContent).toMatch(/has not started, so there is nothing to measure yet/);
  });

  it.each(['pending', 'ready'] as const)(
    'CX4 (#1320) — a %s node a cancel stopped from starting is "not run", with no "yet"',
    (status) => {
      const panel = renderPanel(row({ nodeId: 'a', status, attempts: 0 }), 'cancelled');
      expect(panel.textContent).toContain('not run (cancelled)');
      expect(panel.textContent).toMatch(/cancelled before this node started/);
      expect(panel.textContent).not.toMatch(/nothing to measure yet/);
    },
  );

  /* #1329 — the started-but-stopped counterpart: its attempt never closed, and
     never will, so "not settled YET" promises an end that is not coming. */
  it.each(['wait_pending', 'external_wait_pending', 'waiting', 'dispatched'] as const)(
    '#1329 — a %s node a cancel stopped mid-attempt says so, with no "yet", in the stopped pill',
    (status) => {
      const panel = renderPanel(
        row({ nodeId: 'a', status, attempts: 1, startedAtMs: 1_000 }),
        'cancelled',
      );
      expect(panel.textContent).toContain('stopped (cancelled)');
      expect(panel.textContent).toMatch(/cancelled while this attempt was live/);
      expect(panel.textContent).not.toMatch(/has not settled yet/);
      expect(panel.querySelector('.node-status')!.className).toBe(
        'node-status node-status-cancelled',
      );
    },
  );

  it('#1329 — a live run keeps the "not settled yet" sentence and the raw-status pill', () => {
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'wait_pending', attempts: 1, startedAtMs: 1_000 }),
    );
    expect(panel.textContent).toMatch(/has not settled yet/);
    expect(panel.querySelector('.node-status')!.className).toBe(
      'node-status node-status-wait_pending',
    );
  });

  it('keeps the copied-node sentence ahead of both', () => {
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'success', attempts: 0, copiedFromRunId: 'run_0' }),
    );
    expect(panel.textContent).toMatch(/not executed in this run/);
    expect(panel.textContent).not.toMatch(/has not started/);
  });

  it('#1669 — a copied INACTIVE node says it did not run in the source run either', () => {
    const panel = renderPanel(
      row({
        nodeId: 'a',
        status: 'success',
        attempts: 0,
        copiedFromRunId: 'run_0',
        inactive: true,
      }),
    );
    expect(panel.querySelector('.node-status')!.textContent).toBe('inactive · succeeded');
    expect(panel.textContent).toMatch(/where the activity was inactive/);
    expect(panel.textContent).not.toMatch(/outputs were computed there/);
  });

  it('RS4 — a copied call node links the child run behind its result', () => {
    const panel = renderPanel(
      row({
        nodeId: 'a',
        status: 'success',
        attempts: 0,
        copiedFromRunId: 'run_0',
        copiedChildRunId: 'child_0',
      }),
    );
    const link = panel.querySelector('a[aria-label="Reused child run child_0"]');
    expect(link?.getAttribute('href')).toMatch(/\/monitor\/runs\/child_0$/);
    expect(panel.textContent).toMatch(/this rerun did not start another/);
  });

  it('RS4 — a copied node with no child names none', () => {
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'success', attempts: 0, copiedFromRunId: 'run_0' }),
    );
    expect(panel.querySelector('a[aria-label^="Reused child"]')).toBeNull();
    expect(panel.textContent).not.toMatch(/child run behind/);
  });
});

/**
 * #996 M6 (#1162, data-movement spec §2.1) — "where did this data go".
 *
 * The dispatch record has been durable since M6 slice B (#1149) and unreadable
 * without a `run_events` query, which §2.1 names as the unacceptable state. The
 * section is PRESENCE-GATED on the fact rather than on the activity type: the
 * panel has no doc and cannot ask what kind a node is, and every node that
 * resolved an address has one recorded.
 */
describe('NodeActivityPanel — the resolved dataset address', () => {
  const SOURCE: DatasetAddress = {
    kind: 'sqlite',
    store: '/data/app.db',
    storeIdentity: '16777232:914',
    object: 'main.people',
  };
  const SINK: DatasetAddress = {
    kind: 'sqlite',
    store: '/data/warehouse.db',
    storeIdentity: '16777232:915',
    object: 'main.people_copy',
  };

  it('names both ends a copy resolved', () => {
    const panel = renderPanel(
      row({ nodeId: 'c', status: 'success', datasetAddresses: { source: SOURCE, sink: SINK } }),
    );
    expect(panel.textContent).toMatch(/Data movement/);
    expect(panel.textContent).toMatch(/'\/data\/app\.db' → 'main\.people'/);
    expect(panel.textContent).toMatch(/'\/data\/warehouse\.db' → 'main\.people_copy'/);
  });

  it('renders no section at all for a node that resolved no dataset', () => {
    const panel = renderPanel(row({ nodeId: 'a', status: 'success' }));
    expect(panel.textContent).not.toMatch(/Data movement/);
  });

  /* #1340 — a parallel foreach's items resolve their own addresses, so the
     section says which item's dispatch it is showing. */
  it('names the foreach item whose address it shows, and names none for a plain node', () => {
    const labelled = renderPanel(
      row({
        nodeId: 'w',
        status: 'dispatched',
        datasetAddresses: { source: SOURCE, sink: SINK },
        inputInstanceId: 'w@2',
      }),
    );
    expect(labelled.textContent).toMatch(/The address of w@2/);
    cleanup();
    const plain = renderPanel(
      row({ nodeId: 'c', status: 'success', datasetAddresses: { source: SOURCE, sink: SINK } }),
    );
    expect(plain.textContent).not.toMatch(/The address of/);
  });

  /** Source-only is real (a read-only dataset activity), and an absent sink is
   *  rendered as absent rather than as a blank row. */
  it('omits the Sink row when the dispatch resolved no sink', () => {
    const panel = renderPanel(
      row({ nodeId: 'c', status: 'success', datasetAddresses: { source: SOURCE } }),
    );
    expect(panel.textContent).toMatch(/Data movement/);
    expect(panel.textContent).toMatch(/Source/);
    expect(panel.textContent).not.toMatch(/Sink/);
  });

  /**
   * A `query` dataset's `object` is `null` BY DESIGN — it is a SELECT over an
   * arbitrary set of tables and reducing it to one name would be a guess
   * (`address.ts`). `describeDatasetAddress` then renders the store alone, which
   * without a word of explanation reads as a truncated render rather than a
   * stated absence.
   */
  it('says why a query end names a store and no object', () => {
    const panel = renderPanel(
      row({
        nodeId: 'c',
        status: 'success',
        datasetAddresses: { source: { ...SOURCE, object: null }, sink: SINK },
      }),
    );
    expect(panel.textContent).toMatch(/'\/data\/app\.db'/);
    expect(panel.textContent).toMatch(/names no single object/);
  });

  /**
   * With two ends on screen and only one of them a query, the sentence has to
   * say WHICH row it explains — "that end" leaves the reader to guess, and the
   * wrong guess is the truncated-render misreading the sentence exists to kill.
   */
  it('names the source when only the source is a query', () => {
    const panel = renderPanel(
      row({
        nodeId: 'c',
        status: 'success',
        datasetAddresses: { source: { ...SOURCE, object: null }, sink: SINK },
      }),
    );
    expect(panel.textContent).toMatch(/recorded for the source\./);
    expect(panel.textContent).not.toMatch(/sink\./);
  });

  it('names the sink when only the sink is a query', () => {
    const panel = renderPanel(
      row({
        nodeId: 'c',
        status: 'success',
        datasetAddresses: { source: SOURCE, sink: { ...SINK, object: null } },
      }),
    );
    expect(panel.textContent).toMatch(/recorded for the sink\./);
    expect(panel.textContent).not.toMatch(/for the source/);
  });

  it('names both ends when both are queries', () => {
    const panel = renderPanel(
      row({
        nodeId: 'c',
        status: 'success',
        datasetAddresses: {
          source: { ...SOURCE, object: null },
          sink: { ...SINK, object: null },
        },
      }),
    );
    expect(panel.textContent).toMatch(/recorded for the source and sink\./);
  });

  it('does not offer that explanation when both ends name an object', () => {
    const panel = renderPanel(
      row({ nodeId: 'c', status: 'success', datasetAddresses: { source: SOURCE, sink: SINK } }),
    );
    expect(panel.textContent).not.toMatch(/names no single object/);
  });
});

/**
 * #1231 (U20 slice 1) — the child-run drill.
 *
 * Asserted on the ROW rather than through the page for the reason the file's
 * head docblock already gives: the interesting shapes here are ones the page
 * can only reach through a crash or a container timeout.
 */
describe('NodeActivityPanel — child runs', () => {
  function childSection(panel: HTMLElement): HTMLElement {
    return within(panel).getByRole('group', { name: 'Child runs' });
  }

  it('renders no Child runs section for a node that spawned none', () => {
    const panel = renderPanel(row({ nodeId: 'a', status: 'success' }));
    expect(within(panel).queryByRole('region', { name: 'Child runs' })).toBeNull();
  });

  it('links the one child a call node spawned, named so it is not a bare id', () => {
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'waiting', attempts: 1, childRunIds: ['run_child1'] }),
    );
    const link = within(childSection(panel)).getByRole('link', { name: 'Child run run_child1' });
    /* The visible text is the id, so the name has to END with it — the same
       relationship shape `Source`/`Parent` use, checked the same way (#1240). */
    expectAccessibleNameContainsText(link);
    expect(link).toHaveAttribute('href', '/monitor/runs/run_child1');
    /* The visible text stays the raw id — it is what the event feed and the
       runs list are keyed on, so naming the link must not cost the lookup. */
    expect(link.textContent).toBe('run_child1');
  });

  it('lists every child a re-opened call node spawned, as a list', () => {
    const panel = renderPanel(
      row({
        nodeId: 'a',
        status: 'success',
        attempts: 2,
        childRunIds: ['run_c1', 'run_c2'],
      }),
    );
    const section = childSection(panel);
    expect(within(section).getAllByRole('listitem')).toHaveLength(2);
    expect(within(section).getByRole('link', { name: 'Child run run_c1' })).toBeInTheDocument();
    expect(within(section).getByRole('link', { name: 'Child run run_c2' })).toBeInTheDocument();
    /* The multiplicity is STRUCTURAL — a back-edge loop round spawns an
       additional child and a parallel foreach folds its items onto one row — so
       the section must say why there is more than one rather than let it read
       as a duplicate. */
    expect(section.textContent).toMatch(/loop round|foreach/);
  });

  /*
   * THE STATE THE TICKET IS ABOUT, and the one a naive `length > 0` gate ships
   * silent. The reducer parks the node on the `startChild` COMMAND; the
   * `call.started` announcement lands only after the child row exists. So a node
   * reads `waiting` with no id at all: transiently on every live spawn, and
   * permanently if the server died between the command and the append (#1041).
   * Rendering nothing there says "no children" about a node that has one.
   */
  it('says why a waiting call node has no child to show yet', () => {
    const panel = renderPanel(row({ nodeId: 'a', status: 'waiting', attempts: 1 }));
    expect(panel.textContent).toMatch(/has not been announced/);
  });

  it('does not offer that explanation once the child is announced', () => {
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'waiting', attempts: 1, childRunIds: ['run_child1'] }),
    );
    expect(panel.textContent).not.toMatch(/has not been announced/);
  });

  /*
   * `childRunIds` is append-only and never cleared, so this section outlives the
   * park it was opened for. It may therefore never claim a child is RUNNING —
   * nothing on the row carries a child's status, and a `skipped` call node
   * (a container timeout via `abandonLiveChildren`) can hold one that is.
   */
  it('caps a 200-child fan-out at 50 links and reveals the rest by keyboard', async () => {
    const user = userEvent.setup();
    const ids = Array.from({ length: 200 }, (_, i) => `run_c${i}`);
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'success', attempts: 1, childRunIds: ids }),
    );
    const section = childSection(panel);
    expect(within(section).getAllByRole('link')).toHaveLength(50);
    expect(within(section).getAllByRole('listitem')).toHaveLength(50);
    expect(within(section).queryByRole('link', { name: 'Child run run_c50' })).toBeNull();
    const button = within(section).getByRole('button', { name: /Show all 200/ });
    button.focus();
    await user.keyboard('{Enter}');
    const links = within(section).getAllByRole('link');
    expect(links).toHaveLength(200);
    expect(within(section).getAllByRole('listitem')).toHaveLength(200);
    expect(within(section).queryByRole('button', { name: /Show all/ })).toBeNull();
    for (const id of ids) {
      expect(within(section).getByRole('link', { name: `Child run ${id}` })).toHaveAttribute(
        'href',
        `/monitor/runs/${id}`,
      );
    }
  });

  it('offers no Show all button at or under the cap', () => {
    const ids = Array.from({ length: 50 }, (_, i) => `run_c${i}`);
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'success', attempts: 1, childRunIds: ids }),
    );
    expect(within(childSection(panel)).queryByRole('button', { name: /Show all/ })).toBeNull();
    expect(within(childSection(panel)).getAllByRole('link')).toHaveLength(50);
  });

  it('never claims a listed child is still running', () => {
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'skipped', attempts: 1, childRunIds: ['run_c1'] }),
    );
    expect(childSection(panel).textContent).not.toMatch(/in flight|still running|is running/);
  });
});

/**
 * #869 — the Outputs block is bounded in the DOM, not merely on screen.
 *
 * `index.css` clamped `.node-detail-outputs` to `12rem` with a scrollbar, which
 * stops a payload taking over the panel and does nothing about the document: an
 * agent node's `text` output is realistically tens of KB and a `foreach` fan-in
 * has no bound at all, and every character of it was serialized and mounted.
 *
 * The tail is exactly what someone debugging a bad output came to read, so a
 * bare truncation would trade one defect for a worse one. These pin the whole
 * contract: bounded by default, the withholding STATED, and the remainder
 * reachable — including by keyboard, and including after the panel is reused
 * for a different node.
 */
describe('NodeActivityPanel — the outputs payload is bounded in the DOM', () => {
  const CAP = 4000;
  /* A marker in the TAIL, past the cap. Asserting on it rather than on a length
     alone is what makes these tests fail for the right reason: a cap that was
     applied to the wrong end, or not at all, both move this string. */
  const TAIL = 'THE_TAIL_MARKER';
  /** A single output value whose serialization overshoots the cap by `over`. */
  function bigRow(over: number) {
    // `{\n  "text": "…"\n}` — 16 characters of envelope around the padded
    // value, since the drawer indents its JSON (#1484 M2).
    const pad = 'x'.repeat(CAP + over - 16 - TAIL.length);
    return row({
      nodeId: 'a',
      status: 'success',
      attempts: 1,
      outputValues: { text: pad + TAIL },
    });
  }
  const outputsCode = (panel: HTMLElement): HTMLElement => {
    const el = panel.querySelector('.node-detail-outputs');
    if (el === null) throw new Error('no outputs element');
    return el as HTMLElement;
  };
  const toggle = (panel: HTMLElement) =>
    within(panel).queryByRole('button', { name: /Show (all|first)/ });

  it('leaves a payload under the cap exactly as it was, with no disclosure', () => {
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'success', attempts: 1, outputValues: { text: 'short' } }),
    );
    expect(outputsCode(panel).textContent).toBe('{\n  "text": "short"\n}');
    expect(toggle(panel)).toBeNull();
    expect(panel.textContent).not.toMatch(/showing the first/);
  });

  it('keeps a payload of exactly the cap whole — the boundary is not off by one', () => {
    const panel = renderPanel(bigRow(0));
    expect(outputsCode(panel).textContent).toHaveLength(CAP);
    expect(panel.textContent).toContain(TAIL);
    expect(toggle(panel)).toBeNull();
  });

  it('holds the tail of an oversized payload OUT of the DOM, and says how much', () => {
    const panel = renderPanel(bigRow(2000));
    expect(outputsCode(panel).textContent).toHaveLength(CAP);
    // Not merely short: the withheld tail is absent from the whole panel.
    expect(panel.textContent).not.toContain(TAIL);
    expect(panel.textContent).toMatch(
      new RegExp(`showing the first ${CAP} of ${CAP + 2000} characters`),
    );
    expect(toggle(panel)).toHaveAttribute('aria-expanded', 'false');
  });

  /*
   * The cap counts UTF-16 code units, and an astral character is two of them —
   * `JSON.stringify` emits the pair raw rather than escaping it. A cut landing
   * between the halves would mount a lone high surrogate, and the payload would
   * end in a replacement glyph rather than ending where it was cut.
   */
  it('does not cut an astral character in half at the boundary', () => {
    // 13 chars of `{\n  "text": "` envelope, so a value offset of 3986 puts
    // the emoji's HIGH half at index 3999 — the last unit a nominal cut keeps.
    const value = 'x'.repeat(CAP - 14) + '\u{1F680}' + 'y'.repeat(2000);
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'success', attempts: 1, outputValues: { text: value } }),
    );
    const rendered = outputsCode(panel).textContent ?? '';
    expect(rendered).toHaveLength(CAP - 1);
    // The mounted string is well-formed: no unpaired surrogate anywhere in it.
    expect(rendered).toMatch(/^[\s\S]*$/u);
    expect(rendered.codePointAt(rendered.length - 1)).toBe('x'.codePointAt(0));
    // The hint reports what was MOUNTED, not the nominal cap — otherwise the
    // two numbers on screen would disagree by one for no stated reason.
    expect(panel.textContent).toMatch(new RegExp(`showing the first ${CAP - 1} of`));
  });

  it('reveals the remainder on request, and takes it back', async () => {
    const user = userEvent.setup();
    const panel = renderPanel(bigRow(2000));
    const button = toggle(panel);
    if (button === null) throw new Error('no disclosure');

    await user.click(button);
    expect(outputsCode(panel).textContent).toHaveLength(CAP + 2000);
    expect(panel.textContent).toContain(TAIL);
    expect(toggle(panel)).toHaveAttribute('aria-expanded', 'true');

    await user.click(toggle(panel) as HTMLElement);
    expect(outputsCode(panel).textContent).toHaveLength(CAP);
    expect(panel.textContent).not.toContain(TAIL);
  });

  /*
   * The disclosure alone does not close the ticket, and this is the case that
   * proves it: selecting the block by hand while it is COLLAPSED yields the cut
   * string. The copy control must therefore hand over the WHOLE value without
   * first requiring the display to change, or the cap would have turned a
   * display bound into a data one.
   */
  it('copies the whole value while still collapsed', async () => {
    const user = userEvent.setup();
    const node = bigRow(2000);
    const panel = renderPanel(node);

    // Still collapsed: what is on screen is the cut string.
    expect(outputsCode(panel).textContent).toHaveLength(CAP);

    await user.click(within(panel).getByRole('button', { name: /^Copy all / }));
    expect(await navigator.clipboard.readText()).toBe(JSON.stringify(node.outputValues, null, 2));
    expect(panel.textContent).toContain('Copied the full value');
  });

  /*
   * `navigator.clipboard` is undefined outside a secure context and `writeText`
   * can still reject under a permissions policy. A copy that quietly did nothing
   * would leave the operator believing they hold the full value — the same lie
   * in a different place — so a refusal is SAID, and the disclosure stays as the
   * path that needs no API at all.
   */
  it('says so when the clipboard refuses, rather than looking like it worked', async () => {
    const user = userEvent.setup();
    const panel = renderPanel(bigRow(2000));
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('denied'));

    await user.click(within(panel).getByRole('button', { name: /^Copy all / }));
    await screen.findByText(/Could not copy/);
    expect(panel.textContent).not.toContain('Copied the full value');
    // The reveal is still offered — it is the path that needs no clipboard.
    expect(toggle(panel)).not.toBeNull();
  });

  /*
   * The review's NITPICK on #1251, taken as a defect rather than deferred. Two
   * clicks before the first `writeText` settles leave TWO promises racing to
   * write ONE outcome slot, and the loser is whichever settles LAST, not
   * whichever the operator asked for last. The reachable misreport is a stale
   * "Could not copy" over a write that in fact succeeded — fail-safe in
   * direction (it steers to the disclosure, which needs no clipboard) but a
   * lie about what happened all the same, in a control whose entire reason for
   * existing is that a copy which silently did nothing must not read as one
   * that worked.
   *
   * Single-flight kills the race at its source rather than resolving it: with
   * only one attempt in flight there is only one outcome to report, so no
   * ordering question arises. `useBusyAction` is that guard — a ref checked
   * SYNCHRONOUSLY, because two clicks in one tick both read the same stale
   * `disabled` state before React re-renders.
   */
  it('runs one copy at a time, so a second click cannot report over the first', async () => {
    const user = userEvent.setup();
    const panel = renderPanel(bigRow(2000));
    let settle!: () => void;
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockReturnValueOnce(
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );

    const button = within(panel).getByRole('button', { name: /^Copy all / });
    await user.click(button);
    await user.click(button);

    // The second click found the first still in flight and did nothing.
    expect(write).toHaveBeenCalledTimes(1);

    settle();
    await screen.findByText(/Copied the full value/);
    expect(panel.textContent).not.toContain('Could not copy');
    // Released once settled, so the control is not a one-shot.
    expect(within(panel).getByRole('button', { name: /^Copy all / })).not.toBeDisabled();
  });

  /*
   * The companion to the case above, and the one that matters more: a guard
   * that leaks on the FAILURE path turns a refused copy into a permanently dead
   * button, which is a worse outcome than the misreport the guard exists to
   * prevent. `useBusyAction` releases in a `finally`, so the release does not
   * depend on which branch ran — this pins that, because the release is the part
   * a later change to the `act` shape could quietly break.
   */
  it('releases the guard after a refused copy, so the control is not dead', async () => {
    const user = userEvent.setup();
    const panel = renderPanel(bigRow(2000));
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValueOnce(new Error('denied'));

    const button = () => within(panel).getByRole('button', { name: /^Copy all / });
    await user.click(button());
    await screen.findByText(/Could not copy/);
    expect(button()).not.toBeDisabled();

    // The retry is a real second attempt, not a click the guard swallowed.
    await user.click(button());
    expect(write).toHaveBeenCalledTimes(2);
    await screen.findByText(/Copied the full value/);
  });

  it('offers no copy control at all where the clipboard does not exist', () => {
    const original = navigator.clipboard;
    // A control that cannot work is worse than no control.
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    try {
      const panel = renderPanel(bigRow(2000));
      expect(within(panel).queryByRole('button', { name: /^Copy all / })).toBeNull();
      expect(toggle(panel)).not.toBeNull();
    } finally {
      Object.defineProperty(navigator, 'clipboard', { value: original, configurable: true });
    }
  });

  /*
   * The reveal is a `<button>` so that it answers the keyboard, not the pointer
   * alone. A `div` with an onClick would pass every assertion above and be
   * unreachable for anyone not using a mouse.
   */
  it('reveals by keyboard as well as by pointer', async () => {
    const user = userEvent.setup();
    const panel = renderPanel(bigRow(2000));
    (toggle(panel) as HTMLElement).focus();
    await user.keyboard('{Enter}');
    expect(panel.textContent).toContain(TAIL);
  });

  /*
   * `RunDetailPage` swaps this panel IN PLACE when another node is opened — it
   * is not remounted. Without an identity key on the section, `expanded` would
   * survive the swap and mount the NEXT node's whole un-requested payload: the
   * cap defeated by the control that relieves it.
   */
  it('does not carry an expansion from one node onto the next', async () => {
    /* A harness that SWAPS the node prop on a mounted panel, which is what
       `RunDetailPage` does — deliberately not RTL's `rerender`, which would
       replace the router wrapper `renderWithRouter` provides and take the
       reconciliation being tested with it. */
    function Swapper({ nodes }: { nodes: NodeActivity[] }) {
      const [i, setI] = useState(0);
      return (
        <>
          <button type="button" onClick={() => setI(1)}>
            open the next node
          </button>
          <NodeActivityPanel
            node={nodes[i] as NodeActivity}
            name={null}
            runStatus="running"
            live={false}
            onClose={vi.fn()}
          />
        </>
      );
    }
    const user = userEvent.setup();
    renderWithRouter(<Swapper nodes={[bigRow(2000), { ...bigRow(2000), nodeId: 'b' }]} />);

    await user.click(screen.getByRole('button', { name: /Show all/ }));
    expect(screen.getByRole('region', { name: /^Node / }).textContent).toContain(TAIL);

    await user.click(screen.getByRole('button', { name: 'open the next node' }));
    const panel = screen.getByRole('region', { name: /^Node / });
    expect(outputsCode(panel).textContent).toHaveLength(CAP);
    expect(panel.textContent).not.toContain(TAIL);
  });
});

describe('NodeActivityPanel — the latest streamed value (#1299)', () => {
  it("shows the current attempt's latest tick, name and value", () => {
    const panel = renderPanel(
      row({
        nodeId: 'a',
        outputs: 2,
        lastOutputName: 'progress',
        lastOutput: { name: 'progress', value: { rowsRead: 2000, rowsInFlight: 1500 } },
      }),
    );
    expect(panel.textContent).toContain(
      '2 events (latest: progress = {"rowsRead":2000,"rowsInFlight":1500})',
    );
  });

  it('falls back to the name alone once a re-dispatch cleared the value', () => {
    const panel = renderPanel(
      row({ nodeId: 'a', outputs: 1, lastOutputName: 'progress', lastOutput: undefined }),
    );
    expect(panel.textContent).toContain('1 event (latest: progress)');
  });
});

describe('NodeActivityPanel — the secure marker is explained (#1312)', () => {
  const HINT = /withheld from the run log.*Secure output/;

  it('explains a redacted output value', () => {
    const panel = renderPanel(
      row({ nodeId: 'a', status: 'success', outputValues: { body: '[redacted: secure]' } }),
    );
    expect(panel.textContent).toMatch(HINT);
    expect(panel.textContent).not.toMatch(/did not match its declared output type/);
  });

  it('explains the invalid variant as well', () => {
    const panel = renderPanel(
      row({
        nodeId: 'a',
        status: 'failure',
        outputValues: { count: '[redacted: secure, invalid]' },
      }),
    );
    expect(panel.textContent).toMatch(HINT);
    expect(panel.textContent).toMatch(/did not match its declared output type/);
  });

  it('explains a redacted streamed output (its name is redacted too)', () => {
    const panel = renderPanel(
      row({ nodeId: 'a', outputs: 1, lastOutputName: '[redacted: secure]', lastOutput: undefined }),
    );
    expect(panel.textContent).toMatch(HINT);
  });

  it('says nothing about redaction when no value is redacted', () => {
    const panel = renderPanel(
      row({
        nodeId: 'a',
        status: 'success',
        outputs: 1,
        lastOutputName: 'progress',
        outputValues: { body: 'redacted: secure' },
      }),
    );
    expect(panel.textContent).not.toMatch(HINT);
  });
});

describe('NodeActivityPanel — what a run recorded for audit (#1567)', () => {
  const inputSection = () => {
    fireEvent.click(screen.getByRole('tab', { name: 'Input' }));
    return screen.queryByRole('heading', { name: 'Input' })?.closest<HTMLElement>('.section');
  };
  const record = (value: unknown) => {
    const text = JSON.stringify(value);
    return { text, chars: text.length };
  };

  it('shows the SQL a query dataset ran, and the dataset record beside it', () => {
    const sql = 'SELECT COUNT(*) AS n FROM rejects';
    renderPanel(
      row({
        nodeId: 'count_rejects',
        input: record({ firstRowOnly: true }),
        datasetSnapshots: record({ source: { kind: 'query', config: { sql } } }),
      }),
    );
    const section = inputSection() as HTMLElement;
    expect(within(section).getByRole('heading', { name: 'Query' })).toBeTruthy();
    expect(within(section).getByText(sql)).toBeTruthy();
    expect(within(section).getByRole('heading', { name: 'Datasets' })).toBeTruthy();
  });

  it('shows an If’s evaluation, though it recorded no input', () => {
    const evaluation = {
      field: 'condition',
      expression: '${greater(nodes.count_rejects.output.rows[0].n, 0)}',
      operands: { 'nodes.count_rejects.output.rows[0].n': 20 },
      result: 'true',
    };
    renderPanel(row({ nodeId: 'if1', status: 'success', evaluation: record(evaluation) }));
    const section = inputSection() as HTMLElement;
    expect(within(section).getByRole('heading', { name: 'Evaluation' })).toBeTruthy();
    expect(section.textContent).toContain('nodes.count_rejects.output.rows[0].n');
    expect(section.textContent).not.toMatch(/config was not recorded/);
  });

  it('withholds a secure node’s expressions', () => {
    renderPanel(
      row({
        nodeId: 'a',
        input: { text: SECURE_REDACTED, chars: 40 },
        expressions: { text: SECURE_REDACTED, chars: 90 },
      }),
    );
    const section = inputSection() as HTMLElement;
    expect(within(section).getByRole('heading', { name: 'Expressions' })).toBeTruthy();
    expect(within(section).getAllByText(/withheld from the run log/)).toHaveLength(2);
  });

  it('shows a thrown error’s causes and stack under Details', () => {
    renderPanel(
      row({
        nodeId: 'a',
        status: 'failure',
        error: 'write failed',
        errorDetail: {
          causes: [{ message: 'write failed' }, { message: 'disk full', code: 'ENOSPC' }],
          stack: ['at w (packages/server/src/a.ts:1:1)'],
        },
      }),
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Error' }));
    expect(screen.getByText('Details')).toBeTruthy();
    expect(screen.getByText('ENOSPC')).toBeTruthy();
    expect(screen.getByText('at w (packages/server/src/a.ts:1:1)')).toBeTruthy();
  });
});

describe('NodeActivityPanel — the dispatched input (#890)', () => {
  /** The Input tab's section, after selecting that tab (#1484 M2): a hidden
   * tab's heading has no role to find, so a negative check without the click
   * would pass whatever the panel rendered. */
  const inputSection = () => {
    fireEvent.click(screen.getByRole('tab', { name: 'Input' }));
    return screen.queryByRole('heading', { name: 'Input' })?.closest<HTMLElement>('.section');
  };
  /** A recorded text as the drawer shows it: indented when it parses. */
  const shown = (section: HTMLElement, id: string) =>
    section.querySelector(`#${id}`)?.textContent ?? null;
  const pretty = (text: string) => JSON.stringify(JSON.parse(text), null, 2);

  it('shows the recorded input text', () => {
    renderPanel(row({ nodeId: 'a', input: { text: '{"url":"https://x/alice"}', chars: 25 } }));
    const section = inputSection();
    expect(section).toBeTruthy();
    expect(shown(section as HTMLElement, 'node-detail-input-config')).toBe(
      pretty('{"url":"https://x/alice"}'),
    );
    expect(within(section as HTMLElement).queryByText(/stored the first/)).toBeNull();
  });

  it('has no Input section for a node that recorded none', () => {
    renderPanel(row({ nodeId: 'a' }));
    expect(inputSection()).toBeFalsy();
  });

  it('says how much of a cut input the log kept, and which foreach item it is', () => {
    renderPanel(
      row({
        nodeId: 'w',
        input: { text: '{"s":"aaa', chars: 9000, truncated: true },
        inputInstanceId: 'w@2',
      }),
    );
    const section = inputSection() as HTMLElement;
    expect(within(section).getByText(/stored the first 9 of 9000 characters/)).toBeTruthy();
    expect(within(section).getByText('w@2')).toBeTruthy();
  });

  it('says a secure input was withheld instead of printing the marker as if it were the input', () => {
    renderPanel(row({ nodeId: 'a', input: { text: SECURE_REDACTED, chars: 40 } }));
    const section = inputSection() as HTMLElement;
    expect(within(section).getByText(/withheld from the run log/)).toBeTruthy();
    expect(section.querySelector('.node-detail-outputs')).toBeNull();
  });

  it('shows the resolved parameters under their own heading, apart from the config', () => {
    const params = '{"connectionParams":{"maxEntries":5}}';
    renderPanel(
      row({
        nodeId: 'a',
        input: { text: '{"path":"/tmp"}', chars: 15 },
        params: { text: params, chars: params.length },
      }),
    );
    const section = inputSection() as HTMLElement;
    expect(within(section).getByRole('heading', { name: 'Parameters' })).toBeTruthy();
    expect(shown(section, 'node-detail-input-params')).toBe(pretty(params));
    expect(shown(section, 'node-detail-input-config')).toBe(pretty('{"path":"/tmp"}'));
  });

  it('has no Parameters heading for a dispatch that bound none', () => {
    renderPanel(row({ nodeId: 'a', input: { text: '{}', chars: 2 } }));
    expect(inputSection()).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Parameters' })).toBeNull();
  });

  it('shows parameters with no recorded config, and says the config is missing rather than empty', () => {
    renderPanel(row({ nodeId: 'a', params: { text: '{"connectionParams":{"m":1}}', chars: 28 } }));
    const section = inputSection() as HTMLElement;
    expect(within(section).getByText(/config was not recorded/)).toBeTruthy();
    expect(shown(section, 'node-detail-input-params')).toBe(pretty('{"connectionParams":{"m":1}}'));
  });

  it('withholds secure parameters with the same wording as the input', () => {
    renderPanel(
      row({
        nodeId: 'a',
        input: { text: SECURE_REDACTED, chars: 7 },
        params: { text: SECURE_REDACTED, chars: 50 },
      }),
    );
    const section = inputSection() as HTMLElement;
    expect(within(section).getAllByText(/withheld from the run log/)).toHaveLength(2);
    expect(within(section).getByText(/\(50 characters\)/)).toBeTruthy();
    expect(section.querySelector('.node-detail-outputs')).toBeNull();
  });

  it('says how much of cut parameters the log kept', () => {
    renderPanel(
      row({ nodeId: 'a', params: { text: '{"connectionParams"', chars: 9000, truncated: true } }),
    );
    expect(
      within(inputSection() as HTMLElement).getByText(/stored the first 19 of 9000 characters/),
    ).toBeTruthy();
  });
});

describe('NodeActivityPanel — the variable a writer wrote (#844 V7)', () => {
  function writeSection(panel: HTMLElement): HTMLElement | null {
    const heading = within(panel).queryByRole('heading', { name: 'Variable write' });
    return heading?.closest<HTMLElement>('.section') ?? null;
  }

  it('says a `set` REPLACED the named variable, with the value from its event', () => {
    const panel = renderPanel(
      row({
        nodeId: 's',
        status: 'success',
        outputValues: {},
        variableWrite: { op: 'set', name: 'count', value: 5 },
      }),
    );
    const section = writeSection(panel);
    expect(section?.textContent).toContain('Set count to:');
    expect(section?.querySelector('code.node-detail-outputs')?.textContent).toBe('5');
    cleanup();
  });

  it('says an `append` added ONE element, shown as JSON', () => {
    const panel = renderPanel(
      row({
        nodeId: 'a',
        status: 'success',
        outputValues: {},
        variableWrite: { op: 'append', name: 'rows', value: 'x' },
      }),
    );
    const section = writeSection(panel);
    expect(section?.textContent).toContain('Appended to rows:');
    expect(section?.querySelector('code.node-detail-outputs')?.textContent).toBe('"x"');
    cleanup();
  });

  it('has no such section on a node that wrote nothing', () => {
    const panel = renderPanel(row({ nodeId: 'n', status: 'success', outputValues: {} }));
    expect(writeSection(panel)).toBeNull();
    cleanup();
  });
});

describe('NodeActivityPanel — the drawer tabs (#1484 OR35 M2)', () => {
  /** The selected tab's name. By role and name rather than `textContent`:
   * Fluent renders an unselected tab's label twice, to reserve its bold width. */
  const selected = () =>
    ['Input', 'Output', 'Error', 'Logs'].find(
      (name) => screen.getByRole('tab', { name }).getAttribute('aria-selected') === 'true',
    );
  const tab = (name: string) => screen.getByRole('tab', { name });
  const visiblePanel = () => screen.getByRole('tabpanel');
  const downloads = () => vi.mocked(downloadTextFile).mock.calls;

  it('offers Input, Output, Error and Logs, and a record opens on its output', () => {
    renderPanel(row({ nodeId: 'a', status: 'success', attempts: 1, outputValues: { n: 1 } }));
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(4);
    ['Input', 'Output', 'Error', 'Logs'].forEach((name, i) => expect(tabs[i]).toBe(tab(name)));
    expect(selected()).toBe('Output');
    expect(within(visiblePanel()).getByRole('heading', { name: 'Outputs' })).toBeTruthy();
  });

  it('opens a failed record on its Error, verbatim with its line breaks', () => {
    renderPanel(
      row({
        nodeId: 'a',
        status: 'failure',
        attempts: 1,
        error: 'line one\n  line two',
        failureKind: 'transient',
      }),
    );
    expect(selected()).toBe('Error');
    const pre = visiblePanel().querySelector('pre.node-error-text');
    expect(pre?.textContent).toBe('line one\n  line two');
    expect(within(visiblePanel()).getByText('transient')).toBeTruthy();
  });

  it('opens a record whose error awaits a retry on Error too, not only a failed one', () => {
    renderPanel(row({ nodeId: 'a', status: 'retry_pending', attempts: 1, error: 'flaky' }));
    expect(selected()).toBe('Error');
    expect(visiblePanel().querySelector('pre.node-error-text')?.textContent).toBe('flaky');
  });

  it('#1746 — says why a Wait until is parked, when it next checks and when it gives up', () => {
    const at = Date.UTC(2026, 9, 4, 10, 42, 5);
    renderPanel(
      row({
        nodeId: 'g',
        status: 'wait_pending',
        attempts: 1,
        waiting: {
          reason: "'in/a.csv' is 2 bytes, waiting for 4",
          nextCheckAt: at,
          giveUpAt: at + 12 * 3_600_000,
        },
      }),
    );
    const note = document.querySelector('.node-waiting');
    expect(note?.textContent).toContain("Waiting: 'in/a.csv' is 2 bytes, waiting for 4");
    expect(note?.textContent).toMatch(/next check \d\d:\d\d:\d\d, gives up \d\d:\d\d:\d\d/);
  });

  it('#1746 — says nothing of a wait on a node that is no longer parked', () => {
    renderPanel(
      row({
        nodeId: 'g',
        status: 'failure',
        attempts: 1,
        waiting: { reason: 'stale', nextCheckAt: undefined, giveUpAt: undefined },
      }),
    );
    expect(document.querySelector('.node-waiting')).toBeNull();
  });

  it('names the attempt on the Error tab when the drawer shows one', () => {
    renderWithRouter(
      <NodeActivityPanel
        node={row({ nodeId: 'a', status: 'failure', attempts: 1, error: 'boom' })}
        name="Copy data 1"
        runStatus="failure"
        live={false}
        onClose={vi.fn()}
        run={{ attempt: 2, iteration: '', skipWhy: null }}
      />,
    );
    const meta = visiblePanel().querySelector('dl.run-meta');
    expect(meta).toHaveTextContent('Attempt2');
  });

  it('says so on each tab that has nothing, rather than showing a blank panel', async () => {
    const user = userEvent.setup();
    renderPanel(row({ nodeId: 'a', status: 'skipped' }));
    expect(visiblePanel()).toHaveTextContent('No output was recorded for this activity run.');
    await user.click(tab('Input'));
    expect(visiblePanel()).toHaveTextContent('No input was recorded for this activity run.');
    await user.click(tab('Error'));
    expect(visiblePanel()).toHaveTextContent('This activity run did not fail.');
  });

  it('keeps the child-run link above the tabs, so a failed call opens with it in view', () => {
    renderPanel(
      row({ nodeId: 'call', status: 'failure', attempts: 1, childRunIds: ['run_child'] }),
    );
    expect(selected()).toBe('Error');
    const link = screen.getByRole('link', { name: /run_child/ });
    expect(link.closest('[role="tabpanel"]')).toBeNull();
  });

  it('follows the host when it holds the choice, and reports a pick', async () => {
    const user = userEvent.setup();
    function Host() {
      const [t, setT] = useState<DrawerTab | null>('logs');
      return (
        <NodeActivityPanel
          node={row({ nodeId: 'a', status: 'failure', attempts: 1, error: 'boom' })}
          name={null}
          runStatus="failure"
          live={false}
          onClose={vi.fn()}
          tab={t}
          onTab={setT}
        />
      );
    }
    renderWithRouter(<Host />);
    expect(selected()).toBe('Logs');
    await user.click(tab('Input'));
    expect(selected()).toBe('Input');
  });

  it('offers Copy and Download on a short output, and downloads the whole indented value', async () => {
    const user = userEvent.setup();
    vi.mocked(downloadTextFile).mockClear();
    renderWithRouter(
      <NodeActivityPanel
        node={row({ nodeId: 'a', status: 'success', attempts: 1, outputValues: { n: 1 } })}
        name={null}
        runStatus="success"
        live={false}
        onClose={vi.fn()}
        fileStem="run-abc-copy-data-1"
      />,
    );
    expect(
      within(visiblePanel()).getByRole('button', { name: 'Copy all 12 characters of outputs' }),
    ).toBeTruthy();
    await user.click(within(visiblePanel()).getByRole('button', { name: 'Download outputs' }));
    expect(downloads()).toEqual([
      ['run-abc-copy-data-1-output.json', '{\n  "n": 1\n}', 'application/json'],
    ]);
  });

  it('downloads a cut input as a truncated text file, and offers nothing for a withheld one', async () => {
    const user = userEvent.setup();
    vi.mocked(downloadTextFile).mockClear();
    renderPanel(
      row({
        nodeId: 'a',
        input: { text: SECURE_REDACTED, chars: 7 },
        params: { text: '{"connectionParams"', chars: 9000, truncated: true },
      }),
    );
    await user.click(tab('Input'));
    const buttons = within(visiblePanel()).getAllByRole('button', { name: /^Download / });
    expect(buttons).toHaveLength(1);
    await user.click(buttons[0]!);
    expect(downloads()).toEqual([
      ['a-parameters-truncated.txt', '{"connectionParams"', 'text/plain'],
    ]);
  });

  it("lists the attempt's streamed lines on Logs, and downloads every one as NDJSON", async () => {
    const user = userEvent.setup();
    vi.mocked(downloadTextFile).mockClear();
    const lines = Array.from({ length: 205 }, (_, i) => ({
      seq: i,
      ts: Date.UTC(2026, 9, 7, 12, 0, 0, i),
      name: 'rows',
      value: i,
    }));
    renderWithRouter(
      <NodeActivityPanel
        node={row({ nodeId: 'a', status: 'success', attempts: 1, outputs: 205 })}
        name={null}
        runStatus="success"
        live={false}
        onClose={vi.fn()}
        run={{ attempt: 1, iteration: '', skipWhy: null, lines }}
      />,
    );
    await user.click(tab('Logs'));
    const table = visiblePanel().querySelector('.node-logs table') as HTMLElement;
    const rows = table.querySelectorAll<HTMLTableRowElement>('tbody tr');
    // The most recent page of 200, and where it sits (#1772).
    expect(rows).toHaveLength(200);
    expect(rows[0]).toHaveTextContent('rows5');
    expect(rows[199]).toHaveTextContent('rows204');
    expect(visiblePanel()).toHaveTextContent('Lines 6–205 of 205');
    // To the millisecond.
    expect(rows[199]!.cells[0]!.textContent).toMatch(/\.204$/);

    await user.click(within(visiblePanel()).getByRole('button', { name: 'Download 205 lines' }));
    const [[name, text, mime]] = downloads() as [[string, string, string]];
    expect(name).toBe('a-logs.ndjson');
    expect(mime).toBe('application/x-ndjson');
    const parsed = text
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l) as { value: number });
    expect(parsed).toHaveLength(205);
    expect(parsed[0]!.value).toBe(0);
  });
});

describe('NodeActivityPanel — every streamed line is reachable (#1772)', () => {
  const tab = (name: string) => screen.getByRole('tab', { name });
  const visiblePanel = () => screen.getByRole('tabpanel');
  function logRows(): HTMLTableRowElement[] {
    const table = visiblePanel().querySelector('.node-logs table') as HTMLElement;
    return [...table.querySelectorAll<HTMLTableRowElement>('tbody tr')];
  }
  function renderLines(lines: { seq: number; ts: number; name: string; value: unknown }[]) {
    renderWithRouter(
      <NodeActivityPanel
        node={row({ nodeId: 'a', status: 'success', attempts: 1, outputs: lines.length })}
        name={null}
        runStatus="success"
        live={false}
        onClose={vi.fn()}
        run={{ attempt: 1, iteration: '', skipWhy: null, lines }}
      />,
    );
  }
  const button = (name: string) => within(visiblePanel()).getByRole('button', { name });

  it('pages back to the first line and forward to the newest again', async () => {
    const user = userEvent.setup();
    renderLines(Array.from({ length: 450 }, (_, i) => ({ seq: i, ts: i, name: 'rows', value: i })));
    await user.click(tab('Logs'));
    expect(logRows()[0]).toHaveTextContent('rows250');
    expect(button('Later')).toBeDisabled();
    expect(button('Latest')).toBeDisabled();

    await user.click(button('Earlier'));
    expect(visiblePanel()).toHaveTextContent('Lines 51–250 of 450');
    expect(logRows()[0]).toHaveTextContent('rows50');

    await user.click(button('First'));
    expect(visiblePanel()).toHaveTextContent('Lines 1–200 of 450');
    expect(logRows()[0]).toHaveTextContent('rows0');
    expect(button('First')).toBeDisabled();
    expect(button('Earlier')).toBeDisabled();

    await user.click(button('Later'));
    expect(visiblePanel()).toHaveTextContent('Lines 201–400 of 450');
    await user.click(button('Later'));
    expect(visiblePanel()).toHaveTextContent('Lines 251–450 of 450');
    expect(logRows().at(-1)).toHaveTextContent('rows449');
  });

  it('filters to one name, so a session log reads from its first line', async () => {
    const user = userEvent.setup();
    // A progress line between every pair of session-log lines.
    const lines = Array.from({ length: 600 }, (_, i) => ({
      seq: i,
      ts: i,
      name: i % 2 === 0 ? 'sessionLog' : 'progress',
      value: i % 2 === 0 ? `skip ${i / 2}` : i,
    }));
    renderLines(lines);
    await user.click(tab('Logs'));
    const filter = within(visiblePanel()).getByRole('combobox', { name: 'Name' });
    expect([...filter.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'All (600)',
      'sessionLog (300)',
      'progress (300)',
    ]);
    await user.selectOptions(filter, 'sessionLog');
    expect(visiblePanel()).toHaveTextContent('Lines 101–300 of 300');
    await user.click(button('First'));
    const rows = logRows();
    expect(rows).toHaveLength(200);
    expect(rows[0]).toHaveTextContent('sessionLogskip 0');
    expect(rows.every((r) => r.textContent?.includes('sessionLog'))).toBe(true);
    // The download is still every line, whatever the filter.
    expect(button('Download 600 lines')).toBeInTheDocument();
  });

  it('follows new lines on the newest page, and holds still once paged back', async () => {
    const user = userEvent.setup();
    const make = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ seq: i, ts: i, name: 'rows', value: i }));
    const panel = (lines: ReturnType<typeof make>) => (
      <NodeActivityPanel
        node={row({ nodeId: 'a', status: 'dispatched', attempts: 1, outputs: lines.length })}
        name={null}
        runStatus="running"
        live={false}
        onClose={vi.fn()}
        run={{ attempt: 1, iteration: '', skipWhy: null, lines }}
      />
    );
    const { rerender } = renderWithRouter(panel(make(300)));
    await user.click(tab('Logs'));
    expect(visiblePanel()).toHaveTextContent('Lines 101–300 of 300');
    rerender(<MemoryRouter>{panel(make(350))}</MemoryRouter>);
    expect(visiblePanel()).toHaveTextContent('Lines 151–350 of 350');

    await user.click(button('First'));
    rerender(<MemoryRouter>{panel(make(400))}</MemoryRouter>);
    expect(visiblePanel()).toHaveTextContent('Lines 1–200 of 400');

    await user.click(button('Latest'));
    expect(visiblePanel()).toHaveTextContent('Lines 201–400 of 400');
    rerender(<MemoryRouter>{panel(make(420))}</MemoryRouter>);
    expect(visiblePanel()).toHaveTextContent('Lines 221–420 of 420');
  });

  it('keeps keyboard focus in the pager when a button disables at the end', async () => {
    const user = userEvent.setup();
    renderLines(Array.from({ length: 450 }, (_, i) => ({ seq: i, ts: i, name: 'rows', value: i })));
    await user.click(tab('Logs'));
    await user.click(button('First'));
    expect(button('Later')).toHaveFocus();
    await user.click(button('Latest'));
    expect(button('Earlier')).toHaveFocus();
    await user.click(button('Earlier'));
    await user.click(button('Earlier'));
    expect(button('Later')).toHaveFocus();
  });

  it('draws no pager or filter for a short log of one name', async () => {
    const user = userEvent.setup();
    renderLines([{ seq: 0, ts: 0, name: 'rows', value: 1 }]);
    await user.click(tab('Logs'));
    expect(within(visiblePanel()).queryByRole('combobox', { name: 'Name' })).toBeNull();
    expect(within(visiblePanel()).queryByRole('button', { name: 'First' })).toBeNull();
  });
});

describe("NodeActivityPanel — a running agent's streamed output, searchable (OR9)", () => {
  const tab = (name: string) => screen.getByRole('tab', { name });
  const visiblePanel = () => screen.getByRole('tabpanel');
  function logRows(): HTMLTableRowElement[] {
    const table = visiblePanel().querySelector('.node-logs table') as HTMLElement;
    return [...table.querySelectorAll<HTMLTableRowElement>('tbody tr')];
  }
  const lines = [
    { seq: 0, ts: 0, name: 'stdout', value: 'cloning repo\nreading files' },
    { seq: 1, ts: 1, name: 'stderr', value: 'warning: Slow disk' },
    { seq: 2, ts: 2, name: 'stdout', value: 'running tests' },
  ];

  it('shows the chunks of a node still running, and Search narrows them', async () => {
    const user = userEvent.setup();
    renderWithRouter(
      <NodeActivityPanel
        node={row({ nodeId: 'a', status: 'dispatched', attempts: 1, outputs: lines.length })}
        name={null}
        runStatus="running"
        live={false}
        onClose={vi.fn()}
        run={{ attempt: 1, iteration: '', skipWhy: null, lines }}
      />,
    );
    await user.click(tab('Logs'));
    expect(logRows()).toHaveLength(3);
    // A chunk keeps its line breaks.
    expect(logRows()[0]!.cells[2]!.textContent).toBe('cloning repo\nreading files');

    const search = within(visiblePanel()).getByRole('searchbox', { name: 'Search lines' });
    await user.type(search, 'slow');
    expect(logRows()).toHaveLength(1);
    expect(logRows()[0]).toHaveTextContent('stderrwarning: Slow disk');

    // The stream name matches too.
    await user.clear(search);
    await user.type(search, 'stdout');
    expect(logRows()).toHaveLength(2);

    await user.clear(search);
    await user.type(search, 'nothing like this');
    expect(visiblePanel().querySelector('.node-logs table')).toBeNull();
    expect(visiblePanel()).toHaveTextContent('No line matches “nothing like this”.');
    // The download is still every line.
    expect(
      within(visiblePanel()).getByRole('button', { name: 'Download 3 lines' }),
    ).toBeInTheDocument();
  });
});

describe('NodeActivityPanel — a log line is shown whole (#1600 OR41 C6a)', () => {
  it('does not cut a session log line at the inline cap', async () => {
    const user = userEvent.setup();
    const tab = (name: string) => screen.getByRole('tab', { name });
    const visiblePanel = () => screen.getByRole('tabpanel');
    const long =
      "2026-10-20T09:00:00.000Z Warning TabularRowSkip row 3 not_a_number: into 'flag': " +
      "'bad' is not a number, so it cannot be an integer";
    renderWithRouter(
      <NodeActivityPanel
        node={row({ nodeId: 'a', status: 'success', attempts: 1, outputs: 1 })}
        name={null}
        runStatus="success"
        live={false}
        onClose={vi.fn()}
        run={{
          attempt: 1,
          iteration: '',
          skipWhy: null,
          lines: [{ seq: 0, ts: Date.UTC(2026, 9, 20, 9), name: 'sessionLog', value: long }],
        }}
      />,
    );
    await user.click(tab('Logs'));
    const cell = visiblePanel().querySelector('.node-logs tbody tr td:last-child') as HTMLElement;
    expect(cell.textContent).toBe(long);
  });
});

describe('NodeActivityPanel — the activity type (#1449)', () => {
  const typeLine = (panel: HTMLElement) => panel.querySelector('.node-type');

  it('names the kind of activity, and the type id the docs and errors use', () => {
    const panel = renderPanel(row({ nodeId: 'n_1', status: 'success' }), 'success', 'http_request');
    expect(typeLine(panel)?.textContent).toBe('Type HTTP request http_request');
    expect(typeLine(panel)?.querySelector('code')?.textContent).toBe('http_request');
  });

  it('#1600 C7b — names the mode of a palette item with two types', () => {
    const panel = renderPanel(row({ nodeId: 'n_1', status: 'success' }), 'success', 'file_read');
    expect(typeLine(panel)?.textContent).toBe('Type Lookup (whole file as text) file_read');
    cleanup();
    const rows = renderPanel(row({ nodeId: 'n_2', status: 'success' }), 'success', 'lookup');
    expect(typeLine(rows)?.textContent).toBe('Type Lookup lookup');
  });

  it('shows a type the catalog does not know as the raw id alone, not invented', () => {
    const panel = renderPanel(row({ nodeId: 'n_1', status: 'success' }), 'success', 'mystery');
    expect(typeLine(panel)?.textContent).toBe('Type mystery');
  });

  it('draws nothing when the bound version does not resolve the node', () => {
    const panel = renderPanel(row({ nodeId: 'n_1', status: 'success' }), 'success', null);
    expect(typeLine(panel)).toBeNull();
  });
});
