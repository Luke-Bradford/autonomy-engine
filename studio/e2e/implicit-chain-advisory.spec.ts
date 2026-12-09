import { expect, test } from '@playwright/test';
import { edgeGroup, selectEdge } from './support/canvasGraph';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { openSeededCanvas, type SeedDoc } from './support/seedDoc';

/**
 * #788 — an edge-less doc runs as a SEQUENCE, and the canvas says so.
 *
 * `effectiveEdges` synthesizes a success chain over node array order whenever a
 * doc authors no edges. So an edge list going from non-empty to empty does not
 * merely remove routing, it REPLACES it: the graph that said "three independent
 * roots" now means "run them in a line", and the only thing that ever announced
 * the convention was the absence of edges. The engine semantics are unchanged
 * (the operator's call on #788 — the inference is in the shipped MVP and docs
 * authored without edges depend on it); what this covers is that the topology is
 * now legible before it gets minted into an immutable version.
 *
 * Why an e2e and not just the unit specs: the load-bearing case is a GESTURE.
 * `FlowCanvas.test.tsx` can mount a store that already holds an edge-less graph,
 * but it cannot delete the last edge through React Flow's own selection and key
 * handling and watch the advisory arrive — and "delete every edge and save" is
 * exactly the path the ticket was filed about.
 */

const ADVISORY = '.canvas-advisory';

/* 320 apart, for a 220px card: an edge needs open canvas between two boxes to be
   clicked, and at a pitch equal to the card's width the boxes touch (#1394). */
function chainDoc(ids: string[]): SeedDoc {
  return { nodes: ids.map((id, i) => ({ id, position: { x: i * 320, y: 0 } })) };
}

test.describe('implicit-chain advisory (#788)', () => {
  test('deleting the LAST edge announces the sequence the graph has become', async ({ page }) => {
    const problems = collectPageProblems(page);
    await openSeededCanvas(page, 'implicit chain — last edge', {
      ...chainDoc(['a', 'b', 'c']),
      edges: [
        { from: 'a', to: 'b', on: 'success' },
        { from: 'a', to: 'c', on: 'success' },
      ],
    });

    // Routed: a fans out to b and c. Nothing is inferred, so nothing is said.
    await expect(edgeGroup(page)).toHaveCount(2);
    await expect(page.locator(ADVISORY)).toHaveCount(0);

    await selectEdge(page);
    await page.keyboard.press('Backspace');
    await expect(edgeGroup(page)).toHaveCount(1);
    // Still routed — one edge is enough to switch the inference off entirely.
    await expect(page.locator(ADVISORY)).toHaveCount(0);

    await selectEdge(page);
    await page.keyboard.press('Backspace');
    await expect(edgeGroup(page)).toHaveCount(0);

    /* The fan-out is gone and the graph is now a LINE — which is the surprising
       part, and the whole reason the panel exists. It names the order, so the
       operator can see that it is array order and not anything they drew. */
    const advisory = page.locator(ADVISORY);
    await expect(advisory).toContainText('run in one sequence');
    /* #878 — the activities are named the way their BOXES are. The doc ids
       (`a`, `b`, `c`) appear nowhere on the canvas, so naming them here pointed
       at nothing the operator could see; for a canvas-authored doc they are
       `n_7c44a16f-…` uuids. */
    await expect(advisory).toContainText('Web 1 → Web 2 → Web 3');
    await expect(advisory).not.toContainText('a → b → c');
    // And what it COSTS: the inferred routing is what the next Save mints into a
    // version that cannot be edited afterwards.
    await expect(advisory).toContainText('Saving mints');

    await expectQuiet(page, problems);
  });

  test('a seeded edge-less doc is announced on arrival, before anything is touched', async ({
    page,
  }) => {
    const problems = collectPageProblems(page);
    // The import / git-checkout path — the operator did not author this state,
    // so it is the one they are least likely to have reasoned about.
    /* The MIDDLE activity is a different type on purpose. `activityLabels`
       numbers within a kind and in document order, so three same-type activities
       read "Web 1 → 2 → 3" for EVERY possible array order — an
       assertion that cannot fail. A distinct kind in the middle puts the
       identity of each position back into the sentence. */
    await openSeededCanvas(page, 'implicit chain — seeded', {
      nodes: [
        { id: 'first', position: { x: 0, y: 0 } },
        // A palette type: a retired one opens as its replacement (#1600 C2a), so
        // its seeded kind is not the one the sentence names.
        { id: 'second', type: 'wait', config: { seconds: '${5}' }, position: { x: 220, y: 0 } },
        { id: 'third', position: { x: 440, y: 0 } },
      ],
    });

    await expect(page.locator(ADVISORY)).toContainText('Web 1 → Wait 1 → Web 2');
    await expect(page.locator(ADVISORY)).not.toContainText('first → second → third');
    await expectQuiet(page, problems);
  });

  /**
   * #840 — for a containered doc the panel names the PARALLEL ROOTS.
   *
   * It used to say only that "containers split that chain", which is true and
   * unactionable: the operator is looking at a flat list of activities and cannot
   * tell which of them start together. `b` sits inside the stage, so it must NOT
   * be named beside `a` — that is the "these all run together" reading the
   * partition exists to correct, and the assertion that makes this spec fail if
   * the panel ever enumerates entities rather than roots.
   */
  test('names the parallel roots when containers split the chain', async ({ page }) => {
    const problems = collectPageProblems(page);
    await openSeededCanvas(page, 'implicit chain — partitioned', {
      ...chainDoc(['a', 'b']),
      containers: [{ id: 'stage_1', kind: 'stage', children: ['b'] }],
    });

    const advisory = page.locator(ADVISORY);
    await expect(advisory).toContainText('2 things start in parallel');
    // Both by their within-kind ordinal — `activityLabels` for the activity
    // (#878), `containerLabels` for the container. The arm used to mix a name
    // with a raw doc id. #943 — and each is quoted (`namedList`), so the `, `
    // between them is unambiguously the join and not part of a name; the
    // sentence states a COUNT, so an ambiguous join makes the count and the
    // list disagree.
    await expect(advisory).toContainText('“Web 1”, “Stage 1”');
    await expect(advisory).not.toContainText('run in one sequence');
    await expect(advisory).toContainText('Saving mints');

    await expectQuiet(page, problems);
  });

  test('says nothing about a single activity — there is no sequence to warn about', async ({
    page,
  }) => {
    const problems = collectPageProblems(page);
    await openSeededCanvas(page, 'implicit chain — lone node', chainDoc(['only']));

    await expect(page.locator(ADVISORY)).toHaveCount(0);
    await expectQuiet(page, problems);
  });

  /**
   * `pointer-events: none` is not cosmetic here. The panel sits at top-center
   * over live canvas, and it appears exactly when the operator is mid-edit
   * (they just deleted an edge) — so if it swallowed clicks it would block the
   * re-authoring it exists to prompt.
   */
  test('does not eat clicks aimed at the canvas underneath it', async ({ page }) => {
    const problems = collectPageProblems(page);
    await openSeededCanvas(page, 'implicit chain — hit testing', chainDoc(['a', 'b']));

    const box = await page.locator(ADVISORY).boundingBox();
    expect(box, 'the advisory must be on screen for this to mean anything').not.toBeNull();
    const hit = await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return { advisory: el?.closest('.canvas-advisory') != null };
      },
      { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 },
    );
    expect(hit.advisory).toBe(false);

    await expectQuiet(page, problems);
  });
});
