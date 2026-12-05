import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, type Locator, type Page } from '@playwright/test';
import { viewportSettled } from './canvasGraph';
import { fluentRootReady } from './theme';

/**
 * Seeding a canvas from a DOC, rather than authoring one through the UI.
 *
 * `support/canvas.ts`'s `openCanvas` is the right tool whenever the doc under
 * test is one the canvas can author. A container now IS one — U6d added the
 * create-and-assign gesture, and `container-authoring.spec.ts` walks it. These
 * helpers stay, and are still the right tool for a doc whose SHAPE the canvas
 * cannot reach in a few clicks (a specific back-edge, a `foreach` with a
 * batchCount, a doc with a pre-existing defect): they mint the version through
 * the API and open it, which is also, exactly, the path a real operator's doc
 * takes when it arrives from an import or a git checkout.
 *
 * The mint goes through the REAL write gate, so a doc these helpers can seed is
 * a doc an operator can actually have: a `loop` still needs its `exitWhen`, a
 * child still cannot belong to two containers. That is deliberate — a seed that
 * bypassed validation could put the canvas in a state nothing else can reach,
 * and the spec would be guarding a fiction.
 *
 * Uses `page.request`, so the calls share the page's origin and cookie jar. The
 * e2e harness serves the app and the API from ONE server (`playwright.config.ts`),
 * so a relative path resolves against `baseURL`, and the auth seam attaches the
 * same fixed local principal to every request.
 */

/** An activity node, with the boilerplate a seed does not care about defaulted. */
export interface SeedNode {
  id: string;
  /** An activity `type` from the catalog — defaults to `http_request`. */
  type?: string;
  config?: Record<string, unknown>;
  /** The Connection this node dispatches through — a TOP-LEVEL field on the
   * node, not part of `config` (`schemas/pipeline.ts`). Checked at DISPATCH,
   * never at version save, so a seed may mint a version naming a connection and
   * only find out at fire time whether it resolves. A `${}` id is a dynamic
   * reference that may resolve to ANY connection, so every later connection
   * delete in the same server asks for the typed name (#1673's spec tripped
   * `row-menus.spec.ts` that way); seed a literal id unless the `${}` is the point. */
  connectionId?: string;
  /**
   * The structural call blob (#953). A TOP-LEVEL field like `connectionId`, and
   * an OPTIONAL DISCRIMINANT rather than a property of the type: a node carrying
   * it is a call node whatever its `type` says, which is how a doc with the
   * legacy literal `type: 'call_pipeline'` — valid at save for back-compat, and
   * NOT authorable from the canvas — arrives from an import or an API seed.
   * Seeding it is the only way to put that doc in front of the inspector.
   */
  call?: { pipelineVersionId: string; params?: Record<string, unknown>; wait?: boolean };
  /**
   * The PAIRED binding a data-movement node carries instead of the single
   * `connectionId` above: a source STORE and a sink STORE, which for a
   * heterogeneous copy are different connections of different kinds.
   *
   * The node fields themselves shipped with #996 M1/M3 and are enforced by the
   * write gate already; what is new here is only that a SEED can express them.
   * Until it could, no spec could put a runnable copy node in front of the
   * engine, which is why nothing exercised the dispatch path end to end.
   */
  connectionIds?: { source: string; sink: string; log?: string };
  /** Per-dispatch overrides of the connection's declared `parameters` (#2 L13b),
   * a node FIELD like `connectionId` — #890's spec needs one to show the
   * parameters a dispatch applied. Passed through as authored. */
  connectionParams?: Record<string, unknown>;
  /** The node's run policy (`schemas/pipeline.ts`) — e.g. `secureInput`, which
   * #890's spec needs to show a withheld input. Passed through as authored. */
  policy?: Record<string, unknown>;
  /** #1600 C0b — the activity's description. Passed through as authored. */
  description?: string;
  /** #1600 — the activity's user properties. Passed through as authored. */
  userProperties?: { name: string; value: string }[];
  /** #1600 C0c — switched off, and the outcome it records. Passed through as authored. */
  state?: 'inactive';
  onInactiveMarkAs?: 'success' | 'failure' | 'skipped';
  /**
   * The datasets those two ends address — a first-class node FIELD and
   * deliberately not config (data-movement spec §3), so like `connectionId` it
   * is checked at DISPATCH: a seed can mint a version naming a dataset and only
   * learn at fire time whether it resolves.
   */
  datasetIds?: { source?: string; sink?: string };
  /** #1600 C1q — an inline Table or Query source beside (or instead of) a saved
   * source dataset. Passed through as authored. */
  inlineDatasets?: {
    source: { kind: 'table' | 'query' | 'inline' | 'delimited'; config: Record<string, unknown> };
  };
  /** Per-dispatch overrides of each dataset's declared `parameters` (#1304) —
   * values may be `${}` expressions, e.g. a foreach body's per-item path. */
  datasetParams?: { source?: Record<string, unknown>; sink?: Record<string, unknown> };
  position: { x: number; y: number };
}

