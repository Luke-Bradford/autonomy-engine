import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANNOTATION_MAX_CHARS, AnnotationSchema, MAX_ANNOTATIONS } from '@autonomy-studio/shared';
import { ApiError } from './client';
import {
  archiveConfirmMessage,
  archivePipeline,
  createPipeline,
  createPipelineVersion,
  deletePipeline,
  describeDeleteFailure,
  cloneProvenance,
  duplicatePipeline,
  newPipeline,
  getPipeline,
  getPipelineVersion,
  latestVersion,
  listAllPipelineVersions,
  listArchivedPipelines,
  listPipelines,
  listPipelineVersions,
  movePipelineToFolder,
  renamePipeline,
} from './pipelines';

const pipeline = {
  id: 'pl_1',
  resourceId: 'res_pl1',
  ownerId: 'local',
  name: 'My pipeline',
  concurrency: null,
  folder: null,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
};

const version = {
  id: 'plv_1',
  resourceId: 'res_plv1',
  pipelineId: 'pl_1',
  version: 3,
  params: [],
  outputs: [],
  nodes: [],
  edges: [],
  containers: [],
  variables: [],
  description: '',
  annotations: [],
  catalogVersion: 1,
  createdAt: 1,
  // #3 G6b — git provenance, `null` on a non-git version; the client parses
  // responses through `PipelineVersionSchema`, which fills these defaults.
  sourceCommit: null,
  sourceBranch: null,
  sourceFilePath: null,
  sourceBlobSha: null,
  authorId: null,
  changeNote: null,
};

/** #1410 OR19 — a version as `GET .../versions` lists it: no doc, its counts. */
function summaryOf<
  V extends Pick<
    typeof version,
    | 'id'
    | 'resourceId'
    | 'pipelineId'
    | 'version'
    | 'params'
    | 'createdAt'
    | 'nodes'
    | 'edges'
    | 'containers'
    | 'outputs'
    | 'authorId'
    | 'changeNote'
  >,
>(v: V) {
  return {
    id: v.id,
    resourceId: v.resourceId,
    pipelineId: v.pipelineId,
    version: v.version,
    params: v.params,
    createdAt: v.createdAt,
    nodeCount: v.nodes.length,
    edgeCount: v.edges.length,
    containerCount: v.containers.length,
    outputCount: v.outputs.length,
    authorId: v.authorId,
    changeNote: v.changeNote,
  };
}

/** One last page of `GET .../versions`. */
function pageOf<V extends Parameters<typeof summaryOf>[0]>(...vs: V[]) {
  return { items: vs.map(summaryOf), nextCursor: null };
}

function stubFetch(status: number, jsonBody: unknown) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(jsonBody),
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/**
 * A `fetch` that answers a SCRIPTED sequence of calls — `duplicatePipeline`
 * composes three requests, and asserting the composition means controlling each
 * hop independently. Anything past the script throws rather than silently
 * repeating the last answer, which would hide a lost or extra request.
 */
