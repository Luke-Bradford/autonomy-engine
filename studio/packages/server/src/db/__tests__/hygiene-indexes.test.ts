import type Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { RUN_SINCE_MS } from '@autonomy-studio/shared';
import { freshDb } from '../../repo/__tests__/helpers.js';
import { aggregateAiActivity } from '../../repo/ai-activity.js';
import { listRunSummariesPage, nextQueuedRunForTrigger } from '../../repo/runs.js';
import { listTriggers } from '../../repo/triggers.js';
import { makeRunActivityFold } from '../../run/activity-counts.js';
import { makeDocResolver } from '../../run/driver.js';

/**
 * #1410 OR19 — the indexes 0060 adds, proven by the query plans of the REAL
 * repo reads they serve rather than by their existence alone: an index the
 * planner does not pick buys nothing.
 *
 * Each read runs against a fresh, fully-migrated DB while every statement it
 * prepares is recorded with its bound parameters; the plan asserted is then
 * `EXPLAIN QUERY PLAN` of that exact SQL. A refactor that changes a query's
 * shape is re-measured here, not trusted to still fit its index.
 */

interface Captured {
  sql: string;
  params: unknown[];
}

/** Records every statement `sqlite` executes, with its parameters. A statement
 * method that returns the statement itself (`raw()`, `pluck()`) hands back the
 * recording proxy, so drizzle's `stmt.raw().all(...)` is recorded too. */
function recordStatements(sqlite: Database.Database): Captured[] {
  const seen: Captured[] = [];
  const prepare = sqlite.prepare.bind(sqlite);
  sqlite.prepare = ((source: string) => {
    const stmt = prepare(source);
    const proxy: object = new Proxy(stmt, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (prop === 'all' || prop === 'get' || prop === 'run' || prop === 'iterate') {
            seen.push({ sql: source, params: args });
          }
          const result: unknown = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result === target ? proxy : result;
        };
      },
    });
    return proxy;
  }) as typeof sqlite.prepare;
  return seen;
}

function planOf(sqlite: Database.Database, query: Captured): string {
  const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params) as Array<{
    detail: string;
  }>;
  return rows.map((row) => row.detail).join('\n');
}

function onlyQuery(seen: Captured[], match: (sql: string) => boolean): Captured {
  const hits = seen.filter((q) => match(q.sql));
  expect(hits, 'exactly one recorded statement matches').toHaveLength(1);
  return hits[0]!;
}

function indexNames(sqlite: Database.Database, table: string): string[] {
  return (sqlite.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

describe('#1410 0060 hygiene indexes', () => {
  it('migration 0060 creates every index', () => {
    const { sqlite } = freshDb();
    expect(indexNames(sqlite, 'run_events')).toContain('run_events_type_ts_idx');
    expect(indexNames(sqlite, 'runs')).toEqual(
      expect.arrayContaining(['runs_owner_started_idx', 'runs_trigger_status_queued_idx']),
    );
    expect(indexNames(sqlite, 'triggers')).toContain('triggers_owner_mode_idx');
    expect(indexNames(sqlite, 'webhook_deliveries')).toContain('webhook_deliveries_run_id_idx');
  });

  it('the AI activity aggregate reads run_events through (type, ts)', () => {
    const { sqlite, db } = freshDb();
    const seen = recordStatements(sqlite);
    const now = Date.now();
    aggregateAiActivity(db, {
      sinceMs: now - RUN_SINCE_MS['24h'],
      ownerId: 'local',
      nowMs: now,
      bucketMs: 60_000,
    });
    const metered = seen.filter((q) => q.sql.includes('"run_events"."type" = ?'));
    expect(metered.length).toBeGreaterThan(0);
    for (const query of metered) {
      expect(planOf(sqlite, query)).toMatch(/run_events USING INDEX run_events_type_ts_idx/);
    }
  });

  it('the owner-scoped runs list walks (owner_id, started_at, id) with no temp sort', () => {
    const { sqlite, db } = freshDb();
    const seen = recordStatements(sqlite);
    listRunSummariesPage(
      db,
      { ownerId: 'local' },
      { limit: 50 },
      makeRunActivityFold(makeDocResolver(db)),
    );
    const plan = planOf(
      sqlite,
      onlyQuery(seen, (sql) => /order by/i.test(sql) && sql.includes('limit ?')),
    );
    expect(plan).toMatch(/runs USING (COVERING )?INDEX runs_owner_started_idx/);
    expect(plan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/);
  });

  it('the admission queue picks its head through (trigger_id, status, queued_at)', () => {
    const { sqlite, db } = freshDb();
    const seen = recordStatements(sqlite);
    nextQueuedRunForTrigger(db, 'trig_1');
    const plan = planOf(
      sqlite,
      onlyQuery(seen, (sql) => sql.includes('"queued_at"') && /order by/i.test(sql)),
    );
    expect(plan).toMatch(/runs USING (COVERING )?INDEX runs_trigger_status_queued_idx/);
    expect(plan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/);
  });

  it("the events fan-out lists the owner's event triggers through (owner_id, mode)", () => {
    const { sqlite, db } = freshDb();
    const seen = recordStatements(sqlite);
    listTriggers(db, { ownerId: 'local', mode: 'event' });
    const plan = planOf(
      sqlite,
      onlyQuery(seen, (sql) => sql.includes('from "triggers"')),
    );
    expect(plan).toMatch(/triggers USING INDEX triggers_owner_mode_idx/);
  });

  it("the runs list's webhook arm finds a run's delivery by index, not by a scan", () => {
    const { sqlite, db } = freshDb();
    const seen = recordStatements(sqlite);
    listRunSummariesPage(
      db,
      { ownerId: 'local' },
      { limit: 50 },
      makeRunActivityFold(makeDocResolver(db)),
    );
    const plan = planOf(
      sqlite,
      onlyQuery(seen, (sql) => /order by/i.test(sql) && sql.includes('limit ?')),
    );
    expect(plan).toMatch(
      /webhook_deliveries USING (COVERING )?INDEX webhook_deliveries_run_id_idx/,
    );
    expect(plan).not.toMatch(/SCAN webhook_deliveries/);
  });
});