/** An edge, in the doc's own shape. `id` is minted below when omitted. */
export interface SeedEdge {
  id?: string;
  from: string;
  to: string;
  on: 'success' | 'failure' | 'completion' | 'skipped' | 'branch';
  branch?: string;
  back?: boolean;
  maxBounces?: number;
}

export interface SeedContainer {
  id: string;
  kind: 'loop' | 'stage' | 'foreach';
  children: string[];
  /** Required for a `loop` — the write gate refuses one without it. */
  exitWhen?: string;
  maxRounds?: number;
  timeout?: number;
  items?: string;
  batchCount?: number;
  allowNondeterministicVars?: boolean;
  join?: 'all' | 'any';
  /** #1600 C0e — the container's General fields. */
  description?: string;
  state?: 'inactive';
  onInactiveMarkAs?: 'success' | 'failure' | 'skipped';
  /** #1673 — the container's user properties. */
  userProperties?: { name: string; value: string }[];
}

/**
 * A pipeline's declared input, in the doc's own shape (U16). Seeded so a spec
 * can start from a doc that ALREADY has a contract — the state an imported or
 * API-minted pipeline arrives in, which is where the interesting cases live
 * (a default the run would reject, a param the canvas must not drop on save).
 */
export interface SeedParam {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'json' | 'secret';
  required: boolean;
  default?: unknown;
  description?: string;
}

/** A pipeline's declared result. No `secret` — that would be a leak channel. */
export interface SeedOutput {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'json';
  optional?: boolean;
  description?: string;
}

export interface SeedDoc {
  nodes: SeedNode[];
  edges?: SeedEdge[];
  containers?: SeedContainer[];
  params?: SeedParam[];
  outputs?: SeedOutput[];
  variables?: SeedVariable[];
  /** #1 F8a — the version's General-tab fields. */
  description?: string;
  annotations?: string[];
}

/** A declared pipeline variable (#844). Until V3 the API is the only way to declare one. */
export interface SeedVariable {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'array';
  default: unknown;
  description?: string;
}

/**
 * Mint a pipeline version WITHOUT opening its canvas, and return both ids.
 *
 * The mint half of `openSeededCanvas`, which is written in terms of this: a spec
 * about a RUN needs the version id to bind a trigger to, and must not navigate
 * anywhere yet.
 */
export async function seedVersion(
  page: Page,
  name: string,
  doc: SeedDoc,
): Promise<{ pipelineId: string; pipelineVersionId: string }> {
  const created = await page.request.post('/api/pipelines', { data: { name } });
  expect(created.status(), `creating pipeline '${name}': ${await created.text()}`).toBe(201);
  const { id } = (await created.json()) as { id: string };

  // The pipeline was created on the line above and has no versions yet.
  const pipelineVersionId = await mintVersion(page, id, doc, null, name);
  return { pipelineId: id, pipelineVersionId };
}

/**
 * Mint a version the write gate would REFUSE, as a row minted before the refusal
 * existed: the one way to put such a container on a canvas in a browser.
 *
 * Pre-gate rows ONLY. It mints a legal version through the real gate, then
 * inserts a copy of that row with `containers` swapped for `legacyContainers`
 * (versions are never updated, so a new immutable row is exactly what an old one
 * is). It first checks that the gate really does refuse the doc, so a spec cannot
 * use it to seed something an operator could author, and a rule that later
 * loosens fails here instead of quietly guarding nothing.
 *
 * Writes the e2e server's SQLite file directly, so it needs the spec process to
 * agree with `playwright.config.ts` on the port.
 */