function stubFetchSequence(steps: readonly { status: number; body?: unknown }[]) {
  let call = 0;
  // Typed through `vi.fn<…>()` rather than by declaring parameters the body
  // never reads, so `mock.calls` is a real tuple and the accessors below need
  // no casts.
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(() => {
    const step = steps[call++];
    if (!step) throw new Error(`unexpected fetch call #${call}`);
    return Promise.resolve({
      ok: step.status >= 200 && step.status < 300,
      status: step.status,
      json: () => Promise.resolve(step.body),
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** The URL each scripted call was made against, in order. */
function urls(fetchMock: ReturnType<typeof stubFetchSequence>): string[] {
  return fetchMock.mock.calls.map(([url]) => url);
}

/** The `RequestInit` of the nth scripted call. */
function initOf(fetchMock: ReturnType<typeof stubFetchSequence>, index: number): RequestInit {
  return fetchMock.mock.calls[index]![1]!;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('pipelines API', () => {
  it('lists pipelines and hits GET /api/pipelines (paginated envelope, #534)', async () => {
    const fetchMock = stubFetch(200, { items: [pipeline], nextCursor: null });
    const out = await listPipelines();
    expect(out).toEqual([pipeline]);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/pipelines?limit=100');
  });

  /**
   * #1058 — the archive verb and the archived list, the two halves that make
   * retiring a pipeline reachable from the app at all.
   */
  describe('#1058 archive', () => {
    it('archives via POST /api/pipelines/:id/archive, encoding the id', async () => {
      const archived = { ...pipeline, archived: true };
      const fetchMock = stubFetch(200, archived);
      const out = await archivePipeline('pl/1');
      expect(out).toEqual(archived);
      expect(fetchMock.mock.calls[0]![0]).toBe('/api/pipelines/pl%2F1/archive');
      expect(fetchMock.mock.calls[0]![1]!.method).toBe('POST');
    });

    it('asks for the ARCHIVED set explicitly, and walks its pages', async () => {
      const gone = { ...pipeline, id: 'pl_gone', archived: true };
      const alsoGone = { ...pipeline, id: 'pl_gone_2', archived: true };
      const fetchMock = stubFetchSequence([
        { status: 200, body: { items: [gone], nextCursor: 'c1' } },
        { status: 200, body: { items: [alsoGone], nextCursor: null } },
      ]);

      expect(await listArchivedPipelines()).toEqual([gone, alsoGone]);
      // The filter must survive onto EVERY page, not just the first — a second
      // page that dropped it would silently splice the LIVE list into the
      // archived one.
      expect(urls(fetchMock)).toEqual([
        '/api/pipelines?archived=true&limit=100',
        '/api/pipelines?archived=true&limit=100&cursor=c1',
      ]);
    });

    it('names every consequence of archiving, the git one included', () => {
      const msg = archiveConfirmMessage('My pipeline');
      expect(msg).toContain('My pipeline');
      // Not a delete — the fact that makes archive the right answer to a 409.
      expect(msg).toMatch(/run history are KEPT/i);
      // The one a reader would otherwise assume wrongly, worded as the canvas
      // banner words it (`EditorNotices`), so the two cannot drift.
      expect(msg).toContain('triggers stay disabled');
      // #666 — the widest-blast-radius consequence: the next Commit deletes
      // the pipeline's file, and its triggers' files, from the branch.
      expect(msg).toMatch(/git/i);
      expect(msg).toMatch(/Commit will delete its file/);
    });
  });

  it('lists a pipeline’s version summaries, walking every page, and encodes the id', async () => {
    const second = { ...summaryOf(version), id: 'plv_2', version: 4 };
    const fetchMock = stubFetchSequence([
      { status: 200, body: { items: [summaryOf(version)], nextCursor: 'c1' } },
      { status: 200, body: { items: [second], nextCursor: null } },
    ]);
    await expect(listPipelineVersions('pl/1')).resolves.toEqual([summaryOf(version), second]);
    expect(urls(fetchMock)).toEqual([
      '/api/pipelines/pl%2F1/versions?limit=100',
      '/api/pipelines/pl%2F1/versions?limit=100&cursor=c1',
    ]);
  });

  it('#1507 — asks only for the versions after a number when given one', async () => {
    const fetchMock = stubFetch(200, pageOf(version));
    await listPipelineVersions('pl/1', undefined, 3);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/pipelines/pl%2F1/versions?after=3&limit=100');
  });

  it('#1410 — reads one version’s doc by number, or the head by `latest`', async () => {
    const fetchMock = stubFetch(200, version);
    await expect(getPipelineVersion('pl/1', 3)).resolves.toEqual(version);
    await getPipelineVersion('pl/1', 'latest');
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/api/pipelines/pl%2F1/versions/3',
      '/api/pipelines/pl%2F1/versions/latest',
    ]);
  });

  it('#1410 — reads every pipeline’s version summaries in ONE request, not one per pipeline', async () => {
    // Covered here rather than through a caller: both callers (the Triggers
    // page's binding dropdown and the canvas's call-node picker) mock this
    // function wholesale.
    const summary = (pipelineId: string, id: string, n: number) => ({
      id,
      pipelineId,
      version: n,
      params: [],
      createdAt: 1,
    });
    const items = [
      { pipeline: { id: 'pl_1', name: 'My pipeline' }, version: summary('pl_1', 'plv_1', 3) },
      { pipeline: { id: 'pl_2', name: 'Other' }, version: summary('pl_2', 'pv_2', 1) },
    ];
    const fetchMock = stubFetch(200, { items });

    await expect(listAllPipelineVersions()).resolves.toEqual(items);
    expect(urls(fetchMock)).toEqual(['/api/pipelines/version-summaries']);
  });

  it('rejects when the summaries fail to load — never a partial list (#425)', async () => {
    // A partial answer is the dangerous one: the call-node picker uses "is this
    // stored id a known version?" to decide whether a target is a literal or an
    // expression, so a silently short list would flip a good target into the
    // expression field.
    stubFetch(500, { error: 'boom' });
    await expect(listAllPipelineVersions()).rejects.toThrow();
  });

  it('validates versions through the shared schema — a bad row rejects', async () => {
    const bad: Record<string, unknown> = { ...summaryOf(version) };
    delete bad.version;
    stubFetch(200, { items: [bad], nextCursor: null });
    await expect(listPipelineVersions('pl_1')).rejects.toThrow();
  });

  it('createPipeline POSTs the write body and returns the parsed pipeline', async () => {
    const fetchMock = stubFetch(201, pipeline);
    const out = await createPipeline({ name: 'My pipeline' });
    expect(out).toEqual(pipeline);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/pipelines');
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe('POST');
    // The write schema's default makes the uncapped state explicit on create.
    expect(JSON.parse(init.body as string)).toEqual({
      name: 'My pipeline',
      concurrency: null,
      folder: null,
    });
  });

  it('deletePipeline DELETEs and resolves void on 204', async () => {
    const fetchMock = stubFetch(204, undefined);
    await expect(deletePipeline('pl/1')).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/pipelines/pl%2F1');
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('DELETE');
  });

  it('createPipelineVersion POSTs to the versions path and parses the result', async () => {
    const fetchMock = stubFetch(201, version);
    const out = await createPipelineVersion('pl/1', {
      params: [],
      outputs: [],
      containers: [],
      nodes: [],
      edges: [],
      basedOnVersionId: null,
    });
    expect(out).toEqual(version);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/pipelines/pl%2F1/versions');
    expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe('POST');
  });

  it('getPipeline GETs one pipeline by id and encodes it into the path', async () => {
    const fetchMock = stubFetch(200, pipeline);
    await expect(getPipeline('pl/1')).resolves.toEqual(pipeline);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/pipelines/pl%2F1');
  });

  it('renamePipeline PATCHes ONLY the name — a rename must not clear concurrency', async () => {
    const fetchMock = stubFetch(200, { ...pipeline, name: 'Renamed' });
    const out = await renamePipeline('pl/1', '  Renamed  ');
    expect(out.name).toBe('Renamed');
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/pipelines/pl%2F1');
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe('PATCH');
    // Exactly one key. The server's PATCH body is `.partial()`, so an absent
    // `concurrency` PRESERVES the cap while an explicit `null` would clear it.
    expect(JSON.parse(init.body as string)).toEqual({ name: 'Renamed' });
  });

  it('renamePipeline refuses an empty name before it reaches the network', async () => {
    const fetchMock = stubFetch(200, pipeline);
    await expect(renamePipeline('pl_1', '   ')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('#1380 movePipelineToFolder PATCHes ONLY the folder; blank means the top level', async () => {
    const fetchMock = stubFetch(200, { ...pipeline, folder: 'Ops' });
    const out = await movePipelineToFolder('pl/1', '  Ops ');
    expect(out.folder).toBe('Ops');
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/pipelines/pl%2F1');
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body as string)).toEqual({ folder: 'Ops' });

    await movePipelineToFolder('pl_1', '   ');
    expect(JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string)).toEqual({
      folder: null,
    });
  });

  it('#1380 movePipelineToFolder refuses a nested folder before it reaches the network', async () => {
    const fetchMock = stubFetch(200, pipeline);
    await expect(movePipelineToFolder('pl_1', 'a/b')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('latestVersion', () => {
    it('picks the highest version NUMBER, not the last element', () => {
      const v = (n: number) => ({ ...version, id: `plv_${n}`, version: n });
      expect(latestVersion([v(1), v(7), v(3)])?.version).toBe(7);
    });

    it('is null for a pipeline with no versions yet', () => {
      expect(latestVersion([])).toBeNull();
    });
  });

  describe('duplicatePipeline', () => {
    it('creates the copy, then copies the source’s LATEST version into it', async () => {
      const clone = { ...pipeline, id: 'pl_2', name: 'My pipeline (copy)' };
      const older = { ...version, id: 'plv_0', version: 1, catalogVersion: 4 };
      const fetchMock = stubFetchSequence([
        { status: 201, body: clone },
        { status: 200, body: pageOf(older, version) },
        { status: 200, body: version },
        { status: 201, body: { ...version, id: 'plv_2', pipelineId: 'pl_2', version: 1 } },
      ]);

      await expect(duplicatePipeline(pipeline, 'My pipeline (copy)')).resolves.toEqual(clone);
      // #1410 OR19 — the list is summaries, so the head's doc is read by number.
      expect(urls(fetchMock)).toEqual([
        '/api/pipelines',
        '/api/pipelines/pl_1/versions?limit=100',
        '/api/pipelines/pl_1/versions/3',
        '/api/pipelines/pl_2/versions',
      ]);
      const copied = JSON.parse(initOf(fetchMock, 3).body as string) as Record<string, unknown>;
      // A duplicate is a COPY, not a re-authoring: it carries the source's own
      // catalogVersion rather than being silently re-stamped with today's.
      expect(copied.catalogVersion).toBe(version.catalogVersion);
      expect(copied).toMatchObject({ params: [], outputs: [], nodes: [], edges: [] });
    });

    // #844 V1 — the copy is hand-listed, so a field it forgets is silently
    // defaulted away by the write schema: variables must ride along.
    // #1 F8a — hand-listed the same way, so the same risk.
    it('carries the source’s description and annotations onto the copy', async () => {
      const described = { ...version, description: 'Nightly load', annotations: ['prod'] };
      const fetchMock = stubFetchSequence([
        { status: 201, body: { ...pipeline, id: 'pl_2' } },
        { status: 200, body: pageOf(described) },
        { status: 200, body: described },
        { status: 201, body: { ...described, id: 'plv_2', pipelineId: 'pl_2', version: 1 } },
      ]);

      await duplicatePipeline(pipeline, 'Copy');

      const copied = JSON.parse(initOf(fetchMock, 3).body as string) as Record<string, unknown>;
      expect(copied.description).toBe('Nightly load');
      expect(copied.annotations).toEqual(['prod']);
    });

    it('carries the source’s declared variables onto the copy', async () => {
      const variables = [{ name: 'count', type: 'number', default: 0 }];
      const withVars = { ...version, variables };
      const fetchMock = stubFetchSequence([
        { status: 201, body: { ...pipeline, id: 'pl_2' } },
        { status: 200, body: pageOf(withVars) },
        { status: 200, body: withVars },
        { status: 201, body: { ...withVars, id: 'plv_2', pipelineId: 'pl_2', version: 1 } },
      ]);

      await duplicatePipeline(pipeline, 'Copy');

      const copied = JSON.parse(initOf(fetchMock, 3).body as string) as Record<string, unknown>;
      expect(copied.variables).toEqual(variables);
    });

    it('carries the source’s concurrency cap and folder onto the copy', async () => {
      const capped = { ...pipeline, concurrency: 3, folder: 'Nightly' };
      const fetchMock = stubFetchSequence([
        { status: 201, body: { ...capped, id: 'pl_2' } },
        { status: 200, body: pageOf() },
      ]);

      await duplicatePipeline(capped, 'Copy');

      // Letting the write schema's `.default(null)` stand would silently
      // UNCAP the copy — an absent fact manufactured as a benign default.
      expect(JSON.parse(initOf(fetchMock, 0).body as string)).toEqual({
        name: 'Copy',
        concurrency: 3,
        folder: 'Nightly',
      });
    });

    it('does NOT roll back when the create itself never produced a pipeline', async () => {
      // A 201 whose body fails `PipelineSchema` throws AFTER the server has
      // committed. Nothing is bound, so there is nothing to delete — and the
      // rollback must not fire on an undefined id.
      const fetchMock = stubFetchSequence([{ status: 201, body: { id: 'pl_2' } }]);

      await expect(duplicatePipeline(pipeline, 'Copy')).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('skips the version copy when the source has never been saved', async () => {
      const clone = { ...pipeline, id: 'pl_2' };
      const fetchMock = stubFetchSequence([
        { status: 201, body: clone },
        { status: 200, body: pageOf() },
      ]);

      await expect(duplicatePipeline(pipeline, 'Empty copy')).resolves.toEqual(clone);
      expect(urls(fetchMock)).toHaveLength(2);
    });

    it('ROLLS BACK the half-made copy when the version copy fails', async () => {
      const clone = { ...pipeline, id: 'pl_2' };
      const fetchMock = stubFetchSequence([
        { status: 201, body: clone },
        { status: 200, body: pageOf(version) },
        { status: 200, body: version },
        { status: 400, body: { error: 'bad_request', message: 'nodes: invalid' } },
        { status: 204 },
      ]);

      // The ORIGINAL failure surfaces — never a rollback error standing in for it.
      await expect(duplicatePipeline(pipeline, 'Copy')).rejects.toThrow(/nodes: invalid/);
      expect(urls(fetchMock)[4]).toBe('/api/pipelines/pl_2');
      expect(initOf(fetchMock, 4).method).toBe('DELETE');
    });

    it('still reports the original failure when the rollback ITSELF fails', async () => {
      const fetchMock = stubFetchSequence([
        { status: 201, body: { ...pipeline, id: 'pl_2' } },
        { status: 200, body: pageOf(version) },
        { status: 200, body: version },
        { status: 400, body: { error: 'bad_request', message: 'nodes: invalid' } },
        { status: 500, body: { error: 'internal', message: 'rollback exploded' } },
      ]);

      await expect(duplicatePipeline(pipeline, 'Copy')).rejects.toThrow(/nodes: invalid/);
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });
  });

  describe('duplicatePipeline from a chosen version (#1569 OR37 clone)', () => {
    it('copies THAT version by its number, reads no version list, and records where it came from', async () => {
      const v1 = {
        ...version,
        id: 'plv_v1',
        version: 1,
        catalogVersion: 2,
        description: 'first cut',
        annotations: ['prod'],
      };
      const clone = { ...pipeline, id: 'pl_2', name: 'Copy of v1' };
      const fetchMock = stubFetchSequence([
        { status: 201, body: clone },
        { status: 200, body: v1 },
        { status: 201, body: { ...v1, id: 'plv_2', pipelineId: 'pl_2' } },
      ]);

      await expect(duplicatePipeline(pipeline, 'Copy of v1', 1)).resolves.toEqual(clone);
      // No list of the source's versions, so a save in between cannot swap in
      // another: v1 is read by its number, and versions are immutable.
      expect(urls(fetchMock)).toEqual([
        '/api/pipelines',
        '/api/pipelines/pl_1/versions/1',
        '/api/pipelines/pl_2/versions',
      ]);
      const copied = JSON.parse(initOf(fetchMock, 2).body as string) as Record<string, unknown>;
      expect(copied).toMatchObject({
        catalogVersion: 2,
        description: 'first cut',
        annotations: ['prod', 'cloned from My pipeline v1'],
        basedOnVersionId: null,
      });
    });

    it('a plain Duplicate (latest) records no provenance', async () => {
      const fetchMock = stubFetchSequence([
        { status: 201, body: { ...pipeline, id: 'pl_2' } },
        { status: 200, body: pageOf({ ...version, annotations: ['prod'] }) },
        { status: 200, body: { ...version, annotations: ['prod'] } },
        { status: 201, body: { ...version, id: 'plv_2', pipelineId: 'pl_2', version: 1 } },
      ]);
      await duplicatePipeline(pipeline, 'Copy');
      const copied = JSON.parse(initOf(fetchMock, 3).body as string) as Record<string, unknown>;
      expect(copied.annotations).toEqual(['prod']);
    });

    it('rolls the copy back when the chosen version is refused', async () => {
      const fetchMock = stubFetchSequence([
        { status: 201, body: { ...pipeline, id: 'pl_2' } },
        { status: 200, body: version },
        { status: 400, body: { error: 'nodes: unknown activity type' } },
        { status: 204, body: null },
      ]);
      await expect(duplicatePipeline(pipeline, 'Copy', 3)).rejects.toThrow();
      expect(urls(fetchMock)).toEqual([
        '/api/pipelines',
        '/api/pipelines/pl_1/versions/3',
        '/api/pipelines/pl_2/versions',
        '/api/pipelines/pl_2',
      ]);
    });
  });

  describe('cloneProvenance', () => {
    it('names the source and the version', () => {
      expect(cloneProvenance([], 'Demo — 3', 1)).toEqual(['cloned from Demo — 3 v1']);
    });

    it('fits a long name inside the annotation bound, cut by code point', () => {
      // The emoji straddles the cut: a UTF-16 slice would leave half of it.
      const name = `${'x'.repeat(82)}😀${'y'.repeat(40)}`;
      const [out] = cloneProvenance([], name, 12);
      // 100 UTF-16 units is the schema's bound; the emoji would end at unit 101,
      // so it goes whole rather than leaving its high surrogate behind.
      expect(out).toBe(`cloned from ${'x'.repeat(82)}… v12`);
      expect(out!.length).toBeLessThanOrEqual(ANNOTATION_MAX_CHARS);
    });

    it('turns characters an annotation refuses into a single space', () => {
      expect(cloneProvenance([], ' Nightly\n\tload\u200b ', 2)).toEqual([
        'cloned from Nightly load v2',
      ]);
    });

    it('adds nothing the source already carries (ignoring case) or past the cap', () => {
      expect(cloneProvenance(['Cloned From A v1'], 'A', 1)).toEqual(['Cloned From A v1']);
      const full = Array.from({ length: MAX_ANNOTATIONS }, (_, i) => `t${String(i)}`);
      expect(cloneProvenance(full, 'A', 1)).toEqual(full);
    });

    it('every provenance it writes passes the write schema', () => {
      for (const name of ['A', ' x ', '\u2028', `${'é'.repeat(120)}`, 'Demo — 3']) {
        for (const a of cloneProvenance([], name, 7)) {
          expect(AnnotationSchema.safeParse(a).success).toBe(true);
        }
      }
    });
  });

  describe('newPipeline (#1569 OR37)', () => {
    it('writes only the pipeline when there is no description', async () => {
      const fetchMock = stubFetchSequence([{ status: 201, body: pipeline }]);
      await expect(newPipeline({ name: 'My pipeline', folder: null }, '')).resolves.toEqual(
        pipeline,
      );
      expect(urls(fetchMock)).toEqual(['/api/pipelines']);
    });

    it('a description of only spaces is no description', async () => {
      const fetchMock = stubFetchSequence([{ status: 201, body: pipeline }]);
      await newPipeline({ name: 'My pipeline', folder: null }, '  \n ');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('writes a first version — an empty graph carrying the description as typed', async () => {
      const fetchMock = stubFetchSequence([
        { status: 201, body: pipeline },
        { status: 201, body: { ...version, description: ' Nightly load' } },
      ]);
      await expect(
        newPipeline({ name: 'My pipeline', folder: null }, ' Nightly load'),
      ).resolves.toEqual(pipeline);
      expect(urls(fetchMock)).toEqual(['/api/pipelines', '/api/pipelines/pl_1/versions']);
      expect(JSON.parse(initOf(fetchMock, 1).body as string)).toMatchObject({
        description: ' Nightly load',
        nodes: [],
        edges: [],
        params: [],
        outputs: [],
        containers: [],
        variables: [],
        annotations: [],
        basedOnVersionId: null,
      });
    });

    it('ROLLS BACK the pipeline when its first version fails, and reports that failure', async () => {
      const fetchMock = stubFetchSequence([
        { status: 201, body: pipeline },
        { status: 400, body: { error: 'bad_request', message: 'description: too long' } },
        { status: 204 },
      ]);
      await expect(newPipeline({ name: 'My pipeline', folder: null }, 'x')).rejects.toThrow(
        /description: too long/,
      );
      expect(urls(fetchMock)[2]).toBe('/api/pipelines/pl_1');
      expect(initOf(fetchMock, 2).method).toBe('DELETE');
    });
  });

  describe('describeDeleteFailure', () => {
    it('explains the 409 refusal in terms the user can act on', () => {
      expect(describeDeleteFailure('Nightly', new ApiError(409, 'pipeline_has_runs'))).toMatch(
        /run history/,
      );
    });

    it('passes any other failure through with its message', () => {
      expect(describeDeleteFailure('Nightly', new Error('offline'))).toMatch(/offline/);
    });
  });
});
