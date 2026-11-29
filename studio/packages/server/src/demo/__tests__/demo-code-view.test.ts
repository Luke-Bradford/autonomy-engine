import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DemoSeedResponseSchema,
  parsePipelineCode,
  pipelineCodeText,
  type DemoSeedResponse,
} from '@autonomy-studio/shared';
import { buildTestAppWithContext } from '../../__tests__/build-test-app.js';
import { getPipelineVersion } from '../../repo/index.js';

/**
 * #1573 OR38 — every demo pipeline opened in the editor's Code view reads back
 * as the same document: the text the view prints parses to exactly the fields
 * it was printed from, positions included.
 */
describe('#1573 the demo pipelines round-trip through the Code view', () => {
  let app: FastifyInstance;
  let seeded: DemoSeedResponse;

  beforeAll(async () => {
    ({ app } = await buildTestAppWithContext({
      demoRoot: mkdtempSync(join(tmpdir(), 'studio-demo-code-')),
    }));
    const res = await app.inject({ method: 'POST', url: '/api/demo/seed' });
    expect(res.statusCode).toBe(201);
    seeded = DemoSeedResponseSchema.parse(res.json());
  });
  afterAll(async () => {
    await app.close();
  });

  it('prints and parses each of the five to an identical document', () => {
    expect(seeded.pipelines).toHaveLength(5);
    for (const p of seeded.pipelines) {
      const v = getPipelineVersion(app.db, p.versionId);
      if (v === null) throw new Error(`no version for ${p.name}`);
      const draft = {
        description: v.description,
        annotations: v.annotations,
        params: v.params,
        variables: v.variables,
        outputs: v.outputs,
        nodes: v.nodes,
        edges: v.edges,
        containers: v.containers,
      };
      const back = parsePipelineCode(pipelineCodeText(draft));
      expect(back.ok ? back.doc : back.issues, p.name).toEqual(draft);
    }
  });
});