export async function seedLegacyVersion(
  page: Page,
  name: string,
  doc: SeedDoc,
  legacyContainers: readonly SeedContainer[],
): Promise<{ pipelineId: string; pipelineVersionId: string }> {
  const { pipelineId, pipelineVersionId: baseId } = await seedVersion(page, name, doc);

  const refused = await page.request.post(
    `/api/pipelines/${encodeURIComponent(pipelineId)}/versions`,
    {
      data: {
        params: doc.params ?? [],
        outputs: doc.outputs ?? [],
        nodes: (doc.nodes ?? []).map(seedNode),
        edges: [],
        containers: legacyContainers,
        basedOnVersionId: baseId,
      },
    },
  );
  expect(refused.status(), 'seedLegacyVersion: the write gate accepted this doc').toBe(400);

  const dbPath = join(
    import.meta.dirname,
    '..',
    '..',
    'data',
    `e2e-${process.env.E2E_SERVER_PORT || '8199'}`,
    'app.sqlite',
  );
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare('SELECT * FROM pipeline_versions WHERE id = ?').get(baseId) as
      Record<string, unknown> | undefined;
    if (row === undefined) throw new Error(`seedLegacyVersion: no row '${baseId}' in ${dbPath}`);
    const id = `pv_legacy_${Date.now()}`;
    const next = {
      ...row,
      id,
      resource_id: `res_legacy_${Date.now()}`,
      version: (row['version'] as number) + 1,
      containers: JSON.stringify(legacyContainers),
    };
    const cols = Object.keys(next);
    db.prepare(
      `INSERT INTO pipeline_versions (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    ).run(...(Object.values(next) as never[]));
    return { pipelineId, pipelineVersionId: id };
  } finally {
    db.close();
  }
}

/** #1480 — the placeholder URL a seeded `http_request` carries unless the spec sets one. */
export const SEED_URL = 'https://example.test/seed';

/**
 * The config a seeded node of each type needs to pass the save gate (#1480),
 * which checks a literal config against the schema its adapter parses at
 * dispatch. A spec that sets its own value for a field keeps it.
 */
const SEED_CONFIG: Record<string, Record<string, unknown>> = {
  http_request: { url: SEED_URL },
  file_write: { path: '/tmp/seed.txt', content: 'seed' },
  file_read: { path: '/tmp/seed.txt' },
  file_list: { path: '/tmp' },
  file_delete: { path: '/tmp/seed.txt' },
  delete: { path: '/tmp' },
  web: { url: SEED_URL },
};

/**
 * A seed node as the write path receives it: `http_request` by default, and,
 * because the save gate checks a literal config against the schema its adapter
 * parses (#1480), a node of a type with required config carries it (`SEED_CONFIG`).
 */
function seedNode(n: SeedNode): SeedNode {
  const type = n.type ?? 'http_request';
  return { ...n, type, config: { ...SEED_CONFIG[type], ...n.config } };
}

/**
 * Mint ONE more version on an EXISTING pipeline, and return its id.
 *
 * Split out of `seedVersion` for the version-history spec (#903), which is the
 * first to need a pipeline carrying several versions. The defaults and the edge
 * id-minting live here so that every seeded version has one shape — a spec
 * hand-writing raw request bodies for its second and third versions would be
 * expressing the same doc two different ways in one file.
 */
export async function mintVersion(
  page: Page,
  pipelineId: string,
  doc: SeedDoc,
  // #904 — the CAS basis every version write now declares: the id of the
  // version this one is based on, or `null` for the pipeline's FIRST. Required
  // rather than defaulted, for the reason the field itself is: a seed that
  // chains versions has to state the chain, and one that guesses would be
  // asserting something about server state it has not checked.
  basedOnVersionId: string | null,
  label = pipelineId,
): Promise<string> {
  const minted = await page.request.post(
    `/api/pipelines/${encodeURIComponent(pipelineId)}/versions`,
    {
      data: {
        params: doc.params ?? [],
        outputs: doc.outputs ?? [],
        nodes: doc.nodes.map(seedNode),
        // `Edge.id` is required on the write path; a seed cares about the shape of
        // the graph, not about the ids, so one is minted from the edge itself —
        // stable across runs (no randomness), and unique for any doc a spec can
        // express, since `(from, to, on)` is the authoring key the canvas already
        // refuses duplicates on.
        edges: (doc.edges ?? []).map((e) => ({ id: `e_${e.from}_${e.to}_${e.on}`, ...e })),
        containers: doc.containers ?? [],
        // Only when stated, so every other seed's body is unchanged.
        ...(doc.variables === undefined ? {} : { variables: doc.variables }),
        ...(doc.description === undefined ? {} : { description: doc.description }),
        ...(doc.annotations === undefined ? {} : { annotations: doc.annotations }),
        basedOnVersionId,
      },
    },
  );
  expect(minted.status(), `minting version for '${label}': ${await minted.text()}`).toBe(201);
  const { id } = (await minted.json()) as { id: string };
  return id;
}

/**
 * Create a pipeline, mint one version holding `doc`, and open its canvas.
 *
 * Returns once React Flow has mounted, every seeded activity is on screen AND
 * the viewport has stopped moving. All three matter: `fitView` re-centres
 * asynchronously, so a rect read during it is a screen box that has already
 * moved; and a container's box is derived from its children's MEASURED sizes,
 * falling back to an assumed size for the one frame before React Flow has
 * measured them — so an early read is a first-frame box that is about to change.
 * The `draggable` class is React Flow's own signal that it has measured a node.
 */
export async function openSeededCanvas(page: Page, name: string, doc: SeedDoc): Promise<string> {
  const { pipelineId } = await seedVersion(page, name, doc);
  await openPipelineCanvas(page, pipelineId, doc);
  return pipelineId;
}

/** The open half of `openSeededCanvas`, for a pipeline a spec has already seeded. */
export async function openPipelineCanvas(
  page: Page,
  pipelineId: string,
  doc: SeedDoc,
): Promise<void> {
  await page.goto(`/#/author/pipelines/${encodeURIComponent(pipelineId)}`);
  await fluentRootReady(page);
  await page.locator('.react-flow__renderer').waitFor();
  for (const n of doc.nodes) {
    await expect(nodeById(page, n.id)).toHaveClass(/\bdraggable\b/);
  }
  await viewportSettled(page);
}

/**
 * One React Flow node, by its DOC id.
 *
 * By id and never by index — see `canvasGraph.ts`'s `NodeRef` for why a
 * positional lookup is wrong the moment a doc has containers in it.
 */
export function nodeById(page: Page, id: string): Locator {
  return page.locator(`.react-flow__node[data-id="${id}"]`);
}

/** A plain rect for one element, in screen coords. */
export interface ScreenRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** The rect of one doc element (activity node or container box), in screen coords. */
export function rectOf(page: Page, selector: string): Promise<ScreenRect> {
  return page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    };
  });
}

