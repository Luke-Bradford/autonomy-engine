import { and, desc, eq, inArray, isNull, lte, ne, or, type SQL } from 'drizzle-orm';
import {
  AlertChannelSchema,
  AlertDeliverySchema,
  AlertDeliveryViewSchema,
  AlertRuleSchema,
  type AlertChannel,
  type AlertDelivery,
  type AlertDeliveryStatus,
  type AlertDeliveryView,
  type AlertEvent,
  type AlertRule,
  type Paginated,
  type RunStatus,
} from '@autonomy-studio/shared';
import {
  alertChannels,
  alertDeliveries,
  alertRules,
  pipelineVersions,
  pipelines,
  runs,
} from '../db/schema.js';
import { newId } from './ids.js';
import { beforeCursor, pageOrderDesc, toPage, type PageArgs } from './pagination.js';
import type { Db } from './types.js';

/**
 * #1402 OR11 — the alerts store: channels, rules and the delivery log. Shape
 * only; the write rules (a rule's channel and pipeline belong to its owner, a
 * channel's secret exists) are the route's.
 */

export type NewAlertChannel = Omit<AlertChannel, 'id' | 'createdAt' | 'updatedAt'>;
export type NewAlertRule = Omit<AlertRule, 'id' | 'createdAt' | 'updatedAt'>;

export function createAlertChannel(db: Db, input: NewAlertChannel): AlertChannel {
  const now = Date.now();
  const row = AlertChannelSchema.parse({
    ...input,
    id: newId('ach'),
    createdAt: now,
    updatedAt: now,
  });
  db.insert(alertChannels).values(row).run();
  return row;
}

export function getAlertChannel(db: Db, id: string): AlertChannel | null {
  const row = db.select().from(alertChannels).where(eq(alertChannels.id, id)).get();
  return row ? AlertChannelSchema.parse(row) : null;
}

export function listAlertChannels(db: Db, ownerId: string): AlertChannel[] {
  return db
    .select()
    .from(alertChannels)
    .where(eq(alertChannels.ownerId, ownerId))
    .orderBy(alertChannels.createdAt, alertChannels.id)
    .all()
    .map((row) => AlertChannelSchema.parse(row));
}

export function updateAlertChannel(
  db: Db,
  id: string,
  patch: Partial<Pick<AlertChannel, 'name' | 'config' | 'secretName'>>,
): AlertChannel | null {
  const existing = getAlertChannel(db, id);
  if (!existing) return null;
  const updated = AlertChannelSchema.parse({ ...existing, ...patch, updatedAt: Date.now() });
  db.update(alertChannels).set(updated).where(eq(alertChannels.id, id)).run();
  return updated;
}

/** A channel a rule still names is refused by the FK (RESTRICT → 409). */
export function deleteAlertChannel(db: Db, id: string): boolean {
  return db.delete(alertChannels).where(eq(alertChannels.id, id)).run().changes > 0;
}

export function createAlertRule(db: Db, input: NewAlertRule): AlertRule {
  const now = Date.now();
  const row = AlertRuleSchema.parse({ ...input, id: newId('arl'), createdAt: now, updatedAt: now });
  db.insert(alertRules).values(row).run();
  return row;
}

export function getAlertRule(db: Db, id: string): AlertRule | null {
  const row = db.select().from(alertRules).where(eq(alertRules.id, id)).get();
  return row ? AlertRuleSchema.parse(row) : null;
}

export function listAlertRules(db: Db, ownerId: string): AlertRule[] {
  return db
    .select()
    .from(alertRules)
    .where(eq(alertRules.ownerId, ownerId))
    .orderBy(alertRules.createdAt, alertRules.id)
    .all()
    .map((row) => AlertRuleSchema.parse(row));
}

export function updateAlertRule(
  db: Db,
  id: string,
  patch: Partial<Omit<AlertRule, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>>,
): AlertRule | null {
  const existing = getAlertRule(db, id);
  if (!existing) return null;
  const updated = AlertRuleSchema.parse({ ...existing, ...patch, updatedAt: Date.now() });
  db.update(alertRules).set(updated).where(eq(alertRules.id, id)).run();
  return updated;
}

export function deleteAlertRule(db: Db, id: string): boolean {
  return db.delete(alertRules).where(eq(alertRules.id, id)).run().changes > 0;
}

/**
 * The enabled rules for `event` that cover a run of `pipelineId` owned by
 * `ownerId`: the pipeline's own rules and the workspace-wide ones.
 */
export function matchingAlertRules(
  db: Db,
  ownerId: string,
  pipelineId: string,
  event: AlertEvent,
): AlertRule[] {
  return db
    .select()
    .from(alertRules)
    .where(
      and(
        eq(alertRules.ownerId, ownerId),
        eq(alertRules.on, event),
        eq(alertRules.enabled, true),
        or(isNull(alertRules.pipelineId), eq(alertRules.pipelineId, pipelineId)),
      ),
    )
    .all()
    .map((row) => AlertRuleSchema.parse(row));
}

/** Every enabled `long_running` rule, for the sweep. */
export function enabledLongRunningRules(db: Db): AlertRule[] {
  return db
    .select()
    .from(alertRules)
    .where(and(eq(alertRules.on, 'long_running'), eq(alertRules.enabled, true)))
    .all()
    .map((row) => AlertRuleSchema.parse(row));
}

