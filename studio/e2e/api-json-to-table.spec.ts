import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { collectPageProblems, expectQuiet } from './support/console-guard';
import { STARTER_TEMPLATES } from '../packages/web/src/pages/pipeline/starterTemplates';
import {
  fireAndSettle,
  seedVersion,
  type SeedContainer,
  type SeedEdge,
  type SeedNode,
} from './support/seedDoc';
import { seedConnection, seedDataset } from './support/seedResources';

/**
 * #1451 (OR22) — the "Fetch JSON from an API into a table" starter template,
 * built FROM the template the empty canvas offers and bound the way an operator
 * binds it: the URL and an HTTP connection on Web, then a store pair, the sink
 * dataset and a mapping on Copy. The run is the proof that the response body
 * reaches the table through Inline rows; a template edit that breaks the
 * `${nodes.call.output.body}` wiring fails here.
 *
 * EGRESS-FREE: the API is a stub on 127.0.0.1, as in `web.spec.ts`.
 */
const RECORDS = [
  { id: 1, name: 'Ada' },
  { id: 2, name: 'Grace' },
  { id: 3, name: 'Edsger' },
];

let stub: Server;
let stubUrl: string;

test.beforeAll(async () => {
  stub = createServer((req, res) => {
    if (req.url === '/people') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(RECORDS));
    } else {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"no such path"}');
    }
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise((resolve) => stub.close(resolve));
});

test('#1451 — the API template copies a JSON response into a table', async ({ page }) => {
  const problems = collectPageProblems(page);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'e2e-1451-')));
  try {
    const dbPath = join(root, 'warehouse.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE people (id INTEGER, name TEXT)');
    db.close();

    const tag = '#1451';
    const http = await seedConnection(page, {
      name: `${tag} api`,
      kind: 'http',
      config: { baseUrl: stubUrl },
    });
    const sqlite = await seedConnection(page, {
      name: `${tag} warehouse`,
      kind: 'sqlite',
      config: { roots: [root], path: dbPath, writable: true },
    });
    const sink = await seedDataset(page, {
      name: `${tag} people table`,
      kind: 'table',
      connectionId: sqlite,
      config: { table: 'people' },
      columns: [
        { name: 'id', type: 'integer', nullable: true },
        { name: 'name', type: 'string', nullable: true },
      ],
    });

    const template = STARTER_TEMPLATES.find((t) => t.id === 'api-json-to-table')!;
    const bindings: Record<string, Partial<SeedNode>> = {
      call: { connectionId: http, config: { url: '/people' } },
      load: {
        connectionIds: { source: sqlite, sink: sqlite },
        datasetIds: { sink },
        config: {
          mapping: [
            { source: 'id', sink: 'id', type: 'integer' },
            { source: 'name', sink: 'name', type: 'string' },
          ],
          mode: 'append',
        },
      },
    };
    const { pipelineVersionId } = await seedVersion(page, `${tag} api to table`, {
      nodes: template.nodes.map((n): SeedNode => ({
        id: n.id,
        type: n.type,
        position: n.position,
        ...(n.inlineDatasets === undefined ? {} : { inlineDatasets: n.inlineDatasets }),
        ...bindings[n.id],
        config: { ...n.config, ...bindings[n.id]?.config },
      })),
      edges: template.edges.map((e): SeedEdge => ({ ...e })),
      containers: template.containers.map((c): SeedContainer => ({ ...c })),
    });

    const runId = await fireAndSettle(page, pipelineVersionId, `${tag} run`);
    const run = await (await page.request.get(`/api/runs/${encodeURIComponent(runId)}`)).json();
    expect(run.status, `run: ${JSON.stringify(run)}`).toBe('success');
    const back = new DatabaseSync(dbPath, { readOnly: true });
    expect(back.prepare('SELECT id, name FROM people ORDER BY id').all()).toEqual(RECORDS);
    back.close();

    await expectQuiet(page, problems);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
