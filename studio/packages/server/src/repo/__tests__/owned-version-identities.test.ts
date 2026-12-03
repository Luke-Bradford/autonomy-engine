import { describe, expect, it, vi } from 'vitest';
import { CATALOG_VERSION, type NewPipelineVersion } from '@autonomy-studio/shared';
import { ownedVersionForms, serializeWorkspace } from '../../portability/workspace-serialize.js';
import { archivePipeline } from '../archive.js';
import {
  createPipelineVersion,
  listOwnedVersionIdentities,
  listVersionResourceIds,
} from '../pipeline-versions.js';
import { createPipeline } from '../pipelines.js';
import { freshDb } from './helpers.js';

function doc(pipelineId: string): NewPipelineVersion {
  return {
    pipelineId,
    params: [],
    outputs: [],
    nodes: [],
    edges: [],
    catalogVersion: CATALOG_VERSION,
  };
}

describe('listOwnedVersionIdentities (#1020)', () => {
  it('returns every saved version of every owned pipeline, archived included, never another owner or a Debug', () => {
    const { db } = freshDb();
    const a = createPipeline(db, { ownerId: 'local', name: 'A' });
    const b = createPipeline(db, { ownerId: 'local', name: 'B' });
    const other = createPipeline(db, { ownerId: 'someone-else', name: 'X' });
    const a1 = createPipelineVersion(db, doc(a.id));
    const a2 = createPipelineVersion(db, doc(a.id));
    const b1 = createPipelineVersion(db, doc(b.id));
    createPipelineVersion(db, doc(a.id), { debug: true });
    createPipelineVersion(db, doc(other.id));
    archivePipeline(db, b.id);

    const rows = listOwnedVersionIdentities(db, 'local');
    expect(rows.map((r) => r.versionId).sort()).toEqual([a1.id, a2.id, b1.id].sort());
    const row = rows.find((r) => r.versionId === b1.id);
    expect(row).toEqual({
      versionId: b1.id,
      versionResourceId: b1.resourceId,
      pipelineId: b.id,
      pipelineResourceId: b.resourceId,
    });
  });

  it('serves the owner-wide views from one query per call, not a walk per pipeline', () => {
    const { db, sqlite } = freshDb();
    const rids = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const p = createPipeline(db, { ownerId: 'local', name: `P${i}` });
      rids.add(createPipelineVersion(db, doc(p.id)).resourceId);
      createPipelineVersion(db, doc(p.id));
    }
    const prepare = vi.spyOn(sqlite, 'prepare');
    const versionStatements = () =>
      prepare.mock.calls.filter(([sql]) => /from\s+"?pipeline_versions"?/i.test(String(sql)))
        .length;

    expect(listVersionResourceIds(db, 'local').size).toBe(10);
    expect(versionStatements()).toBe(1);

    prepare.mockClear();
    const forms = ownedVersionForms(db, 'local', rids);
    expect(forms.size).toBe(5);
    // identity query + one load of the named rows; never one per pipeline.
    expect(versionStatements()).toBeLessThanOrEqual(2);

    prepare.mockClear();
    serializeWorkspace(db, 'local');
    // ref maps + archived set share ONE identity query; the only other reads
    // are the serialize's own latest-version lookup, one per live pipeline.
    expect(versionStatements()).toBeLessThanOrEqual(1 + 5);
  });
});
