import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import userEvent from '@testing-library/user-event';
import { HTTP_REQUEST_ACTIVITY_TYPE, PipelineVersionSchema } from '@autonomy-studio/shared';
import { answerConfirm } from '../../testing/confirmDialog';
import { fakeDataTransfer } from '../../testing/fakeDataTransfer';
import { FlowCanvas } from './FlowCanvas';
import { ACTIVITY_DND_MIME } from './activityDnd';
import { NO_CONTAINER_TO_MOVE_INTO } from './CanvasContextMenu';
import { createCanvasStore } from './canvasStore';
import { subjectKey, type SubjectIssue } from './containerRules';
import { SubjectIssuesContext } from './issueContext';

/**
 * The DROP half of U5's drag-and-drop, unit-tested.
 *
 * jsdom paints nothing and measures everything as zero, so what these specs
 * CANNOT check is where the node lands under a real zoom/pan — that is the e2e's
 * job. What they CAN check, and what an e2e would cover only awkwardly, is the
 * routing: which drags the canvas accepts, which it refuses, and that a refusal
 * is a genuine no-op rather than a node authored somewhere unhelpful.
 */

/** A `DataTransfer` stand-in — see `testing/fakeDataTransfer.ts` for why the
 * protected-mode distinction matters and why it is defined once. */
function dataTransfer(entries: Record<string, string>, protectedMode = false): DataTransfer {
  return fakeDataTransfer({ data: entries, protectedMode });
}

/** An activity drag, as the toolbox arms it. */
function activityDrag(type: string, protectedMode = false): DataTransfer {
  return dataTransfer({ [ACTIVITY_DND_MIME]: type }, protectedMode);
}

function mountCanvas(onNotice?: (message: string) => void) {
  const store = createCanvasStore();
  store.getState().loadVersion(null);
  const { container } = render(
    <ReactFlowProvider>
      <FlowCanvas store={store} {...(onNotice === undefined ? {} : { onNotice })} />
    </ReactFlowProvider>,
  );
  const surface = container.querySelector('.react-flow__pane');
  const chrome = container.querySelector('.react-flow__minimap');
  // Both must exist, or a spec below would pass by dispatching into nothing.
  expect(surface).not.toBeNull();
  expect(chrome).not.toBeNull();
  return { store, container, surface: surface!, chrome: chrome! };
}

describe('FlowCanvas drop target (U5)', () => {
  it('authors a node when an activity drag is dropped on the canvas surface', () => {
    const { store, surface } = mountCanvas();
    fireEvent.drop(surface, { dataTransfer: activityDrag('http_request'), clientX: 0, clientY: 0 });
    expect(store.getState().nodes).toHaveLength(1);
    expect(store.getState().nodes[0]!.type).toBe('http_request');
  });

  it('IGNORES a drop on the canvas chrome (minimap/controls), which is not a placement', () => {
    // React Flow spreads `onDrop` onto its OUTER wrapper, and the MiniMap,
    // Controls and attribution all render inside it via its `Panel` primitive.
    // Without the guard, releasing over the minimap authors a node at whatever
    // flow position sits under that screen corner — somewhere the operator never
    // pointed at.
    const { store, chrome } = mountCanvas();
    fireEvent.drop(chrome, { dataTransfer: activityDrag('http_request'), clientX: 0, clientY: 0 });
    expect(store.getState().nodes).toHaveLength(0);
    expect(store.getState().dirty).toBe(false);
  });

  /**
   * What THIS layer uniquely decides is whether the event is default-prevented,
   * so that is what these specs assert alongside "no node".
   *
   * They deliberately do NOT try to pin the payload RULES (which types are
   * authorable). Asserting only "no node was added" would test nothing here:
   * `canvasStore.addNode` refuses an unknown and a structural-call type on its
   * own, so replacing the whole payload check with a raw `getData()` leaves
   * every node count identical (verified by mutation — it survived). Those rules
   * are pinned where they are observable, in `activityDnd.test.ts`.
   *
   * The line these specs DO draw is between two different kinds of refusal:
   *  - a drag that is NOT OURS is left alone — un-cancelled, so the browser
   *    still does whatever it would have done with a dropped file or link;
   *  - a drag that IS ours but is unauthorable is CLAIMED and then ignored,
   *    because `dragover` already promised to accept it. Bailing without
   *    cancelling would hand a drop we invited back to the browser's default
   *    action — and `types` being a list, a drag carrying our MIME alongside
   *    `text/uri-list` would navigate the page away from an unsaved graph.
   */
  it('leaves a foreign drag alone — a dropped file or text selection is not ours', () => {
    const { store, surface } = mountCanvas();
    const prevented = !fireEvent.drop(surface, {
      dataTransfer: dataTransfer({ 'text/plain': 'http_request' }),
      clientX: 0,
      clientY: 0,
    });
    expect(store.getState().nodes).toHaveLength(0);
    expect(prevented).toBe(false);
  });

  it('CLAIMS a drop it invited but cannot author — an uncatalogued type', () => {
    const { store, surface } = mountCanvas();
    const prevented = !fireEvent.drop(surface, {
      dataTransfer: activityDrag('not_an_activity'),
      clientX: 0,
    });
    expect(store.getState().nodes).toHaveLength(0);
    // Claimed, NOT handed back to the browser — see the block comment above.
    expect(prevented).toBe(true);
  });

  it('AUTHORS a dropped structural-call activity — #425 made it authorable', () => {
    const { store, surface } = mountCanvas();
    const prevented = !fireEvent.drop(surface, {
      dataTransfer: activityDrag('execute_pipeline'),
      clientX: 0,
      clientY: 0,
    });
    expect(store.getState().nodes.map((n) => n.type)).toEqual(['execute_pipeline']);
    expect(prevented).toBe(true);
  });

  it('CLAIMS a drop it does own, so the browser does not also act on it', () => {
    const { surface } = mountCanvas();
    const prevented = !fireEvent.drop(surface, {
      dataTransfer: activityDrag('http_request'),
      clientX: 0,
      clientY: 0,
    });
    expect(prevented).toBe(true);
  });

  it('does NOT claim a drop on the chrome, even carrying our own payload', () => {
    // The chrome guard runs BEFORE the claim, so a drop over the minimap is
    // never invited in the first place — `dragover` refused it too.
    const { store, chrome } = mountCanvas();
    const prevented = !fireEvent.drop(chrome, {
      dataTransfer: activityDrag('http_request'),
      clientX: 0,
      clientY: 0,
    });
    expect(store.getState().nodes).toHaveLength(0);
    expect(prevented).toBe(false);
  });

  it('accepts the drag on dragover — preventDefault is what makes it a drop target', () => {
    const { surface } = mountCanvas();
    const dt = activityDrag('http_request', /* protectedMode */ true);
    const accepted = !fireEvent.dragOver(surface, { dataTransfer: dt });
    // `fireEvent` returns false when the event was default-prevented.
    expect(accepted).toBe(true);
    expect(dt.dropEffect).toBe('copy');
  });

  it('does NOT accept a foreign drag on dragover, so the browser keeps its own behaviour', () => {
    // Calling preventDefault unconditionally would make the canvas swallow every
    // file/link/text drag released over it — silently doing nothing instead of
    // letting the browser do its default thing.
    const { surface } = mountCanvas();
    const dt = dataTransfer({ Files: '' }, true);
    const accepted = !fireEvent.dragOver(surface, { dataTransfer: dt });
    expect(accepted).toBe(false);
    expect(dt.dropEffect).toBe('none');
  });

  it('does NOT accept a drag held over the canvas chrome', () => {
    const { chrome } = mountCanvas();
    const dt = activityDrag('http_request', true);
    const accepted = !fireEvent.dragOver(chrome, { dataTransfer: dt });
    // The same predicate gates both, so the operator gets the browser's "no drop"
    // cursor over the minimap rather than an invitation to drop there.
    expect(accepted).toBe(false);
  });
});