/**
 * Bind a manual trigger to `pipelineVersionId` and FIRE it. Returns the run id,
 * without waiting for anything.
 *
 * The CREATE half is `seedManualTrigger` above — split out for #1247, whose spec
 * needs two bound triggers it fires from the UI rather than through the API. The
 * split follows the same precedent as this function's own: one helper owns the
 * request body, so a spec that needs only part of the sequence does not restate it.
 *
 * Split out of `fireAndSettle` (#870) for the runs that DO NOT settle: a
 * pipeline parked on a timer or an inbound callback is a legitimate, indefinite
 * state, and the Monitor's job is to say so. A spec about a parked run cannot
 * use the settling helper — it would simply time out.
 */
export function seedManualTrigger(
  page: Page,
  pipelineVersionId: string,
  name = 'e2e manual',
): Promise<string> {
  return seedTrigger(page, pipelineVersionId, name);
}

/**
 * Creates a trigger through the API, bound to `pipelineVersionId` (`null` for an
 * unbound one): an enabled manual one unless `overrides` says otherwise (a mode,
 * `enabled: false`, a webhook's `secretRef`). Returns its id.
 */
export async function seedTrigger(
  page: Page,
  pipelineVersionId: string | null,
  name: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const trigger = await page.request.post('/api/triggers', {
    data: {
      name,
      pipelineVersionId,
      params: {},
      mode: 'manual',
      schedule: null,
      webhook: null,
      runWindows: null,
      concurrency: { policy: 'skip_if_running' },
      enabled: true,
      ...overrides,
    },
  });
  expect(trigger.status(), `creating trigger: ${await trigger.text()}`).toBe(201);
  const { id } = (await trigger.json()) as { id: string };
  return id;
}

export async function fireManualTrigger(
  page: Page,
  pipelineVersionId: string,
  name = 'e2e manual',
): Promise<string> {
  return fireTrigger(page, await seedManualTrigger(page, pipelineVersionId, name));
}

