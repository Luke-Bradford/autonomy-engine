import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MAX_NAME_SEARCH_LENGTH } from '@autonomy-studio/shared';
import {
  createConnection,
  createDataset,
  createGlobalParam,
  createPipeline,
} from '../../repo/index.js';
import { buildTestApp } from '../../__tests__/build-test-app.js';

/**
 * #1410 OR19 — the owner-scoped lists a picker chooses from take `?q=`: a
 * case-insensitive "name contains" filter, applied on the server and still
 * keyset-paginated, so a picker can ask for the few rows that match rather
 * than walk every page of the list.
 */
describe('GET list ?q= name search', () => {
  let app: FastifyInstance;
  let storeId: string;

  type Page = { items: { name: string; ownerId?: string }[]; nextCursor: string | null };

  async function names(url: string): Promise<string[]> {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    return res
      .json<Page>()
      .items.map((i) => i.name)
      .sort();
  }

  beforeAll(async () => {
    app = await buildTestApp();
    for (const name of ['Sales daily', 'Nightly SALES', 'Inventory', '100% done', '1000 done']) {
      createPipeline(app.db, { ownerId: 'local', name });
    }
    createPipeline(app.db, { ownerId: 'someone-else', name: 'Sales elsewhere' });

    for (const name of ['Sales store', 'Archive', 'a_b store', 'axb store']) {
      const made = createConnection(app.db, {
        ownerId: 'local',
        name,
        kind: 'fs',
        config: { roots: ['/data'] },
        secretRef: null,
      });
      if (name === 'Sales store') storeId = made.id;
    }
    createConnection(app.db, {
      ownerId: 'someone-else',
      name: 'Sales foreign',
      kind: 'fs',
      config: { roots: ['/data'] },
      secretRef: null,
    });

    for (const name of ['Sales rows', 'Stock rows']) {
      createDataset(app.db, {
        ownerId: 'local',
        name,
        kind: 'table',
        connectionId: storeId,
        config: { table: 't' },
        columns: [{ name: 'id', type: 'string', nullable: false }],
      });
    }

    for (const name of ['sales_key', 'stock_key']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/secrets',
        payload: { name, secret: 'x' },
      });
      expect(res.statusCode).toBe(201);
    }

    for (const name of ['sales_region', 'stock_floor']) {
      createGlobalParam(app.db, {
        ownerId: 'local',
        name,
        type: 'string',
        value: 'x',
        description: '',
      });
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('pipelines: matches anywhere in the name, ignoring case, only the caller’s', async () => {
    expect(await names('/api/pipelines?q=sales')).toEqual(['Nightly SALES', 'Sales daily']);
  });

  it('connections, datasets, secrets and global params filter the same way', async () => {
    expect(await names('/api/connections?q=SALES')).toEqual(['Sales store']);
    expect(await names('/api/datasets?q=sales')).toEqual(['Sales rows']);
    expect(await names('/api/secrets?q=sales')).toEqual(['sales_key']);
    expect(await names('/api/global-params?q=sales')).toEqual(['sales_region']);
  });

  it('reads % and _ as plain characters, not LIKE wildcards', async () => {
    expect(await names(`/api/pipelines?q=${encodeURIComponent('0%')}`)).toEqual(['100% done']);
    expect(await names('/api/connections?q=a_b')).toEqual(['a_b store']);
  });

  it('a blank q is no filter, so a cleared search box lists everything', async () => {
    expect(await names('/api/datasets?q=')).toEqual(['Sales rows', 'Stock rows']);
    expect(await names('/api/datasets?q=%20%20')).toEqual(['Sales rows', 'Stock rows']);
  });

  it('pages a filtered list with the same cursor', async () => {
    const first = await app.inject({ method: 'GET', url: '/api/pipelines?q=sales&limit=1' });
    const page1 = first.json<Page>();
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).not.toBeNull();
    const second = await app.inject({
      method: 'GET',
      url: `/api/pipelines?q=sales&limit=1&cursor=${encodeURIComponent(page1.nextCursor ?? '')}`,
    });
    const page2 = second.json<Page>();
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    expect([page1.items[0]?.name, page2.items[0]?.name].sort()).toEqual([
      'Nightly SALES',
      'Sales daily',
    ]);
  });

  it('the API document lists q on each searchable list', async () => {
    const doc = (await app.inject('/api/docs')).json<{
      paths: Record<string, { get?: { parameters?: { name: string; in: string }[] } }>;
    }>();
    for (const path of [
      '/api/pipelines',
      '/api/connections',
      '/api/datasets',
      '/api/secrets',
      '/api/global-params',
    ]) {
      const params = doc.paths[path]?.get?.parameters ?? [];
      expect(params.some((p) => p.name === 'q' && p.in === 'query')).toBe(true);
    }
  });

  it('refuses a q longer than the bound with a 400', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/connections?q=${'x'.repeat(MAX_NAME_SEARCH_LENGTH + 1)}`,
    });
    expect(res.statusCode).toBe(400);
  });
});