/** What the alert sender needs to know about a run. */
export interface AlertRunFacts {
  id: string;
  ownerId: string | null;
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  pipelineId: string;
  pipelineName: string;
  debug: boolean;
}

const runFactsColumns = {
  id: runs.id,
  ownerId: runs.ownerId,
  status: runs.status,
  startedAt: runs.startedAt,
  finishedAt: runs.finishedAt,
  pipelineId: pipelines.id,
  pipelineName: pipelines.name,
  debug: pipelineVersions.debug,
};

function runFactsQuery(db: Db, where: SQL | undefined): AlertRunFacts[] {
  return db
    .select(runFactsColumns)
    .from(runs)
    .innerJoin(pipelineVersions, eq(runs.pipelineVersionId, pipelineVersions.id))
    .innerJoin(pipelines, eq(pipelineVersions.pipelineId, pipelines.id))
    .where(where)
    .all();
}

export function getAlertRunFacts(db: Db, runId: string): AlertRunFacts | null {
  return runFactsQuery(db, eq(runs.id, runId))[0] ?? null;
}

/** The run statuses that count as "failed" for an alert. */
export const ALERT_FAILED_RUN_STATUSES: readonly RunStatus[] = ['failure', 'interrupted'];

/**
 * The status of the pipeline's finished run before `run`: the latest run of
 * any of its non-debug versions that ended in success or failure, other than
 * `run` itself, finished no later than it. `null` when there is none.
 */
export function previousFinishedRunStatus(db: Db, run: AlertRunFacts): RunStatus | null {
  const row = db
    .select({ status: runs.status })
    .from(runs)
    .innerJoin(pipelineVersions, eq(runs.pipelineVersionId, pipelineVersions.id))
    .where(
      and(
        eq(pipelineVersions.pipelineId, run.pipelineId),
        eq(pipelineVersions.debug, false),
        ne(runs.id, run.id),
        inArray(runs.status, ['success', ...ALERT_FAILED_RUN_STATUSES]),
        lte(runs.finishedAt, run.finishedAt ?? Number.MAX_SAFE_INTEGER),
      ),
    )
    .orderBy(desc(runs.finishedAt), desc(runs.id))
    .get();
  return row?.status ?? null;
}

/**
 * The still-going, non-debug runs a `long_running` rule covers that started at
 * or before `startedBefore`.
 */
export function longRunningRuns(db: Db, rule: AlertRule, startedBefore: number): AlertRunFacts[] {
  return runFactsQuery(
    db,
    and(
      eq(runs.ownerId, rule.ownerId),
      inArray(runs.status, ['running', 'waiting']),
      lte(runs.startedAt, startedBefore),
      eq(pipelineVersions.debug, false),
      rule.pipelineId === null ? undefined : eq(pipelines.id, rule.pipelineId),
    ),
  );
}

/**
 * Claims the one delivery of `rule` for `runId`, `pending`. `null` when the
 * rule already has one for that run: the unique `(rule_id, run_id)` index makes
 * this the at-most-once gate, race-free.
 */
export function claimAlertDelivery(
  db: Db,
  input: { rule: AlertRule; channel: AlertChannel; runId: string; event: AlertEvent; now: number },
): AlertDelivery | null {
  const row = AlertDeliverySchema.parse({
    id: newId('adl'),
    ownerId: input.rule.ownerId,
    ruleId: input.rule.id,
    ruleName: input.rule.name,
    channelId: input.channel.id,
    channelName: input.channel.name,
    channelKind: input.channel.kind,
    runId: input.runId,
    event: input.event,
    status: 'pending',
    attempts: 0,
    lastError: null,
    createdAt: input.now,
    finishedAt: null,
  });
  const result = db.insert(alertDeliveries).values(row).onConflictDoNothing().run();
  return result.changes > 0 ? row : null;
}

export function finishAlertDelivery(
  db: Db,
  id: string,
  outcome: { status: AlertDeliveryStatus; attempts: number; lastError: string | null; now: number },
): void {
  db.update(alertDeliveries)
    .set({
      status: outcome.status,
      attempts: outcome.attempts,
      lastError: outcome.lastError,
      finishedAt: outcome.now,
    })
    .where(eq(alertDeliveries.id, id))
    .run();
}

/** The delivery log, newest first, with each run's pipeline. */
export function listAlertDeliveriesPage(
  db: Db,
  ownerId: string,
  args: PageArgs,
): Paginated<AlertDeliveryView> {
  const rows = db
    .select({
      delivery: alertDeliveries,
      pipelineId: pipelines.id,
      pipelineName: pipelines.name,
    })
    .from(alertDeliveries)
    .leftJoin(runs, eq(alertDeliveries.runId, runs.id))
    .leftJoin(pipelineVersions, eq(runs.pipelineVersionId, pipelineVersions.id))
    .leftJoin(pipelines, eq(pipelineVersions.pipelineId, pipelines.id))
    .where(
      and(
        eq(alertDeliveries.ownerId, ownerId),
        args.cursor
          ? beforeCursor(alertDeliveries.createdAt, alertDeliveries.id, args.cursor)
          : undefined,
      ),
    )
    .orderBy(...pageOrderDesc(alertDeliveries.createdAt, alertDeliveries.id))
    .limit(args.limit + 1)
    .all()
    .map((row) =>
      AlertDeliveryViewSchema.parse({
        ...row.delivery,
        pipelineId: row.pipelineId,
        pipelineName: row.pipelineName,
      }),
    );
  return toPage(rows, args.limit);
}