/**
 * Fire an EXISTING manual trigger and return the run it started — the second
 * half of `fireManualTrigger`, split out (#1481) for a trigger the spec did not
 * make, such as the demo pack's own.
 */
export async function fireTrigger(page: Page, triggerId: string): Promise<string> {
  const fired = await page.request.post(`/api/triggers/${encodeURIComponent(triggerId)}/fire`);
  expect(fired.status(), `firing trigger: ${await fired.text()}`).toBe(202);
  const { runId } = (await fired.json()) as { runId: string };
  expect(runId, 'a manual fire must start a run').toBeTruthy();
  return runId;
}

/**
 * Bind a manual trigger to `pipelineVersionId`, FIRE it, and wait for the run to
 * reach a terminal status. Returns the run id.
 *
 * This is the first e2e path that produces a real run, so it goes through the
 * public API exactly as an operator would: create → fire → poll. It polls the
 * run row rather than the event stream because the terminal fact it needs lives
 * on the row, and because a poll cannot miss a frame that arrived before the
 * subscription did.
 *
 * The pipeline it fires must be egress-free, or this waits on something a test
 * machine cannot do. TWO classes qualify:
 *  - the `control` activities — `fail`, `if`, `switch`, `filter` — which need no
 *    connection and make no network call;
 *  - an `agent_task` on an `agent_cli` connection whose `command` is a local
 *    binary (`/bin/echo`). `agent_cli` is credential-less by design, and the
 *    subprocess is an exec, not a socket. This class is strictly more useful for
 *    OBSERVABILITY specs: `cliSpendFact` mints a real `activity.metered` for any
 *    subprocess that ran, so a spend fact reaches the durable log with no
 *    provider (see `node-cost-and-tools.spec.ts`).
 *  - the ENGINE-RESOLVED park, `wait`. It leaves the process entirely (it is an
 *    alarm, not a call) and the engine itself resumes it, so nothing outside can
 *    be waited on. `${0}` settles immediately, which is what makes it the
 *    cheapest way to seed a SUCCEEDED run — the other two classes give a failure
 *    or need a connection (`node-duration.spec.ts`, `rerun-from-failed.spec.ts`).
 *    A long `seconds` parks and never settles, so `fireAndSettle` would time out
 *    on one — that is `fireManualTrigger`'s case (`run-status-vocabulary.spec.ts`).
 */
export async function fireAndSettle(
  page: Page,
  pipelineVersionId: string,
  name = 'e2e manual',
): Promise<string> {
  const runId = await fireManualTrigger(page, pipelineVersionId, name);
  await waitForRunToSettle(page, runId);
  return runId;
}

/**
 * Poll run `runId` until its ROW reaches a terminal status — `fireAndSettle`'s
 * second half, split out (#1481) for a run fired by a trigger that already
 * exists, such as the demo pack's own manual triggers.
 */
