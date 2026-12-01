import { sql, type SQL } from 'drizzle-orm';
import {
  HOME_LIST_SIZE,
  HOME_RUN_WINDOW,
  RUN_SINCE_MS,
  RunStatusSchema,
  SUMMARY_FAILED_STATUSES,
  type HomeSummary,
  type RunStatus,
  type Trigger,
  type TriggerNextFire,
} from '@autonomy-studio/shared';
import { connections, pipelineVersions, pipelines, runs } from '../db/schema.js';
import { listTriggers } from './triggers.js';
import type { Db } from './types.js';

/** A bound `in (…)` list — values, never interpolated text. */
function boundList(values: readonly string[]): SQL {
  return sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );
}

/**
 * #1399 OR8 — the Home page's facts for one owner, in a fixed number of reads.
 *
 * Every read is owner-proved: runs on the run row (and, where a pipeline is
 * named, on the pipeline row too — authentication ≠ authorisation), pipelines,
 * connections and triggers on their own rows. Definitions are on
 * `HomeSummarySchema`.
 *
 * `nextFires` is injected, as `listPipelineSummaries`' is, so this repo module
 * does not import the scheduler.
 */
export function readHomeSummary(
  db: Db,
  ownerId: string,
  {
    now,
    nextFires,
  }: { now: number; nextFires: (triggers: readonly Trigger[]) => TriggerNextFire[] },
): HomeSummary {
  const windowStart = now - RUN_SINCE_MS[HOME_RUN_WINDOW];

  // The run list's own `since` axis: the owner's runs, every kind (Debug and
  // child runs included), started at or after the bound.
  const statusCounts = db.all<{ status: RunStatus; count: number }>(sql`
    select ${runs.status} as status, count(*) as count
      from ${runs}
     where ${runs.ownerId} = ${ownerId} and ${runs.startedAt} >= ${windowStart}
     group by ${runs.status}`);
  const countOf = new Map(statusCounts.map((r) => [r.status, r.count]));
  const byStatus = RunStatusSchema.options.flatMap((status) => {
    const count = countOf.get(status) ?? 0;
    return count > 0 ? [{ status, count }] : [];
  });

  // Each live pipeline's newest saved-version run; the ones that ended failed.
  const failing = db.all<{
    pipelineId: string;
    pipelineName: string;
    runId: string;
    status: RunStatus;
    startedAt: number;
  }>(sql`
    select pipelineId, pipelineName, runId, status, startedAt from (
      select ${pipelines.id} as pipelineId, ${pipelines.name} as pipelineName,
             ${runs.id} as runId, ${runs.status} as status, ${runs.startedAt} as startedAt,
             row_number() over (
               partition by ${pipelines.id}
               order by ${runs.startedAt} desc, ${runs.id} desc
             ) as rn
        from ${runs}
        join ${pipelineVersions} on ${pipelineVersions.id} = ${runs.pipelineVersionId}
        join ${pipelines} on ${pipelines.id} = ${pipelineVersions.pipelineId}
       where ${runs.ownerId} = ${ownerId}
         and ${pipelines.ownerId} = ${ownerId}
         and ${pipelines.archived} = 0
         and ${pipelineVersions.debug} = 0
    ) where rn = 1 and status in (${boundList(SUMMARY_FAILED_STATUSES)})
    order by startedAt desc, runId desc`);

  // The pipelines grid's "modified": the later of the row and its newest saved version.
  const recentPipelines = db.all<{ id: string; name: string; modifiedAt: number }>(sql`
    select id, name, modifiedAt from (
      select ${pipelines.id} as id, ${pipelines.name} as name,
             max(${pipelines.updatedAt},
                 coalesce((select max(pv.created_at) from ${pipelineVersions} pv
                            where pv.pipeline_id = ${pipelines.id} and pv.debug = 0),
                          ${pipelines.updatedAt})) as modifiedAt
        from ${pipelines}
       where ${pipelines.ownerId} = ${ownerId} and ${pipelines.archived} = 0
    )
    order by modifiedAt desc, id desc
    limit ${HOME_LIST_SIZE}`);

  const exists = (from: SQL) => db.get<{ found: number }>(sql`select exists(${from}) as found`);
  const hasConnection =
    exists(sql`select 1 from ${connections} where ${connections.ownerId} = ${ownerId}`)?.found ===
    1;
  const hasPipeline =
    exists(
      sql`select 1 from ${pipelines} where ${pipelines.ownerId} = ${ownerId} and ${pipelines.archived} = 0`,
    )?.found === 1;
  const hasRun = exists(sql`select 1 from ${runs} where ${runs.ownerId} = ${ownerId}`)?.found === 1;

  // The owner's triggers, their armed fires, and the live pipeline each one's
  // bound version belongs to.
  const ownerTriggers = listTriggers(db, { ownerId });
  const triggerOf = new Map(ownerTriggers.map((t) => [t.id, t]));
  const soonest = nextFires(ownerTriggers)
    .sort((a, b) => a.at - b.at || a.triggerId.localeCompare(b.triggerId))
    .slice(0, HOME_LIST_SIZE);
  const versionIds = [
    ...new Set(
      soonest.flatMap((f) => {
        const v = triggerOf.get(f.triggerId)?.pipelineVersionId;
        return v === undefined || v === null ? [] : [v];
      }),
    ),
  ];
  const pipelineOfVersion = new Map<string, { id: string; name: string }>();
  if (versionIds.length > 0) {
    for (const row of db.all<{ versionId: string; id: string; name: string }>(sql`
      select ${pipelineVersions.id} as versionId, ${pipelines.id} as id, ${pipelines.name} as name
        from ${pipelineVersions}
        join ${pipelines} on ${pipelines.id} = ${pipelineVersions.pipelineId}
       where ${pipelineVersions.id} in (${boundList(versionIds)})
         and ${pipelines.ownerId} = ${ownerId}
         and ${pipelines.archived} = 0`)) {
      pipelineOfVersion.set(row.versionId, { id: row.id, name: row.name });
    }
  }

  return {
    generatedAt: now,
    runs: {
      since: HOME_RUN_WINDOW,
      windowStart,
      total: byStatus.reduce((n, s) => n + s.count, 0),
      byStatus,
    },
    attention: { total: failing.length, items: failing.slice(0, HOME_LIST_SIZE) },
    nextFires: soonest.map((f) => {
      const t = triggerOf.get(f.triggerId);
      const versionId = t?.pipelineVersionId ?? null;
      const p = versionId === null ? undefined : pipelineOfVersion.get(versionId);
      return {
        triggerId: f.triggerId,
        triggerName: t?.name ?? '',
        at: f.at,
        pipelineId: p?.id ?? null,
        pipelineName: p?.name ?? null,
      };
    }),
    recentPipelines,
    setup: {
      connection: hasConnection,
      pipeline: hasPipeline,
      run: hasRun,
      trigger: ownerTriggers.length > 0,
    },
  };
}
