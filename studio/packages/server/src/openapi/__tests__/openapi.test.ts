import type { FastifyInstance, HTTPMethods } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTestApp } from '../../__tests__/build-test-app.js';
import { API_OPERATIONS, API_TAGS } from '../operations.js';
import { openApiPath, type OpenApiDocument } from '../spec.js';

/** #1412 OR21 — the OpenAPI document at `/api/docs`, against a real app. */
describe('GET /api/docs', () => {
  let app: FastifyInstance;
  let spec: OpenApiDocument;

  beforeAll(async () => {
    app = await buildTestApp();
    const res = await app.inject('/api/docs');
    expect(res.statusCode).toBe(200);
    spec = res.json<OpenApiDocument>();
  });
  afterAll(() => app.close());

  const operations = () =>
    Object.entries(spec.paths).flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, op]) => ({
        path,
        method,
        op: op as { summary: string; tags: string[]; parameters?: { name: string; in: string }[] },
      })),
    );

  it('is an OpenAPI 3.1 document', () => {
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.info.title).toBe('Autonomy Studio API');
    expect(spec.info.version).not.toBe('');
  });

  it('documents every route the server registers, and no route it does not', () => {
    const undocumented = operations()
      .filter(({ op }) => op.summary === 'Undocumented')
      .map(({ method, path }) => `${method.toUpperCase()} ${path}`);
    expect(undocumented).toEqual([]);

    const keys = Object.keys(API_OPERATIONS);
    for (const key of keys) {
      const [method, url] = key.split(' ') as [HTTPMethods, string];
      expect(app.hasRoute({ method, url }), `${key} is not a registered route`).toBe(true);
      expect(
        spec.paths[openApiPath(url)]?.[method.toLowerCase()],
        `${key} is not in the document`,
      ).toBeDefined();
    }
    expect(operations()).toHaveLength(keys.length);
  });

  it('puts every operation under a known tag', () => {
    for (const { op } of operations()) expect(API_TAGS).toContain(op.tags[0]);
  });

  it('declares each path parameter', () => {
    for (const { path, op } of operations()) {
      const inPath = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      const declared = (op.parameters ?? []).filter((p) => p.in === 'path').map((p) => p.name);
      expect(declared, path).toEqual(inPath);
    }
  });

  it('resolves every $ref to a schema in the document', () => {
    const refs = [...JSON.stringify(spec).matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of new Set(refs)) {
      expect(ref, ref).toMatch(/^#\/components\/schemas\/[^/#]+$/);
      expect(spec.components.schemas[ref.split('/').at(-1)!], ref).toBeDefined();
    }
  });

  it('describes a request body and its query from the schemas the handler validates with', () => {
    const post = spec.paths['/api/secrets']!.post as {
      requestBody: { content: { 'application/json': { schema: { $ref: string } } } };
      responses: Record<string, unknown>;
    };
    const ref = post.requestBody.content['application/json'].schema.$ref;
    const body = spec.components.schemas[ref.split('/').at(-1)!] as { required: string[] };
    expect(body.required).toEqual(expect.arrayContaining(['name', 'secret']));
    expect(Object.keys(post.responses)).toEqual(['201', 'default']);

    const list = spec.paths['/api/runs']!.get as { parameters: { name: string; in: string }[] };
    expect(list.parameters.map((p) => p.name)).toEqual(
      expect.arrayContaining(['limit', 'cursor', 'status']),
    );
  });
});