export async function waitForRunToSettle(
  page: Page,
  runId: string,
  timeout = 20_000,
): Promise<void> {
  // Hand-listed rather than read off `RunStatusSchema.options`: no e2e file
  // imports `@autonomy-studio/shared` (the specs drive the app through its HTTP
  // surface, as an operator does). The cost is that a NEW terminal status would
  // leave this poll waiting — which fails loudly on the timeout, naming the
  // status it was stuck in, rather than passing wrongly.
  const TERMINAL = ['success', 'failure', 'skipped', 'interrupted'];
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/runs/${encodeURIComponent(runId)}`);
        if (res.status() !== 200) return `http ${res.status()}`;
        const { status } = (await res.json()) as { status: string };
        // Collapsed to one word so a timeout message names the status it was
        // stuck in, rather than just "false".
        return TERMINAL.includes(status) ? 'terminal' : status;
      },
      { message: `run ${runId} never reached a terminal status`, timeout },
    )
    .toBe('terminal');
}

/**
 * Seed a run REFUSED at start, and return its id once its row reads
 * `interrupted`. A run-now override naming a param the pipeline does not
 * declare passes the fire endpoint (the binding is checked there; the override
 * is not) and is refused inside `startRun`, before any event is written. Shared
 * by the spec about that refusal's reason (#1367) and the Runs grid's cut
 * status pill (#1626), which needs an `interrupted` run of its own.
 */
export async function seedRefusedStartRun(page: Page, name: string): Promise<string> {
  const { pipelineVersionId } = await seedVersion(page, name, {
    /* Never dispatched: the start is refused before any node is reached. */
    nodes: [
      { id: 'stop', type: 'fail', config: { message: 'never reached' }, position: { x: 0, y: 0 } },
    ],
  });
  const triggerId = await seedManualTrigger(page, pipelineVersionId, name);
  const fired = await page.request.post(`/api/triggers/${encodeURIComponent(triggerId)}/fire`, {
    data: { params: { nope: 1 } },
  });
  expect(fired.status(), `firing trigger: ${await fired.text()}`).toBe(202);
  const { runId } = (await fired.json()) as { runId: string };
  await expect
    .poll(async () => {
      const res = await page.request.get(`/api/runs/${encodeURIComponent(runId)}`);
      return ((await res.json()) as { status: string }).status;
    })
    .toBe('interrupted');
  return runId;
}

/**
 * Two activities in a stage, joined by an edge, egress-free: a one-second
 * `wait` with a retry badge (a real, measured span) into a `fail` (a single
 * terminal event, so no span at all). Shared by `run-cards.spec.ts` (#1394 OR3)
 * and `canvas-nodes-design.spec.ts` (#1594 OR40 S6n).
 */
export const STAGED_WAIT_THEN_FAIL: SeedDoc = {
  nodes: [
    {
      id: 'hold',
      type: 'wait',
      config: { seconds: '${1}' },
      policy: { retry: 2 },
      position: { x: 0, y: 0 },
    },
    { id: 'stop', type: 'fail', config: { message: 'planned' }, position: { x: 300, y: 0 } },
  ],
  edges: [{ from: 'hold', to: 'stop', on: 'success' }],
  containers: [{ id: 'stg', kind: 'stage', children: ['hold', 'stop'] }],
};

/**
 * #1484 OR35 M2 — the run page's activity runs, read from the server's
 * projection of a REAL run: an If that takes `true` into a two-item ForEach,
 * and a Fail on the `false` branch that is therefore skipped. Then a Fail after
 * the ForEach, so the run ends failed with a reason on its row, and two waits
 * after that Fail, skipped because it failed. Shared by `activity-runs.spec.ts`
 * and `run-details-design.spec.ts` (#1594 OR40 S6o).
 */
export const IF_FOREACH_THEN_FAIL: SeedDoc = {
  nodes: [
    { id: 'pick', type: 'if', config: { condition: '${equals(1, 1)}' }, position: { x: 0, y: 0 } },
    { id: 'hold', type: 'wait', config: { seconds: '${1}' }, position: { x: 260, y: 0 } },
    { id: 'never', type: 'fail', config: { message: 'not taken' }, position: { x: 260, y: 200 } },
    { id: 'stop', type: 'fail', config: { message: 'planned stop' }, position: { x: 520, y: 0 } },
    { id: 'after1', type: 'wait', config: { seconds: '${1}' }, position: { x: 780, y: 0 } },
    { id: 'after2', type: 'wait', config: { seconds: '${1}' }, position: { x: 1040, y: 0 } },
  ],
  edges: [
    { from: 'pick', to: 'fe', on: 'branch', branch: 'true' },
    { from: 'pick', to: 'never', on: 'branch', branch: 'false' },
    { from: 'fe', to: 'stop', on: 'success' },
    { from: 'stop', to: 'after1', on: 'success' },
    { from: 'after1', to: 'after2', on: 'success' },
  ],
  containers: [
    {
      id: 'fe',
      kind: 'foreach',
      children: ['hold'],
      items: "${createArray('orders_a.csv', 'orders_b.csv')}",
    },
  ],
};

/**
 * #1694 OR42 — `seed` plus one saved Problems WARNING: an inactive If whose
 * branch edge can never fire (#1669). The Problems column opens only while it
 * lists something, so a spec that measures it, or checks it across a reload,
 * needs a doc that saves and still lists one.
 */
export function withAWarning(seed: SeedDoc): SeedDoc {
  return {
    ...seed,
    nodes: [
      ...seed.nodes,
      {
        id: 'warn_if',
        type: 'if',
        config: { condition: '${true}' },
        position: { x: 0, y: 400 },
        state: 'inactive',
      },
      { id: 'warn_wait', type: 'wait', config: { seconds: '${0}' }, position: { x: 300, y: 400 } },
    ],
    edges: [
      ...(seed.edges ?? []),
      { id: 'warn_e', from: 'warn_if', to: 'warn_wait', on: 'branch', branch: 'true' },
    ],
  };
}