describe('FlowCanvas empty-canvas guide (#1413 OR22)', () => {
  const guide = (root: Element) =>
    root.querySelector('[role="region"][aria-label="Start this pipeline"]');

  it('an empty canvas says where to start and offers the starter templates', () => {
    const { container } = mountCanvas();
    const region = guide(container);
    expect(region).not.toBeNull();
    expect(region!.textContent).toContain('Drag one here from the Activities palette');
    const buttons = within(region as HTMLElement).getAllByRole('button');
    expect(buttons.map((b) => b.querySelector('.canvas-empty__title')?.textContent)).toEqual([
      'Load every CSV in a folder into a table',
      'Summarise every document in a folder',
      'Call an API and stop on an error response',
      'Fetch JSON from an API into a table',
    ]);
    // The description is the button's accessible description, not just text.
    const describedBy = buttons[0]!.getAttribute('aria-describedby');
    expect(document.getElementById(describedBy!)?.textContent).toMatch(/^List a folder/);
    // Space on a focused button is a press, not React Flow's pan key.
    for (const b of buttons) expect(b.className).toMatch(/\bnokey\b.*\bnopan\b/);
  });

  it('a template click fills the canvas, and the guide goes', () => {
    const { store, container } = mountCanvas();
    const region = guide(container) as HTMLElement;
    fireEvent.click(within(region).getAllByRole('button')[0]!);
    expect(store.getState().nodes.map((n) => n.type)).toEqual(['get_metadata', 'filter', 'copy']);
    expect(store.getState().containers).toHaveLength(1);
    expect(guide(container)).toBeNull();
  });

  /**
   * #1452 — the button that held focus unmounts with the guide. Focus lands on
   * the first inserted activity, not `<body>`, and the insert is said aloud.
   */
  it('a template click moves focus to the first activity, and says what it added', async () => {
    const said: string[] = [];
    const { store, container } = mountCanvas((m) => said.push(m));
    fireEvent.click(within(guide(container) as HTMLElement).getAllByRole('button')[0]!);
    const first = store.getState().nodes[0]!.id;
    await waitFor(() =>
      expect((document.activeElement as HTMLElement | null)?.dataset.id).toBe(first),
    );
    expect(document.activeElement).toHaveClass('react-flow__node');
    expect(said).toEqual([
      'Added Load every CSV in a folder into a table: 3 activities and 1 container.',
    ]);
    // Focus is not selection: the template still arrives with nothing selected.
    expect(store.getState().selected).toEqual([]);
  });

  it('does not take focus back once the operator has moved it', async () => {
    const said: string[] = [];
    const { container } = mountCanvas((m) => said.push(m));
    const elsewhere = document.createElement('button');
    document.body.append(elsewhere);
    try {
      fireEvent.click(within(guide(container) as HTMLElement).getAllByRole('button')[0]!);
      // Before the insert's fit has settled, the operator tabs away.
      elsewhere.focus();
      await waitFor(() => expect(said).toHaveLength(1));
      // Past the fit wait (jsdom never measures, so the fallback is what fires)
      // and well into the retry budget.
      await new Promise((r) => setTimeout(r, 800));
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });

  it('a drop on the guide still authors a node — it is not canvas chrome', () => {
    const { store, container } = mountCanvas();
    const button = within(guide(container) as HTMLElement).getAllByRole('button')[1]!;
    fireEvent.drop(button, {
      dataTransfer: activityDrag(HTTP_REQUEST_ACTIVITY_TYPE),
      clientX: 0,
      clientY: 0,
    });
    expect(store.getState().nodes.map((n) => n.type)).toEqual([HTTP_REQUEST_ACTIVITY_TYPE]);
    expect(guide(container)).toBeNull();
  });

  it('an empty box alone is content: the guide does not sit over it', () => {
    const { store, container } = mountCanvas();
    act(() => {
      store.getState().addContainer('foreach', { x: 0, y: 0 });
    });
    expect(guide(container)).toBeNull();
  });
});

/**
 * U6c — the DERIVED container node, at the wiring level.
 *
 * What jsdom can see is which nodes the canvas hands React Flow and what they
 * carry; what it cannot see is any of the geometry, because it measures every
 * element as 0×0 and resolves no cascade. So the box's size, its enclosure of its
 * children and — the defect that shipped once — whether an edge with a container
 * endpoint actually renders are all `e2e/container-rendering.spec.ts`'s to prove.
 * These specs cover the half that is cheap here and awkward there: that a loaded
 * container reaches the canvas at all, and that it is NOT in the domain graph.
 */
describe('FlowCanvas container rendering (U6c)', () => {
  function withContainer(
    containers: Array<{ id: string; kind: 'stage' | 'loop' | 'foreach'; children: string[] }> = [
      { id: 'c_1', kind: 'stage', children: ['n_a', 'n_b'] },
    ],
    /** #949 needed an edge in this fixture to reach the `onEdgesChange` seam.
     *  Added as an optional second parameter rather than as a near-duplicate
     *  mount helper — every existing caller passes one argument and is
     *  unaffected. */
    edges: Array<{ id: string; from: string; to: string; on: string }> = [],
  ) {
    const store = createCanvasStore();
    store.getState().loadVersion(
      PipelineVersionSchema.parse({
        id: 'plv_1',
        resourceId: 'res_plv1',
        pipelineId: 'pl_1',
        version: 1,
        params: [],
        outputs: [],
        nodes: [
          { id: 'n_a', type: 'http_request', config: {}, position: { x: 0, y: 0 } },
          { id: 'n_b', type: 'http_request', config: {}, position: { x: 0, y: 160 } },
        ],
        edges,
        containers,
        catalogVersion: 1,
        createdAt: 1,
      }),
    );
    const { container } = render(
      <ReactFlowProvider>
        <FlowCanvas store={store} />
      </ReactFlowProvider>,
    );
    return { store, container };
  }

  /** The element React Flow owns for a node — where a node's aria props land. */
  function nodeWrapper(container: HTMLElement, id: string): HTMLElement {
    const el = container.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
    expect(el, `no rendered node ${id}`).not.toBeNull();
    return el!;
  }

  it('renders a loaded container as its own node type, labelled by its NAME', () => {
    const { container } = withContainer();
    const box = container.querySelector('.flow-container');
    expect(box).not.toBeNull();
    // Words, not a colour or a shape — and since #883 the WITHIN-KIND ORDINAL,
    // the same text `connectRules` refuses a boundary crossing by and the same
    // text the membership picker offers, so all three name one rectangle.
    expect(box!.querySelector('.flow-container-label')?.textContent).toBe('Stage 1');
  });

  /**
   * The accessible name goes on the element React Flow owns, via the node's
   * `ariaRole`/`ariaLabel`, not on this component's inner `<div>`.
   *
   * On the inner div the name sat on a `pointer-events: none` child of a wrapper
   * that — a container being non-focusable — carried no role at all, while RF
   * still wrote its unconditional `aria-roledescription="node"` there. So the box
   * announced itself on one element and was described on another.
   */
  it('puts the accessible name and role on the node element React Flow renders', () => {
    const { container } = withContainer();
    const wrapper = nodeWrapper(container, 'c_1');
    expect(wrapper.getAttribute('role')).toBe('group');
    expect(wrapper.getAttribute('aria-label')).toBe('Stage 1 container, 2 activities');
    // And NOT on the inner div, which cannot be reached or focused.
    expect(container.querySelector('.flow-container')!.hasAttribute('aria-label')).toBe(false);
  });

  /**
   * What is announced is what is DRAWN — the count comes from the box, not from
   * `container.children.length`.
   *
   * The two disagree whenever a listed child is not in the box: a phantom (an id
   * listed as a child that is not a node in the doc) or a child a FIRST-wins
   * earlier container already claimed. Counting the raw array captions the box
   * with children it does not contain.
   *
   * `deleteNode` prunes membership as of #746, so a phantom is no longer
   * something the CANVAS can create — but it is still reachable, which is why
   * this test stands: a version minted before the write gate, an import, or a
   * git checkout can all arrive with one, and the prune is deliberately confined
   * to the id the operator just deleted rather than normalising the whole doc
   * (which would silently repair — and hide — exactly those).
   */
  it('announces the children it DRAWS, not the ids it lists', () => {
    const { container } = withContainer([{ id: 'c_1', kind: 'stage', children: ['n_a', 'ghost'] }]);
    expect(nodeWrapper(container, 'c_1').getAttribute('aria-label')).toBe(
      'Stage 1 container, 1 activity',
    );
  });

  /**
   * Containers are handed to React Flow FIRST, which is what puts the box behind
   * the activities it encloses.
   *
   * Order is the whole mechanism: with React Flow's basic z-index mode an
   * unselected activity resolves to the same z as the container's explicit
   * `zIndex: 0`, so the tie is broken by the order of the `nodes` prop, which RF
   * emits verbatim. Cheap to state here and red the moment the spread flips.
   *
   * (The change-seam filter that keeps container changes out of the domain store
   * is deliberately NOT tested — `moveNode`/`deleteNode` both early-return on an
   * unknown id, so removing the filter changes nothing observable today. It is
   * documented at the seam as a guard for U6d, when it starts to matter, rather
   * than pinned by a test that cannot fail.)
   */
  it('hands the container to React Flow before its children, so it paints behind', () => {
    const { container } = withContainer();
    const ids = [...container.querySelectorAll('.react-flow__node')].map((n) =>
      n.getAttribute('data-id'),
    );
    expect(ids).toEqual(['c_1', 'n_a', 'n_b']);
  });

  /**
   * A container whose id COLLIDES with a node's must not make that node inert.
   *
   * Nodes and containers share one id namespace. `validateDoc` refuses a
   * collision, but that gate is advisory and write-path only, so a version
   * written before it still loads. When it does, RF's Map-keyed `nodeLookup`
   * keeps the LAST entry for the id — the activity — so every change RF reports
   * for that id belongs to a node that IS in the store. Filtering it by id alone
   * dropped all of them: the node could not be selected, moved or deleted, which
   * is to say the operator could not edit the doc back out of the collision.
   */
  it('does not swallow changes for an ACTIVITY that shares a container id', () => {
    const { store, container } = withContainer([{ id: 'n_a', kind: 'stage', children: ['n_b'] }]);
    fireEvent.click(nodeWrapper(container, 'n_a'));
    expect(store.getState().selected).toEqual([{ kind: 'node', id: 'n_a' }]);
  });

  /**
   * U21 — the store's selection SET reaches React Flow whole.
   *
   * The half a store-only test would miss: the set is mirrored back out onto
   * every member's rendered node, which is what a marquee's ring and RF's own
   * group drag (`getDragItems` collects every node carrying `selected`) both
   * depend on.
   */
  it('paints EVERY member of the selection set, not just one', () => {
    const { store, container } = withContainer();
    act(() =>
      store.getState().setSelection([
        { kind: 'node', id: 'n_a' },
        { kind: 'node', id: 'n_b' },
      ]),
    );
    expect(nodeWrapper(container, 'n_a').className).toContain('selected');
    expect(nodeWrapper(container, 'n_b').className).toContain('selected');
  });

  /**
   * #947 — a modifier held while clicking ADDS to the selection.
   *
   * These live here, not only in `e2e/multi-select.spec.ts`, because jsdom is
   * the ONLY place both modifiers can be exercised. React Flow decides which
   * one to watch from `isMacOs()` — a user-agent substring test — and the
   * browser harness cannot cover the pair: Playwright's
   * `devices['Desktop Chrome']` reports a Windows UA, and on a macOS host
   * Control-click is the secondary-button gesture, so Chromium sends
   * `contextmenu` and never a `click`. The Windows/Linux operator's actual
   * gesture is therefore undrivable in a browser spec on a Mac, and only
   * reachable here.
   *
   * jsdom's own UA (`Mozilla/5.0 (darwin) … jsdom/…`) contains no "Mac", so
   * React Flow's DEFAULT here is Control. That asymmetry is what makes the two
   * cases guard different things, and it is worth stating plainly:
   *
   *  - the Meta case fails without the explicit `multiSelectionKeyCode` prop —
   *    it is the guard on the prop itself;
   *  - the Control case passes either way — it is the guard on the seam, that a
   *    modifier-click reaches `nextSelection` and folds into the SET at all.
   *
   * `keyDown` on `window` rather than on the node, because that is where React
   * Flow's `useKeyPress` binds for this key. A bare `{ key }` with no `code` is
   * enough: `useKeyOrCode` falls back to `event.key` when the code is not one
   * of the keys being watched.
   */
  describe.each(['Meta', 'Control'] as const)('%s-click multi-select (#947)', (modifier) => {
    it('adds a second node to the selection instead of replacing it', () => {
      const { store, container } = withContainer([]);
      fireEvent.click(nodeWrapper(container, 'n_a'));
      expect(store.getState().selected).toEqual([{ kind: 'node', id: 'n_a' }]);

      fireEvent.keyDown(window, { key: modifier });
      fireEvent.click(nodeWrapper(container, 'n_b'));

      expect(store.getState().selected).toEqual([
        { kind: 'node', id: 'n_a' },
        { kind: 'node', id: 'n_b' },
      ]);
      fireEvent.keyUp(window, { key: modifier });
    });

    it('takes a node back OUT when it is already a member', () => {
      const { store, container } = withContainer([]);
      fireEvent.click(nodeWrapper(container, 'n_a'));
      fireEvent.keyDown(window, { key: modifier });
      fireEvent.click(nodeWrapper(container, 'n_b'));
      expect(store.getState().selected).toHaveLength(2);

      /* A different React Flow branch, not the inverse of the one above:
         `handleNodeClick` routes an already-selected node to
         `unselectNodesAndEdges`, which emits a `select:false` change the canvas
         has to fold. Unmodified, this same click would COLLAPSE the selection
         onto that one node instead. */
      fireEvent.click(nodeWrapper(container, 'n_b'));
      expect(store.getState().selected).toEqual([{ kind: 'node', id: 'n_a' }]);
      fireEvent.keyUp(window, { key: modifier });
    });

    it('does NOT keep toggling once the modifier is released', () => {
      const { store, container } = withContainer([]);
      fireEvent.click(nodeWrapper(container, 'n_a'));
      fireEvent.keyDown(window, { key: modifier });
      fireEvent.click(nodeWrapper(container, 'n_b'));
      expect(store.getState().selected).toHaveLength(2);

      /* The half that makes the feature safe rather than merely present: a
         modifier stuck latched would make every later click additive, and the
         previous test's toggle-out would fire on a plain click — grabbing one
         member of a group would silently drop it from the selection.

         Two selected nodes and an unmodified click on one of them is exactly
         the discriminator. Latched, React Flow takes `n_b` back out and this
         lands on one; released, `handleNodeClick` matches neither branch (the
         node is already selected and nothing asked to unselect it) and the pair
         survives — which is also what lets a group be dragged by one member. */
      fireEvent.keyUp(window, { key: modifier });
      fireEvent.click(nodeWrapper(container, 'n_b'));
      expect(store.getState().selected).toEqual([
        { kind: 'node', id: 'n_a' },
        { kind: 'node', id: 'n_b' },
      ]);
    });

    /**
     * The two ways the modifier can be released WITHOUT a `keyup`, which is the
     * safety argument for admitting both keys on every platform. Prevention-log
     * #25: the guard a comment argues for is the one nothing tests — so these
     * exist to make that argument falsifiable rather than merely stated.
     *
     *  - `contextmenu` is what a Mac Control-click produces INSTEAD of a click,
     *    so without this reset admitting Control on a Mac would latch the
     *    modifier on with no keyup ever coming;
     *  - `blur` is the Windows/Linux Super key, which moves focus to the Start
     *    menu or the activities overview and swallows the keyup with it.
     *
     * Same discriminator as the test above, and it is the reason this asserts a
     * NON-event: two nodes selected plus an unmodified click on one of them
     * goes to ONE if the modifier is still latched (React Flow toggles it out)
     * and stays at TWO if it was released. Asserting the pair survives is
     * therefore a real claim about the reset, not an absence of one.
     */
    it.each([
      ['contextmenu', () => fireEvent.contextMenu(window)],
      ['blur', () => fireEvent.blur(window)],
    ] as const)('releases the modifier on a window %s, with no keyup', (_name, reset) => {
      const { store, container } = withContainer([]);
      fireEvent.click(nodeWrapper(container, 'n_a'));
      fireEvent.keyDown(window, { key: modifier });
      fireEvent.click(nodeWrapper(container, 'n_b'));
      expect(store.getState().selected).toHaveLength(2);

      reset();
      fireEvent.click(nodeWrapper(container, 'n_b'));
      expect(store.getState().selected).toEqual([
        { kind: 'node', id: 'n_a' },
        { kind: 'node', id: 'n_b' },
      ]);
    });
  });

  /**
   * #949 — a pane click carrying a multi-select modifier changes NOTHING.
   *
   * Every one of these lives in jsdom rather than the e2e for the same reason
   * the #947 block above does: Control-click is macOS's secondary-button
   * gesture, so the Windows/Linux operator's actual modifier is undrivable in a
   * browser spec on a Mac. The browser half — genuine hit testing, so that the
   * click provably lands on the PANE and not on something over it — is
   * `e2e/multi-select.spec.ts`.
   *
   * The gesture these reproduce is the one #949 calls most reachable: a click
   * that misses a node while a selection is being assembled, including in the
   * empty space INSIDE a container, whose body is `pointer-events: none` and so
   * hit-tests to the pane (mutation-proved in `e2e/container-rendering.spec.ts`,
   * 'the box does not swallow gestures aimed through it'). jsdom does no hit
   * testing, so at this layer that case IS this case — the same event on the
   * same element.
   */
  describe('modified pane click (#949)', () => {
    /** The one edge these cases need, so the pane click has to spare the
     *  `onEdgesChange` seam as well as the node one. */
    const ONE_EDGE = [{ id: 'e_1', from: 'n_a', to: 'n_b', on: 'success' }];

    /** The pane, with the same non-null guard `mountCanvas` uses — without it a
     *  selector drift would dispatch into nothing and every case below would
     *  pass by doing nothing at all. */
    function paneOf(container: HTMLElement): HTMLElement {
      const el = container.querySelector<HTMLElement>('.react-flow__pane');
      expect(el, 'no rendered pane').not.toBeNull();
      return el!;
    }

    /**
     * THE DISCRIMINATORS for every case below.
     *
     * Each of those asserts a NON-event — that a selection survives — which is
     * only a real claim because this same click on this same element, without
     * the modifier, takes it to zero.
     *
     * TWO of them, not one, because the two routes to zero are different code
     * and a single mixed-kind case cannot exercise both: `containerExclusive`
     * makes a container EXCLUSIVE of nodes and edges, with non-containers
     * winning, so seeding one set containing all three kinds silently drops the
     * container before the click even happens. Split, they pin the halves
     * separately — React Flow's `resetSelectedElements` for nodes and edges,
     * and `onPaneClick`'s own `select(null)` for the container, which is the
     * only thing that can ever clear one.
     */
    it('an UNMODIFIED pane click still clears nodes and edges', () => {
      const { store, container } = withContainer(undefined, ONE_EDGE);
      act(() =>
        store.getState().setSelection([
          { kind: 'node', id: 'n_a' },
          { kind: 'edge', id: 'e_1' },
        ]),
      );
      fireEvent.click(paneOf(container));
      expect(store.getState().selected).toEqual([]);
    });

    it('an UNMODIFIED pane click still clears a CONTAINER', () => {
      const { store, container } = withContainer(undefined, ONE_EDGE);
      act(() => store.getState().setSelection([{ kind: 'container', id: 'c_1' }]));
      fireEvent.click(paneOf(container));
      expect(store.getState().selected).toEqual([]);
    });

    /* The parameter is a pair, not a key name: #949's predicate reads the
       MouseEvent's modifier FLAG, where #947's reads a held key. */
    describe.each([
      ['Meta', 'metaKey'],
      ['Control', 'ctrlKey'],
    ] as const)('%s', (modifier, flag) => {
      /* The key is held AND the flag is set, which is what a real ⌘-click does:
         `keydown` turns on React Flow's `multiSelectionActive`, and the click
         itself carries the flag. Testing the flag alone would exercise the
         predicate but not the gesture. */
      it('keeps the whole selection, built by the real gesture', () => {
        const { store, container } = withContainer(undefined, ONE_EDGE);
        fireEvent.click(nodeWrapper(container, 'n_a'));
        fireEvent.keyDown(window, { key: modifier });
        fireEvent.click(nodeWrapper(container, 'n_b'));
        expect(store.getState().selected).toHaveLength(2);

        fireEvent.click(paneOf(container), { [flag]: true });
        expect(store.getState().selected).toEqual([
          { kind: 'node', id: 'n_a' },
          { kind: 'node', id: 'n_b' },
        ]);
        fireEvent.keyUp(window, { key: modifier });
      });

      /**
       * The half a store-only assertion would miss, and the reason the filter
       * sits ahead of `onNodesChangeRaw` rather than inside `applySelectChange`.
       *
       * Suppressing only the store fold still lets React Flow's `select:false`
       * reach the view array, and the effect that re-derives `selected` from the
       * store is keyed on the store's selection — which did not change. So the
       * nodes would stay selected in the store and paint UNselected, the #737
       * dead end. This is the case that goes red if the filter is moved.
       */
      it('leaves the survivors PAINTED selected, not merely stored', () => {
        const { store, container } = withContainer(undefined, ONE_EDGE);
        act(() =>
          store.getState().setSelection([
            { kind: 'node', id: 'n_a' },
            { kind: 'node', id: 'n_b' },
          ]),
        );
        fireEvent.click(paneOf(container), { [flag]: true });
        expect(nodeWrapper(container, 'n_a').className).toContain('selected');
        expect(nodeWrapper(container, 'n_b').className).toContain('selected');
      });

      /* An edge's deselect arrives through `onEdgesChange` — a different seam,
         with no raw view handler — so a node-only spec would leave that half of
         the fix unguarded. */
      it('keeps a MIXED node-and-edge selection, so BOTH seams are covered', () => {
        const { store, container } = withContainer(undefined, ONE_EDGE);
        act(() =>
          store.getState().setSelection([
            { kind: 'node', id: 'n_a' },
            { kind: 'edge', id: 'e_1' },
          ]),
        );
        fireEvent.click(paneOf(container), { [flag]: true });
        expect(store.getState().selected).toEqual([
          { kind: 'node', id: 'n_a' },
          { kind: 'edge', id: 'e_1' },
        ]);
      });

      /* The kind React Flow never deselects, so it survives only because
         `onPaneClick` declined to call `select(null)` — the other half of the
         fix, and invisible to every assertion above. */
      it('keeps a selected CONTAINER, which only this handler could clear', () => {
        const { store, container } = withContainer(undefined, ONE_EDGE);
        act(() => store.getState().setSelection([{ kind: 'container', id: 'c_1' }]));
        fireEvent.click(paneOf(container), { [flag]: true });
        expect(store.getState().selected).toEqual([{ kind: 'container', id: 'c_1' }]);
      });

      /**
       * The guard must not LATCH — the failure mode that ruled out both a
       * boolean flag and the smaller capture-phase design.
       *
       * A plain click on a node that is NOT in the selection replaces it, which
       * emits a `select:false` for the outgoing member. A key left behind by the
       * pane click would swallow exactly that change, leaving the old member
       * silently stuck in the selection.
       *
       * The click must land on a NON-member: React Flow's `handleNodeClick`
       * early-returns on a node that is already selected and emits no change at
       * all (which is what lets a group be dragged by one member), so clicking a
       * member would prove nothing either way.
       */
      it('does NOT latch — a later plain click still replaces the selection', () => {
        const { store, container } = withContainer(undefined, ONE_EDGE);
        act(() => store.getState().setSelection([{ kind: 'node', id: 'n_a' }]));

        fireEvent.click(paneOf(container), { [flag]: true });
        expect(store.getState().selected).toEqual([{ kind: 'node', id: 'n_a' }]);

        fireEvent.click(nodeWrapper(container, 'n_b'));
        expect(store.getState().selected).toEqual([{ kind: 'node', id: 'n_b' }]);
      });
    });
  });
});

/**
 * #748 — the container's own delete affordance, in its header band.
 *
 * WHY a button on the box rather than select-then-property-panel, which is how
 * every other element on this canvas is edited: a container cannot be made
 * `selectable`. React Flow writes `pointer-events: all` on the wrapper of a
 * selectable node, and a container's wrapper spans a REGION of the canvas
 * containing other interactive things — it would then eat every pane click aimed
 * at the space between its children (mutation-proven in
 * `e2e/container-rendering.spec.ts`, 'the box does not swallow gestures aimed
 * through it'). So the box stays inert and one small control inside it opts back
 * IN to hit-testing, exactly as the container's edge handles already do.
 *
 * The confirmation is asserted in BOTH directions. A destructive action gated on
 * a dialog whose "cancel" is never tested is a coin-flip: the operator's only
 * protection against losing a container's `exitWhen`/`items`/`maxRounds`/
 * `timeout` (there is no undo) is that declining really does nothing.
 */
describe('FlowCanvas container delete (#748)', () => {
  function withBoxedGraph(kind: 'stage' | 'loop' | 'foreach' = 'stage') {
    const store = createCanvasStore();
    store.getState().loadVersion(
      PipelineVersionSchema.parse({
        id: 'plv_1',
        resourceId: 'res_plv1',
        pipelineId: 'pl_1',
        version: 1,
        params: [],
        outputs: [],
        nodes: [
          { id: 'n_a', type: 'http_request', config: {}, position: { x: 0, y: 0 } },
          { id: 'after', type: 'http_request', config: {}, position: { x: 400, y: 0 } },
        ],
        edges: [{ id: 'e_out', from: 'c_1', to: 'after', on: 'success' }],
        containers: [
          kind === 'loop'
            ? { id: 'c_1', kind, children: ['n_a'], exitWhen: '${equals(1, 1)}' }
            : kind === 'foreach'
              ? { id: 'c_1', kind, children: ['n_a'], items: '${json("[1,2]")}' }
              : { id: 'c_1', kind, children: ['n_a'] },
        ],
        catalogVersion: 1,
        createdAt: 1,
      }),
    );
    const { container } = render(
      <ReactFlowProvider>
        <FlowCanvas store={store} />
      </ReactFlowProvider>,
    );
    const box = container.querySelector<HTMLElement>('.react-flow__node[data-id="c_1"]');
    expect(box, 'no rendered container c_1').not.toBeNull();
    return { store, box: box! };
  }

  /**
   * Named the way the box is (#883) — kind plus within-kind ordinal — so the
   * accessible name says WHICH box is going. The bare kind said only what sort of
   * box it was, which with two loops on screen named neither of them; it is also
   * the same text `connectRules` refuses a boundary crossing by.
   */
  it('offers a delete control named for the container, ordinal and all', () => {
    const { box } = withBoxedGraph('loop');
    expect(within(box).getByRole('button', { name: 'Delete Until 1 container' })).toBeTruthy();
  });

  it('deletes the container, and its incident edges, once confirmed', async () => {
    const user = userEvent.setup();
    const { store, box } = withBoxedGraph();
    fireEvent.click(within(box).getByRole('button', { name: 'Delete Stage 1 container' }));
    // Nothing goes until the operator answers.
    expect(store.getState().containers.map((c) => c.id)).toEqual(['c_1']);
    await answerConfirm(user, 'accept');
    const st = store.getState();
    expect(st.containers).toEqual([]);
    expect(st.edges).toEqual([]);
    // The child is un-grouped, NOT deleted with the box it sat in.
    expect(st.nodes.map((n) => n.id)).toEqual(['n_a', 'after']);
  });

  it('does nothing at all when the confirmation is declined', async () => {
    const user = userEvent.setup();
    const { store, box } = withBoxedGraph();
    fireEvent.click(within(box).getByRole('button', { name: 'Delete Stage 1 container' }));
    await answerConfirm(user, 'cancel');
    const st = store.getState();
    expect(st.containers.map((c) => c.id)).toEqual(['c_1']);
    expect(st.edges.map((e) => e.id)).toEqual(['e_out']);
    expect(st.dirty).toBe(false);
  });

  /**
   * The confirmation states what is LOST and what is KEPT.
   *
   * Pinned because the asymmetry is the whole safety argument for offering the
   * action: the config goes and cannot come back, the activities stay. A dialog
   * that said only "are you sure?" would leave the operator guessing whether
   * they are about to delete their nodes.
   */
  it('warns that the config goes and the activities stay', async () => {
    const user = userEvent.setup();
    const { box } = withBoxedGraph('loop');
    fireEvent.click(within(box).getByRole('button', { name: 'Delete Until 1 container' }));
    const message = await answerConfirm(user, 'cancel');
    // #883 — the ORDINAL, not a bare `toContain('loop')` that a bare-kind dialog
    // would also satisfy. Naming the button "Delete Until 1 container" and then
    // asking "Delete this loop container?" would relocate the half-named split
    // rather than close it, and with two loops the dialog would not say which.
    expect(message).toContain('Delete this Until 1 container?');
    expect(message).toMatch(/activities.*kept|kept.*activities/i);
    // U17 — the dialog names the way back, and must never again claim there is
    // none: an operator who believes a reversible delete is permanent declines
    // it, which is the same lost work by a different route.
    expect(message).toMatch(/Undo/);
    expect(message).not.toMatch(/cannot be undone/i);
  });

  /**
   * A `foreach` is warned about SPECIFICALLY, because for that kind "the
   * activities are kept" is true but misleading.
   *
   * `${item}` is scoped by MEMBERSHIP — only nodes inside a `foreach` have it in
   * scope — so un-grouping a child that references it turns every reference into
   * a validation error and the doc stops saving (pinned end-to-end in
   * `canvasStore.test.ts`, 'deleting a foreach strands its children's ${item}').
   * That is the same shape of trap this ticket exists to end, so springing it
   * silently would be the fix re-introducing the bug in a new place.
   *
   * The `loop`/`stage` half of the assertion is what stops the warning becoming
   * boilerplate on every kind, which would make it invisible.
   */
  it('warns that a foreach un-groups its children out of ${item} scope', async () => {
    const user = userEvent.setup();
    const { box } = withBoxedGraph('foreach');
    fireEvent.click(within(box).getByRole('button', { name: 'Delete ForEach 1 container' }));
    expect(await answerConfirm(user, 'cancel')).toContain('${item}');
  });

  it('does NOT warn about ${item} for a kind that never scoped it', async () => {
    const user = userEvent.setup();
    const { box } = withBoxedGraph('loop');
    fireEvent.click(within(box).getByRole('button', { name: 'Delete Until 1 container' }));
    expect(await answerConfirm(user, 'cancel')).not.toContain('${item}');
  });

  /**
   * #840 — the delete's ROUTING consequence, on the fixture that produces it for
   * the reason easiest to miss. This graph AUTHORS an edge (`c_1 → after`), so
   * nothing is inferred for it; the cascade removes that edge along with the box,
   * which leaves the doc edge-less and starts inferring a chain over node order.
   * A comparison short-circuited on "the doc has authored edges" would report
   * nothing here, which is why `routingChangeBetween` refuses that guard.
   */
  it('warns that deleting the box leaves routing INFERRED, when the cascade empties the edges', async () => {
    const user = userEvent.setup();
    const { box } = withBoxedGraph();
    fireEvent.click(within(box).getByRole('button', { name: 'Delete Stage 1 container' }));
    const message = await answerConfirm(user, 'cancel');
    expect(message).toContain('no authored edges');
    expect(message).toContain('one sequence');
    // The destruction half is still its own sentence — the two are composed, not
    // merged into one vaguer warning.
    expect(message).toMatch(/settings and the edges connected to it are removed/);
  });

  /**
   * The negative half, and it must be a delete that genuinely leaves routing
   * alone — not merely one that leaves another container standing, which DOES
   * change the walk by moving the deleted box's children to the top level. Here a
   * second authored edge survives the cascade, so routing stays authored on both
   * sides and there is nothing to say.
   */
  it('says nothing about routing when an authored edge survives the cascade', async () => {
    const user = userEvent.setup();
    const store = createCanvasStore();
    store.getState().loadVersion(
      PipelineVersionSchema.parse({
        id: 'plv_1',
        resourceId: 'res_plv1',
        pipelineId: 'pl_1',
        version: 1,
        params: [],
        outputs: [],
        nodes: [
          { id: 'n_a', type: 'http_request', config: {}, position: { x: 0, y: 0 } },
          { id: 'after', type: 'http_request', config: {}, position: { x: 400, y: 0 } },
          { id: 'last', type: 'http_request', config: {}, position: { x: 800, y: 0 } },
        ],
        edges: [
          { id: 'e_out', from: 'c_1', to: 'after', on: 'success' },
          { id: 'e_keep', from: 'after', to: 'last', on: 'success' },
        ],
        containers: [{ id: 'c_1', kind: 'stage', children: ['n_a'] }],
        catalogVersion: 1,
        createdAt: 1,
      }),
    );
    const { container } = render(
      <ReactFlowProvider>
        <FlowCanvas store={store} />
      </ReactFlowProvider>,
    );
    const box = container.querySelector<HTMLElement>('.react-flow__node[data-id="c_1"]')!;
    fireEvent.click(within(box).getByRole('button', { name: 'Delete Stage 1 container' }));
    const message = await answerConfirm(user, 'cancel');
    expect(message).not.toContain('inferred');
    expect(message).not.toContain('one sequence');
  });
});

/**
 * #788 — an edge-less doc runs as an implicit SEQUENCE, and says so.
 *
 * `effectiveEdges` synthesizes a success chain over node array order whenever a
 * doc authors no edges, so deleting every edge does not remove routing — it
 * replaces it with a line. Engine semantics are unchanged here (that was the
 * operator's call on #788); what changes is that the canvas stops leaving the
 * topology to be inferred from an array length.
 */
describe('FlowCanvas implicit-chain advisory (#788)', () => {
  /** A node in a fixture graph: an id, or an id paired with the activity TYPE
   *  whose catalog title the advisory will name it by (#878). */
  type Spec = string | { id: string; type: string };

  function withGraph(
    nodeSpecs: Spec[],
    edges: Array<{ id: string; from: string; to: string; on: string }> = [],
    containers: Array<{ id: string; kind: 'stage' | 'loop' | 'foreach'; children: string[] }> = [],
    /** `reversed` lays the graph out bottom-to-top, so ARRAY order and VISUAL
     *  order disagree — see the test that uses it. */
    layout: 'inOrder' | 'reversed' = 'inOrder',
  ) {
    const store = createCanvasStore();
    store.getState().loadVersion(
      PipelineVersionSchema.parse({
        id: 'plv_1',
        resourceId: 'res_plv1',
        pipelineId: 'pl_1',
        version: 1,
        params: [],
        outputs: [],
        nodes: nodeSpecs.map((spec, i) => ({
          id: typeof spec === 'string' ? spec : spec.id,
          type: typeof spec === 'string' ? 'http_request' : spec.type,
          config: {},
          position: { x: 0, y: (layout === 'reversed' ? nodeSpecs.length - 1 - i : i) * 160 },
        })),
        edges,
        containers,
        catalogVersion: 1,
        createdAt: 1,
      }),
    );
    const { container } = render(
      <ReactFlowProvider>
        <FlowCanvas store={store} />
      </ReactFlowProvider>,
    );
    return { store, container, advisory: container.querySelector('.canvas-advisory') };
  }

  it('names the synthesized run order for an edge-less graph', () => {
    const { advisory } = withGraph(['a', { id: 'b', type: 'llm_call' }, 'c']);
    expect(advisory).not.toBeNull();
    /* #878 — the activities are named the way their BOXES are, not by the doc
       ids, which appear nowhere on the canvas. Two `http_request` nodes take
       their ordinals, so the sentence names three distinguishable things. */
    expect(advisory!.textContent).toContain('HTTP request 1 → LLM call 1 → HTTP request 2');
    expect(advisory!.textContent).not.toContain('a → b → c');
  });

  /**
   * The COST, not just the shape. The ticket is not "the canvas looks unrouted",
   * it is that a re-save mints an inferred topology into a version that can never
   * be edited afterwards — so the panel has to name saving, or it is describing a
   * curiosity rather than warning about a consequence.
   */
  it('says what saving will do with the inferred routing', () => {
    expect(withGraph(['a', 'b']).advisory!.textContent).toContain('Saving mints');
  });

  /**
   * The TYPES differ deliberately. `activityLabels` numbers in document order, so
   * a fixture of three same-type activities reads "HTTP request 1 → 2 → 3" for
   * EVERY array order — an assertion that cannot fail. Distinct kinds put the
   * identity of each position back into the sentence.
   */
  it('reports ARRAY order, not id order — that is what the chain is built from', () => {
    const { advisory } = withGraph([{ id: 'c', type: 'llm_call' }, 'a', 'b']);
    expect(advisory!.textContent).toContain('LLM call 1 → HTTP request 1 → HTTP request 2');
  });

  /**
   * The order is `nodes` ARRAY order, which is the order activities were added —
   * it has nothing to do with where they sit on the canvas. Laying the graph out
   * bottom-to-top makes the two disagree, which is the only way to catch copy
   * that says "in canvas order" (it did, until this test): every other fixture
   * here places nodes in array order, so the two are indistinguishable in them.
   */
  it('reports array order even when the LAYOUT runs the other way', () => {
    const { advisory } = withGraph(['a', 'b', { id: 'c', type: 'llm_call' }], [], [], 'reversed');
    expect(advisory!.textContent).toContain('HTTP request 1 → HTTP request 2 → LLM call 1');
    expect(advisory!.textContent).toContain('the order they were added');
    expect(advisory!.textContent).not.toContain('canvas order');
  });

  it('is absent once the graph authors an edge — nothing is being inferred', () => {
    const { advisory } = withGraph(
      ['a', 'b', 'c'],
      [{ id: 'e1', from: 'a', to: 'c', on: 'success' }],
    );
    expect(advisory).toBeNull();
  });

  it('is absent for a single node — there is no sequence to warn about', () => {
    expect(withGraph(['a']).advisory).toBeNull();
    expect(withGraph([]).advisory).toBeNull();
  });

  /**
   * The advisory has to survive the graph it describes being large, or it stops
   * being an advisory and becomes an occlusion — a panel listing forty ids across
   * the canvas is worse than the silence it replaces.
   */
  it('truncates a long chain rather than covering the canvas with it', () => {
    const ids = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8'];
    const { advisory } = withGraph(ids);
    expect(advisory!.textContent).toContain(
      'HTTP request 1 → HTTP request 2 → HTTP request 3 → HTTP request 4 → HTTP request 5 → HTTP request 6',
    );
    expect(advisory!.textContent).not.toContain('HTTP request 7');
    expect(advisory!.textContent).toContain('+2 more');
  });

  /**
   * Reachable, and the case a naive advisory LIES about. `nodes` is flat, so the
   * synthesized chain crosses the container boundary — and the walk then discards
   * exactly those edges, leaving `a` and the stage as parallel roots. Measured:
   * `topIncoming` is `{a: [], c_1: []}`. So the panel must still appear (routing
   * IS being inferred, which is the thing worth knowing) and must NOT name an
   * order, because the only order it could name is the wrong one.
   */
  it('shows for an edge-less graph with containers, WITHOUT claiming an order', () => {
    const { advisory } = withGraph(['a', 'b'], [], [{ id: 'c_1', kind: 'stage', children: ['b'] }]);
    expect(advisory).not.toBeNull();
    expect(advisory!.textContent).toContain('inferred');
    expect(advisory!.textContent).toContain('Saving mints');
    expect(advisory!.textContent).not.toContain('a → b');
    expect(advisory!.textContent).not.toContain('run in one sequence');
  });

  /**
   * #840 — it names the parallel roots it previously only alluded to.
   *
   * `a` and the stage are the two things that start; `b` is INSIDE the stage and
   * must not be listed beside it, because that is the very "these all run
   * together" reading the partition exists to correct. Both are named by their
   * within-kind ordinal — `activityLabels` for the activity (#878),
   * `containerLabels` for the container — which is the text each one's box
   * carries.
   */
  it('names the parallel roots, and does not list a container’s child among them', () => {
    const { advisory } = withGraph(['a', 'b'], [], [{ id: 'c_1', kind: 'stage', children: ['b'] }]);
    expect(advisory!.textContent).toContain('2 things start in parallel');
    /* #878 — the ACTIVITY root is named the same way the container root already
       was, so the sentence no longer mixes a name with a raw doc id. #943 — and
       each is quoted, so the `, ` between them is unambiguously the join. */
    expect(advisory!.textContent).toContain('“HTTP request 1”, “Stage 1”');
    expect(advisory!.textContent).not.toContain('c_1');
  });

  /**
   * #943 — the sentence states a COUNT and then lists the things counted, so an
   * unquoted `', '` join is worse here than at the `readableIssue` sites #909
   * fixed: a comma-bearing name makes the count and the list disagree in front of
   * the operator. Reachable only via an IMPORTED doc — `activityLabel` falls back
   * to the raw `type`, and `NodeSchema.type` is an unconstrained
   * `z.string().min(1)` — which is exactly what this fixture is.
   */
  it('quotes the parallel roots, so a comma-bearing name cannot read as two', () => {
    const { advisory } = withGraph(
      [{ id: 'a', type: 'weird, type' }, 'b'],
      [],
      [{ id: 'c_1', kind: 'stage', children: ['b'] }],
    );
    expect(advisory!.textContent).toContain('2 things start in parallel');
    expect(advisory!.textContent).toContain('“weird, type 1”, “Stage 1”');
  });

  /**
   * #878, the render half — and the half that makes every message above
   * actionable. An advisory naming "HTTP request 2" is worth nothing if the two
   * rectangles on screen both read "HTTP request": the operator can read the
   * sentence and still not know which box it means. #883 has since drawn the
   * CONTAINER ordinal on its box for the same reason, so the two are now the one
   * rule rather than an activity-only property with a documented exception.
   */
  it('draws the identifying name on the box, not the bare kind', () => {
    const { container } = withGraph(['a', { id: 'b', type: 'llm_call' }, 'c']);
    const titles = [...container.querySelectorAll('.flow-node strong')].map((e) => e.textContent);
    expect(titles).toEqual(['HTTP request 1', 'LLM call 1', 'HTTP request 2']);
  });

  /**
   * ONE root is a real shape, not a corner: dropping the FIRST activity into a
   * container makes the container the only thing that starts, because the
   * synthesized `a → b` now targets a child and is discarded, leaving `b` gated
   * on the stage. The sentence must not read "1 that start in parallel" — that is
   * ungrammatical AND claims a parallelism that is not there.
   */
  it('does not claim parallelism when exactly one thing starts', () => {
    const { advisory } = withGraph(['a', 'b'], [], [{ id: 'c_1', kind: 'stage', children: ['a'] }]);
    expect(advisory!.textContent).toContain('It starts at Stage 1.');
    expect(advisory!.textContent).not.toContain('in parallel');
    expect(advisory!.textContent).toContain('Saving mints');
  });

  /**
   * The partitioned arm truncates like the chain arm does, and for the same
   * reason: a panel that names forty roots across the top of the canvas has
   * stopped being an advisory and become an occlusion. Seven empty stages plus
   * the first activity is eight roots — `b` is gated by `a`, every stage is a
   * root because nothing precedes it.
   */
  it('truncates a long root list rather than growing without bound', () => {
    const stages = Array.from({ length: 7 }, (_, i) => ({
      id: `c_${i + 1}`,
      kind: 'stage' as const,
      children: [],
    }));
    const { advisory } = withGraph(['a', 'b'], [], stages);
    expect(advisory!.textContent).toContain('8 things start in parallel');
    expect(advisory!.textContent).toContain('+2 more');
    // The 7th and 8th roots are summarised, not spelled out.
    expect(advisory!.textContent).not.toContain('Stage 7');
  });

  /**
   * The page already runs two polite regions (the toolbox's empty-results line
   * and the validation badges) and one assertive one (the refusal). This advisory
   * is none of them: it is a standing description of the graph, and yet another
   * announcer firing on every edge deletion would make the canvas hostile to a
   * screen reader. See the component for the cost that leaves open.
   */
  it('is not a live region — the page already has several', () => {
    const { advisory } = withGraph(['a', 'b']);
    expect(advisory!.getAttribute('aria-live')).toBeNull();
    expect(advisory!.querySelector('[role="status"], [role="alert"], [aria-live]')).toBeNull();
  });
});

/**
 * U17 — the "domain wins" escape hatch.
 *
 * The reconciler carries each surviving node's LIVE view position forward, which
 * is what keeps React Flow from re-initialising a node mid-drag. Carried forward
 * unconditionally, though, it also swallowed every programmatic domain-position
 * write — so an undone move changed the store and nothing on screen. These cover
 * the new half only; the PRESERVE half stays pinned by
 * `e2e/canvas-drag-reconciliation.spec.ts`, which jsdom cannot reproduce.
 */
describe('FlowCanvas — a domain position write reaches the view (U17)', () => {
  function mounted() {
    const store = createCanvasStore();
    store.getState().loadVersion(
      PipelineVersionSchema.parse({
        id: 'plv_1',
        resourceId: 'res_1',
        pipelineId: 'pl_1',
        version: 1,
        params: [],
        outputs: [],
        nodes: [{ id: 'n_a', type: 'http_request', config: {}, position: { x: 10, y: 20 } }],
        edges: [],
        containers: [],
        catalogVersion: 1,
        createdAt: 1,
      }),
    );
    const { container } = render(
      <ReactFlowProvider>
        <FlowCanvas store={store} />
      </ReactFlowProvider>,
    );
    return { store, container };
  }

  function transformOf(container: HTMLElement, id: string): string {
    const el = container.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
    expect(el, `no rendered node ${id}`).not.toBeNull();
    return el!.style.transform;
  }

  it('an undone move repaints the node at the position it came back to', () => {
    const { store, container } = mounted();
    expect(transformOf(container, 'n_a')).toContain('translate(10px,20px)');

    act(() => store.getState().moveNodes([{ id: 'n_a', position: { x: 300, y: 400 } }]));
    expect(transformOf(container, 'n_a')).toContain('translate(300px,400px)');

    act(() => store.getState().undo());
    expect(transformOf(container, 'n_a')).toContain('translate(10px,20px)');
  });

  // NO jsdom spec for the PRESERVE half (the view leading the domain mid-drag).
  // One was written and deleted: it survived mutating the hatch to "the domain
  // always wins", because jsdom never diverges the two positions in the first
  // place — the exact limit this file's reconciler docblock states. That half is
  // `e2e/canvas-drag-reconciliation.spec.ts`'s, and stays there.
});

/**
 * #941 — CLICK-to-connect, the gesture no spec drove.
 *
 * React Flow authors an edge two ways: drag a port to a port, and click a source
 * port then a target (`connectOnClick` defaults true). Both consult the same
 * `isValidConnection`, so a refused click was always correctly refused — but the
 * panel that says WHY was wired to the drag callbacks only, so the click
 * gesture failed silently, which is the defect U6a/U6b exist to remove.
 *
 * Unit-testable at all only because of the `elementFromPoint` shim in
 * `vitest.setup.ts`; see there for why `null` is the honest stub. What jsdom
 * cannot show is the panel's placement under a real viewport — that is
 * `e2e/canvas-click-connect.spec.ts`'s half.
 */
describe('FlowCanvas click-to-connect refusal (#941)', () => {
  function twoNodes() {
    const store = createCanvasStore();
    store.getState().loadVersion(
      PipelineVersionSchema.parse({
        id: 'plv_1',
        resourceId: 'res_plv1',
        pipelineId: 'pl_1',
        version: 1,
        params: [],
        outputs: [],
        nodes: [
          { id: 'n_a', type: 'http_request', config: {}, position: { x: 0, y: 0 } },
          { id: 'n_b', type: 'http_request', config: {}, position: { x: 0, y: 160 } },
        ],
        edges: [],
        containers: [],
        catalogVersion: 1,
        createdAt: 1,
      }),
    );
    const { container } = render(
      <ReactFlowProvider>
        <FlowCanvas store={store} />
      </ReactFlowProvider>,
    );
    return { store, container };
  }

  /** A node's port, addressed the way React Flow labels it in the DOM. */
  function port(
    container: HTMLElement,
    nodeId: string,
    type: 'source' | 'target',
    handleId = 'op:success',
  ): HTMLElement {
    const selector =
      type === 'source'
        ? `.react-flow__handle[data-nodeid="${nodeId}"][data-handleid="${handleId}"]`
        : `.react-flow__handle.target[data-nodeid="${nodeId}"]`;
    const el = container.querySelector<HTMLElement>(selector);
    expect(el, `no ${type} port on ${nodeId}`).not.toBeNull();
    return el!;
  }

  /** The gesture itself: two clicks, no pointer-down in between. */
  function clickConnect(from: HTMLElement, to: HTMLElement): void {
    fireEvent.click(from);
    fireEvent.click(to);
  }

  function refusal(container: HTMLElement): HTMLElement | null {
    return container.querySelector<HTMLElement>('.canvas-refusal [role="alert"]');
  }

  it('SAYS WHY a clicked connection was refused, naming the activity', () => {
    const { container } = twoNodes();
    // Asserted absent FIRST: a panel left over from an earlier gesture would
    // make the assertion below pass with the fix reverted.
    expect(refusal(container)).toBeNull();

    clickConnect(port(container, 'n_a', 'source'), port(container, 'n_a', 'target'));

    expect(refusal(container)?.textContent).toContain('cannot connect to itself');
  });

  // Named for what it asserts. An earlier title promised the drag→click leakage
  // case, which this body never drives — that property is the clearing one, and
  // it is pinned by the DISMISSED-refusal spec below.
  it('authors the edge and says nothing when the clicked pair is legal', () => {
    const { store, container } = twoNodes();
    clickConnect(port(container, 'n_a', 'source'), port(container, 'n_b', 'target'));

    // Accepted: the edge exists, and there is nothing to explain.
    expect(store.getState().edges).toHaveLength(1);
    expect(refusal(container)).toBeNull();
  });

  it('refuses a DUPLICATE click-connect out loud, having authored the first', () => {
    const { store, container } = twoNodes();
    clickConnect(port(container, 'n_a', 'source'), port(container, 'n_b', 'target'));
    expect(store.getState().edges).toHaveLength(1);

    clickConnect(port(container, 'n_a', 'source'), port(container, 'n_b', 'target'));

    expect(store.getState().edges).toHaveLength(1);
    expect(refusal(container)?.textContent).toMatch(/already/i);
  });

  it('does not re-report a DISMISSED refusal when the next gesture says nothing', () => {
    const { container } = twoNodes();
    // A refused gesture, so there is a candidate in hand to go stale.
    clickConnect(port(container, 'n_a', 'source'), port(container, 'n_a', 'target'));
    expect(refusal(container)).not.toBeNull();
    fireEvent.click(within(container).getByLabelText('Dismiss'));
    expect(refusal(container)).toBeNull();

    // Now a STRUCTURALLY impossible click — source to that same source. React
    // Flow short-circuits `isValid && isValidConnection(...)` (`@xyflow/system`
    // index.js:2603), so our predicate never runs and records nothing. Unless
    // the previous gesture's candidate is cleared, this gesture reports THAT
    // one: a panel about two nodes the operator did not just click.
    const source = port(container, 'n_a', 'source');
    clickConnect(source, source);

    expect(refusal(container)).toBeNull();
  });
});

describe('FlowCanvas — issues drawn on the box they are about (#863)', () => {
  function mountWithIssues(issues: Map<string, SubjectIssue[]>) {
    const store = createCanvasStore();
    store.getState().loadVersion(
      PipelineVersionSchema.parse({
        id: 'plv_1',
        resourceId: 'res_plv1',
        pipelineId: 'pl_1',
        version: 1,
        params: [],
        outputs: [],
        nodes: [
          { id: 'n_a', type: 'http_request', config: {}, position: { x: 0, y: 0 } },
          { id: 'n_b', type: 'http_request', config: {}, position: { x: 0, y: 160 } },
        ],
        edges: [],
        containers: [{ id: 'c_1', kind: 'stage', children: ['n_b'] }],
        catalogVersion: 1,
        createdAt: 1,
      }),
    );
    const { container } = render(
      <SubjectIssuesContext.Provider value={issues}>
        <ReactFlowProvider>
          <FlowCanvas store={store} />
        </ReactFlowProvider>
      </SubjectIssuesContext.Provider>,
    );
    const wrapper = (id: string) => {
      const el = container.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
      expect(el, `no rendered node ${id}`).not.toBeNull();
      return el!;
    };
    return { wrapper };
  }

  const issue = (raw: string, text = raw): SubjectIssue => ({ raw, text });

  it('badges the attributed activity with its count, and leaves the others plain', () => {
    const { wrapper } = mountWithIssues(
      new Map([
        [
          subjectKey('node', 'n_a'),
          [issue('nodes.n_a.config.url: one', 'first'), issue('node.n_a: two', 'second')],
        ],
      ]),
    );
    const a = wrapper('n_a');
    expect(a.querySelector('.flow-node')?.classList.contains('flow-node--invalid')).toBe(true);
    // Read as attributes, not `getByRole`: jsdom never measures a node, so React
    // Flow leaves its wrapper `visibility: hidden` and the a11y query skips it.
    const badge = a.querySelector<HTMLElement>('.flow-issue-badge');
    expect(badge?.getAttribute('role')).toBe('img');
    expect(badge?.getAttribute('aria-label')).toBe('2 validation issues');
    expect(badge!.textContent).toBe('2');
    expect(badge!.getAttribute('title')).toBe('first\nsecond');

    const b = wrapper('n_b');
    expect(b.querySelector('.flow-issue-badge')).toBeNull();
    expect(b.querySelector('.flow-node')?.classList.contains('flow-node--invalid')).toBe(false);
  });

  it("puts a container's count in its accessible name, which replaces the box's content", () => {
    const { wrapper } = mountWithIssues(
      new Map([[subjectKey('container', 'c_1'), [issue("container 'c_1': bad")]]]),
    );
    const box = wrapper('c_1');
    expect(box.getAttribute('aria-label')).toBe(
      'Stage 1 container, 1 activity, 1 validation issue',
    );
    expect(
      box.querySelector('.flow-container')?.classList.contains('flow-container--invalid'),
    ).toBe(true);
    // Decorative here: the count is announced by the box's name, not twice.
    const badge = box.querySelector('.flow-issue-badge');
    expect(badge?.textContent).toBe('1');
    expect(badge?.getAttribute('aria-hidden')).toBe('true');
    expect(badge?.getAttribute('role')).toBeNull();
  });
});

describe('FlowCanvas context menu (#1477 OR29)', () => {
  function withGraph(props: { onCommand?: (cmd: string) => void; reason?: string | null } = {}) {
    const store = createCanvasStore();
    store.getState().loadVersion(
      PipelineVersionSchema.parse({
        id: 'plv_1',
        resourceId: 'res_plv1',
        pipelineId: 'pl_1',
        version: 1,
        params: [],
        outputs: [],
        nodes: [
          { id: 'a', type: 'http_request', config: {}, position: { x: 0, y: 0 } },
          { id: 'b', type: 'http_request', config: {}, position: { x: 300, y: 0 } },
          { id: 'in_box', type: 'http_request', config: {}, position: { x: 0, y: 300 } },
        ],
        edges: [],
        containers: [{ id: 'c_1', kind: 'stage', children: ['in_box'] }],
        catalogVersion: 1,
        createdAt: 1,
      }),
    );
    const { container } = render(
      <ReactFlowProvider>
        <FlowCanvas
          store={store}
          {...(props.onCommand === undefined ? {} : { onCommand: props.onCommand })}
          commandDisabledReason={props.reason ?? null}
        />
      </ReactFlowProvider>,
    );
    const pane = container.querySelector<HTMLElement>('.react-flow__pane');
    const node = (id: string) =>
      container.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
    expect(pane).not.toBeNull();
    return { store, pane: pane!, node };
  }

  const itemNames = () =>
    within(document.body)
      .getAllByRole('menuitem')
      .map((item) => item.textContent);

  it('offers Paste alone on the empty canvas, and runs it', async () => {
    const calls: string[] = [];
    const { pane } = withGraph({ onCommand: (cmd) => calls.push(cmd) });
    const shown = fireEvent.contextMenu(pane, { clientX: 40, clientY: 40 });
    expect(shown, 'the browser menu was not suppressed').toBe(false);
    await waitFor(() => expect(itemNames()).toEqual(['Paste⌘V']));
    fireEvent.click(within(document.body).getByRole('menuitem', { name: /Paste/ }));
    expect(calls).toEqual(['paste']);
  });

  it('selects an activity right-clicked outside the selection and offers the clipboard and Delete', async () => {
    const calls: string[] = [];
    const { store, node } = withGraph({ onCommand: (cmd) => calls.push(cmd) });
    store.getState().select({ kind: 'node', id: 'a' });
    fireEvent.contextMenu(node('b'), { clientX: 320, clientY: 20 });
    expect(store.getState().selected).toEqual([{ kind: 'node', id: 'b' }]);
    await waitFor(() =>
      expect(itemNames()).toEqual([
        'Copy⌘C',
        'Cut⌘X',
        'Duplicate⌘D',
        'Paste⌘V',
        'Move into',
        'Wrap in',
        'Deactivate',
        'Delete⌫',
      ]),
    );
    fireEvent.click(within(document.body).getByRole('menuitem', { name: /Delete/ }));
    expect(calls).toEqual(['delete']);
  });

  it('offers Deactivate while any selected activity is active, Activate once all are off (#1694 OR42)', async () => {
    const calls: string[] = [];
    const { store, node } = withGraph({ onCommand: (cmd) => calls.push(cmd) });
    store.getState().setNodesInactive(['a'], true);
    store.getState().setSelection([
      { kind: 'node', id: 'a' },
      { kind: 'node', id: 'b' },
    ]);
    fireEvent.contextMenu(node('a'), { clientX: 20, clientY: 20 });
    fireEvent.click(await within(document.body).findByRole('menuitem', { name: 'Deactivate' }));
    expect(calls).toEqual(['deactivate']);
    store.getState().setNodesInactive(['b'], true);
    fireEvent.contextMenu(node('b'), { clientX: 320, clientY: 20 });
    fireEvent.click(await within(document.body).findByRole('menuitem', { name: 'Activate' }));
    expect(calls).toEqual(['deactivate', 'activate']);
  });

  it('keeps a multi-selection that the right-clicked activity is part of', async () => {
    const { store, node } = withGraph({ onCommand: () => {} });
    store.getState().setSelection([
      { kind: 'node', id: 'a' },
      { kind: 'node', id: 'b' },
    ]);
    fireEvent.contextMenu(node('b'), { clientX: 320, clientY: 20 });
    await waitFor(() => expect(itemNames()).toContain('Delete⌫'));
    expect(store.getState().selected).toHaveLength(2);
  });

  it('offers a container only Paste, as the canvas inside it does', async () => {
    const { store, node } = withGraph({ onCommand: () => {} });
    fireEvent.contextMenu(node('c_1'), { clientX: 20, clientY: 320 });
    await waitFor(() => expect(itemNames()).toEqual(['Paste⌘V']));
    expect(store.getState().selected).toEqual([]);
  });

  it('greys every item and says why while the canvas cannot be edited', async () => {
    const calls: string[] = [];
    const { node } = withGraph({
      onCommand: (cmd) => calls.push(cmd),
      reason: 'Saving — wait for it to finish.',
    });
    fireEvent.contextMenu(node('a'), { clientX: 20, clientY: 20 });
    await waitFor(() => expect(within(document.body).getAllByRole('menuitem')).toHaveLength(8));
    for (const item of within(document.body).getAllByRole('menuitem')) {
      expect(item.getAttribute('aria-disabled'), item.textContent ?? '').toBe('true');
      expect(item.textContent).toContain('Saving — wait for it to finish.');
    }
    fireEvent.click(within(document.body).getByRole('menuitem', { name: /Copy/ }));
    expect(calls).toEqual([]);
  });

  // Fluent's own focus restore, not code of ours: pinned so a menu rebuilt
  // without it (or a trigger-less Menu that stops restoring) is caught.
  it('gives focus back to the right-clicked activity when the menu closes', async () => {
    const { node } = withGraph({ onCommand: () => {} });
    node('a').focus();
    fireEvent.contextMenu(node('a'), { clientX: 20, clientY: 20 });
    await waitFor(() => expect(within(document.body).getAllByRole('menuitem')).toHaveLength(8));
    fireEvent.keyDown(within(document.body).getAllByRole('menuitem')[0]!, { key: 'Escape' });
    await waitFor(() => expect(within(document.body).queryAllByRole('menuitem')).toEqual([]));
    await waitFor(() => expect(document.activeElement).toBe(node('a')));
  });

  /** Open the activity menu on `id`, then its Move into submenu. */
  async function openMoveInto(node: (id: string) => HTMLElement, id: string) {
    fireEvent.contextMenu(node(id), { clientX: 20, clientY: 20 });
    const trigger = await waitFor(() =>
      within(document.body).getByRole('menuitem', { name: /^Move into/ }),
    );
    fireEvent.click(trigger);
    return waitFor(() => within(document.body).getByRole('menu', { name: 'Move into' }));
  }

  /** Accept the container-edit confirm, checking it names the act `label`. */
  async function answer(label: string): Promise<string> {
    // The dialog is found again on every poll, as `answerConfirm` does (#1765).
    await waitFor(() =>
      within(within(document.body).getByRole('alertdialog')).getByRole('button', { name: label }),
    );
    return answerConfirm(userEvent.setup(), 'accept');
  }

  const childrenOf = (store: ReturnType<typeof createCanvasStore>) =>
    store.getState().containers.map((c) => [c.id, [...c.children]]);

  it('moves the selection into a container from Move into ▸, as one undoable edit (#1597)', async () => {
    const { store, node } = withGraph({ onCommand: () => {} });
    store.getState().setSelection([
      { kind: 'node', id: 'a' },
      { kind: 'node', id: 'b' },
    ]);
    const submenu = await openMoveInto(node, 'a');
    expect(
      within(submenu)
        .getAllByRole('menuitem')
        .map((i) => i.textContent),
    ).toEqual(['Stage 1']);
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Stage 1' }));
    // Joining changes inferred routing, so it is asked first (#840).
    await answer('Move');
    await waitFor(() => expect(childrenOf(store)).toEqual([['c_1', ['in_box', 'a', 'b']]]));
    await waitFor(() => expect(within(document.body).queryAllByRole('menuitem')).toEqual([]));
    // The item that asked is gone, so focus goes back to the activity rather
    // than dropping to the page — a keyboard author carries on from there.
    await waitFor(() => expect(document.activeElement).toBe(node('a')));
    // ONE Undo takes the whole selection back out.
    store.getState().undo();
    expect(childrenOf(store)).toEqual([['c_1', ['in_box']]]);
  });

  /** Open the activity menu on `id`, then its Wrap in submenu. */
  async function openWrapIn(node: (id: string) => HTMLElement, id: string) {
    fireEvent.contextMenu(node(id), { clientX: 20, clientY: 20 });
    const trigger = await waitFor(() =>
      within(document.body).getByRole('menuitem', { name: /^Wrap in/ }),
    );
    fireEvent.click(trigger);
    return waitFor(() => within(document.body).getByRole('menu', { name: 'Wrap in' }));
  }

  it('wraps the selection in a new ForEach as one undoable edit, and asks its panel for Items (#1613)', async () => {
    const { store, node } = withGraph({ onCommand: () => {} });
    store.getState().setSelection([
      { kind: 'node', id: 'a' },
      { kind: 'node', id: 'b' },
    ]);
    const submenu = await openWrapIn(node, 'a');
    expect(
      within(submenu)
        .getAllByRole('menuitem')
        .map((i) => i.textContent),
    ).toEqual(['ForEach', 'Until', 'Stage']);
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'ForEach' }));
    // A loop body changes inferred routing, so it is asked first (#840).
    await answer('Wrap');
    await waitFor(() => expect(store.getState().containers).toHaveLength(2));
    const box = store.getState().containers[1]!;
    expect(box.kind).toBe('foreach');
    expect(box.children).toEqual(['a', 'b']);
    expect(store.getState().selected).toEqual([{ kind: 'container', id: box.id }]);
    expect(store.getState().panelFocus).toEqual({ id: box.id, field: 'items' });
    // ONE Undo removes the box and leaves the nodes where they were.
    const before = store.getState().nodes.map((n) => [n.id, n.position]);
    store.getState().undo();
    expect(childrenOf(store)).toEqual([['c_1', ['in_box']]]);
    expect(store.getState().nodes.map((n) => [n.id, n.position])).toEqual(before);
  });

  it('asks an Until panel for Exit when, and a Stage for nothing (#1613)', async () => {
    const { store, node } = withGraph({ onCommand: () => {} });
    store.getState().setSelection([{ kind: 'node', id: 'a' }]);
    let submenu = await openWrapIn(node, 'a');
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Until' }));
    await answer('Wrap');
    await waitFor(() => expect(store.getState().panelFocus?.field).toBe('exitWhen'));
    store.getState().clearPanelFocus();
    store.getState().undo();
    store.getState().setSelection([{ kind: 'node', id: 'b' }]);
    submenu = await openWrapIn(node, 'b');
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Stage' }));
    // `b` sits among edges, so the box is a routing change and is asked first.
    await answer('Wrap');
    await waitFor(() => expect(store.getState().containers).toHaveLength(2));
    expect(store.getState().panelFocus).toBeNull();
  });

  it('names the container an activity can leave, and offers no box it is already in (#1597)', async () => {
    const { store, node } = withGraph({ onCommand: () => {} });
    fireEvent.contextMenu(node('in_box'), { clientX: 20, clientY: 320 });
    const move = await waitFor(() =>
      within(document.body).getByRole('menuitem', { name: /^Move into/ }),
    );
    // Its one container already holds it: nowhere to go, and it says so.
    expect(move.getAttribute('aria-disabled')).toBe('true');
    expect(move.textContent).toContain(NO_CONTAINER_TO_MOVE_INTO);
    fireEvent.click(within(document.body).getByRole('menuitem', { name: 'Remove from Stage 1' }));
    await answer('Take it out');
    await waitFor(() => expect(childrenOf(store)).toEqual([['c_1', []]]));
  });

  it('moves a mixed selection together and takes out only what is in a box (#1597)', async () => {
    const { store, node } = withGraph({ onCommand: () => {} });
    store.getState().setSelection([
      { kind: 'node', id: 'a' },
      { kind: 'node', id: 'in_box' },
    ]);
    // Not all in one box, so the box that holds part of it is still offered.
    const submenu = await openMoveInto(node, 'a');
    expect(within(submenu).getByRole('menuitem', { name: 'Stage 1' })).toBeTruthy();
    expect(
      within(document.body).getByRole('menuitem', { name: 'Remove from Stage 1' }),
    ).toBeTruthy();
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Stage 1' }));
    await answer('Move');
    await waitFor(() => expect(childrenOf(store)).toEqual([['c_1', ['in_box', 'a']]]));
  });

  it('greys Move into and Remove from while the canvas cannot be edited (#1597)', async () => {
    const { store, node } = withGraph({ onCommand: () => {}, reason: 'Saving.' });
    fireEvent.contextMenu(node('in_box'), { clientX: 20, clientY: 320 });
    const remove = await waitFor(() =>
      within(document.body).getByRole('menuitem', { name: /^Remove from Stage 1/ }),
    );
    expect(remove.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(remove);
    expect(childrenOf(store)).toEqual([['c_1', ['in_box']]]);
    fireEvent.keyDown(remove, { key: 'Escape' });
    await waitFor(() => expect(within(document.body).queryAllByRole('menuitem')).toEqual([]));

    // `a` HAS a box to go to, so its Move into is greyed by the save alone —
    // and says so, rather than the "no other container" reason.
    fireEvent.contextMenu(node('a'), { clientX: 20, clientY: 20 });
    const move = await waitFor(() =>
      within(document.body).getByRole('menuitem', { name: /^Move into/ }),
    );
    expect(move.getAttribute('aria-disabled')).toBe('true');
    expect(move.textContent).toContain('Saving.');
    expect(move.textContent).not.toContain(NO_CONTAINER_TO_MOVE_INTO);
    fireEvent.click(move);
    expect(within(document.body).queryByRole('menu', { name: 'Move into' })).toBeNull();
  });

  it('leaves the browser its own menu when the page gives the canvas no commands', () => {
    const { pane } = withGraph();
    expect(fireEvent.contextMenu(pane, { clientX: 40, clientY: 40 })).toBe(true);
    expect(within(document.body).queryAllByRole('menuitem')).toEqual([]);
  });
});
