import { describe, expect, it } from 'vitest';
import { CATALOG_VERSION, type VersionBinding } from '@autonomy-studio/shared';
import {
  createPipeline,
  createPipelineVersion,
  createTrigger,
  getTriggerByResourceId,
  updateTrigger,
} from '../../repo/index.js';
import { freshDb } from '../../repo/__tests__/helpers.js';
import { applyWorkspace } from '../workspace-apply.js';
import { parseWorkspaceFiles } from '../workspace-parse.js';
import { serializeWorkspace } from '../workspace-serialize.js';
import { exportTrigger } from '../export.js';

/**
 * #1483 — a trigger's version binding through git and export. `pin` is left out
 * of the file, so every trigger file committed before bindings existed stays
 * byte-identical; `latest`/`live` travel and come back.
 */
function seed(binding: VersionBinding) {
  const { db } = freshDb();
  const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
  const version = createPipelineVersion(db, {
    pipelineId: pipeline.id,
    params: [],
    outputs: [],
    nodes: [],
    edges: [],
    catalogVersion: CATALOG_VERSION,
  });
  const created = createTrigger(db, {
    ownerId: 'local',
    name: 'T',
    pipelineVersionId: version.id,
    params: {},
    mode: 'manual',
    schedule: null,
    recurrence: null,
    webhook: null,
    concurrency: { policy: 'queue' },
    runWindows: null,
    enabled: false,
  });
  const trigger = updateTrigger(db, created.id, { versionBinding: binding })!;
  return { db, trigger };
}

function triggerFile(db: ReturnType<typeof freshDb>['db']): Record<string, unknown> {
  const file = serializeWorkspace(db, 'local').find((f) => f.path.startsWith('triggers/'));
  if (file === undefined) throw new Error('no trigger file');
  return (JSON.parse(file.contents) as { data: Record<string, unknown> }).data;
}

describe('#1483 trigger version binding — portability', () => {
  it('a pin trigger file carries no versionBinding key (unchanged from before)', () => {
    const { db, trigger } = seed('pin');
    expect(triggerFile(db)).not.toHaveProperty('versionBinding');
    expect(exportTrigger(db, trigger.id, 'local').data).not.toHaveProperty('versionBinding');
  });

  it.each(['latest', 'live'] as const)('a %s trigger round-trips through git', (binding) => {
    const { db, trigger } = seed(binding);
    expect(triggerFile(db)).toMatchObject({ versionBinding: binding });
    expect(exportTrigger(db, trigger.id, 'local').data).toMatchObject({ versionBinding: binding });

    const tgt = freshDb().db;
    const result = applyWorkspace(
      tgt,
      'local',
      parseWorkspaceFiles(serializeWorkspace(db, 'local')),
      'sha1',
      'main',
    );
    expect(result.refused).toBe(false);
    expect(getTriggerByResourceId(tgt, 'local', trigger.resourceId)?.versionBinding).toBe(binding);

    // A second pull of the same files changes nothing: the content forms agree.
    const again = applyWorkspace(
      tgt,
      'local',
      parseWorkspaceFiles(serializeWorkspace(db, 'local')),
      'sha2',
      'main',
    );
    expect(again.applied.filter((a) => a.kind === 'trigger').map((a) => a.action)).toEqual([
      'unchanged',
    ]);
  });
});
