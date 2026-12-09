import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { eq } from 'drizzle-orm';
import { buildDedupeKey, HelloSchema, type Hello } from '@autonomy-studio/shared';
import { DEFAULT_DB_PATH, openDb } from './db/client.js';
import { appMeta } from './db/schema.js';
import { setFingerprintKey } from './util/hash.js';
import { masterKeyStatusOf, resolveMasterKey } from './secrets/secrets.js';
import { createSupervisor } from './workers/process-supervisor.js';
import { drainSettledWakeups, getWakeupByKey } from './repo/scheduled-wakeups.js';
import {
  DEFAULT_EXTERNAL_ACTIVITY_RETENTION_MS,
  drainExternalAgentActivity,
} from './repo/external-agent-activity.js';
import { drainWebhookDeliveries } from './repo/webhook-deliveries.js';
import { RETENTION_BATCH, RETENTION_MAX_BATCHES_PER_SWEEP } from './repo/retention.js';
import { reconcileOnBoot } from './run/reconcile.js';
import { createExecutor } from './run/executor.js';
import { createRunDrives } from './run/drives.js';
import { createChildRuns, subscribeChildReturns } from './run/child.js';
import { createRunLauncher } from './run/launcher.js';
import { createRunEventBus } from './run/event-bus.js';
import { createScheduler } from './scheduler/scheduler.js';
import { createTumblingService } from './scheduler/tumbling.js';
import { createStorageEventService } from './scheduler/storage-event.js';
import { createAdapterFolderLister } from './scheduler/storage-event-listing.js';
import { createAlarmClock, type AlarmClock } from './scheduler/alarms.js';
import { createRetryAlarmHandler } from './scheduler/retry-alarm.js';
import { createWaitAlarmHandler } from './scheduler/wait-alarm.js';
import { createRecheckAlarmHandler } from './scheduler/recheck-alarm.js';
import { createExternalWaitAlarmHandler } from './scheduler/external-wait-alarm.js';
import { createContainerTimeoutAlarmHandler } from './scheduler/container-timeout-alarm.js';
import { createScheduleTickHandler } from './scheduler/schedule-tick.js';
import { createLeaseService, LEASE_SWEEP_MS } from './scheduler/lease.js';
import { createConnectorRegistry } from './connectors/registry.js';
import { makeDocResolver } from './run/driver.js';
import { createExternalWaitCompleter } from './run/external-wait-service.js';
import { createReseedService } from './run/reseed.js';
import { cancelLiveChildren, createRunCanceller } from './run/cancel-service.js';
import { createRunCancels } from './run/cancel.js';
import { deriveExternalWaitToken } from './webhooks/external-wait-token.js';
import type { DocResolver, Executor, RetryAlarms } from './run/driver.js';
import {
  LOGGED_URL_REDACT_PATHS,
  censorLoggedUrl,
  redactingLogMethod,
} from './util/log-redaction.js';
import { registerAuthHook } from './auth/principal.js';
import { BusyError, registerErrorHandler } from './errors.js';
import { REQUEST_BODY_LIMIT_BYTES, REQUEST_TIMEOUT_MS, STORE_PROBE_RATE_LIMIT } from './limits.js';
import { createRateLimiter, type RateLimit } from './routes/rate-limit.js';
import { connectionsRoutes } from './routes/connections.js';
import { datasetsRoutes } from './routes/datasets.js';
import { secretsRoutes } from './routes/secrets.js';
import { globalParamsRoutes } from './routes/global-params.js';
import { workspaceSettingsRoutes } from './routes/workspace-settings.js';
import { pipelinesRoutes } from './routes/pipelines.js';
import { drainDebugVersions } from './repo/debug-versions.js';
import { drainRuns, MS_PER_DAY } from './repo/run-retention.js';
import { triggersRoutes } from './routes/triggers.js';
import { webhooksRoutes } from './routes/webhooks.js';
import { eventsRoutes } from './routes/events.js';
import { externalWaitRoutes } from './routes/external-wait.js';
import { runsRoutes } from './routes/runs.js';
import { runStreamRoutes } from './routes/run-stream.js';
import { importRoutes } from './routes/import.js';
import { workspaceGitRoutes } from './routes/workspace-git.js';
import { workspaceAuditRoutes } from './routes/workspace-audit.js';
import { homeRoutes } from './routes/home.js';
import { monitorRoutes } from './routes/monitor.js';
import { alertsRoutes } from './routes/alerts.js';
import { ALERT_SWEEP_MS, createAlertService } from './alerts/alert-service.js';
import { quotaRoutes } from './routes/quota.js';
import { settingsRoutes } from './routes/settings.js';
import { demoRoutes } from './routes/demo.js';
import { resolveDemoRoot } from './demo/demo-etl.js';
import { versionRoutes } from './routes/version.js';
import { updateRoutes, type UpdateRoutesOptions } from './routes/update.js';
import { backupRoutes } from './routes/backups.js';
import { docsRoutes } from './routes/docs.js';
import type { RegisteredRoute } from './openapi/spec.js';
import {
  applyStagedRestore,
  cancelRestore,
  createBackup,
  resolveBackupConfig,
} from './backup/backup.js';
import {
  createClaudeAccountQuotaReader,
  describeQuotaLogEvent,
  UNREADABLE_ACCOUNT_QUOTA_READER,
  DEFAULT_QUOTA_SAMPLE_INTERVAL_MS,
  type ClaudeAccountQuotaReader,
} from './quota/claude-quota.js';
import {
  startClaudeQuotaSampler,
  resolveQuotaSamplerEnabled,
  type QuotaSampler,
} from './quota/quota-sampler.js';
import {
  type CodexAccountQuotaReader,
  DISABLED_CODEX_QUOTA_READER,
  codexQuotaSourcePresent,
  createCodexAccountQuotaReader,
} from './quota/codex-quota.js';
import type { AccountQuotaReaders } from './quota/registry.js';
import { createLastKnownQuotaRecorder } from './quota/last-known.js';
import { registerStaticWeb } from './routes/static-web.js';
import type { GitProvider } from './git/provider.js';
import type { GitHostClient } from './git/github-host.js';
import { createLatestSource, type LatestFetch } from './integrations/latest.js';
import { defaultProbeExec, type ProbeExec } from './integrations/probe.js';
import { createIntegrationsService } from './integrations/service.js';
import { workspaceIntegrationsRoutes } from './routes/workspace-integrations.js';
import './context.js';

export function resolvePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 8080;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid PORT "${raw}" — must be an integer 1–65535`);
  }
  return n;
}

/**
 * #1600 OR41 C11c — the server's public base URL, which a Web *Wait for callback*
 * joins to its callback path to send an absolute `callBackUri`. Configuration,
 * not a decision: `AUTONOMY_PUBLIC_URL` overrides (an `http(s)` URL, a path
 * prefix allowed for a reverse proxy, no query or fragment; a trailing `/` is
 * dropped). Unset, it is the bind address — loopback by default, so only a
 * callback from this machine can reach it; a wildcard bind (`0.0.0.0`, `::`)
 * becomes `127.0.0.1`, since a wildcard is not an address anyone can call.
 * A malformed value throws at boot, like `PORT`.
 */
export function resolvePublicBaseUrl(raw: string | undefined, host: string, port: number): string {
  if (raw === undefined || raw.trim() === '') {
    const wildcard = host === '0.0.0.0' || host === '::' || host === '';
    const name = wildcard ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
    return `http://${name}:${port}`;
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid AUTONOMY_PUBLIC_URL "${raw}" — must be an absolute http(s) URL`);
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error(
      `Invalid AUTONOMY_PUBLIC_URL "${raw}" — must be an http(s) URL with no query or fragment`,
    );
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/**
 * Default retention floor for settled `scheduled_wakeups` rows (#464). 30 days is
 * orders of magnitude beyond every current alarm kind's re-arm window (see
 * `pruneSettledWakeups`'s safety argument), so a fired key is never freed while
 * it could still be legitimately re-armed — while keeping the table from growing
 * without bound (an always-on minute-trigger writes ~525k rows/year on its own).
 */
export const DEFAULT_WAKEUP_RETENTION_MS = 30 * MS_PER_DAY;

/**
 * Default retention floor for `webhook_deliveries` rows (#421). Also 30 days —
 * generous ON PURPOSE (see `pruneWebhookDeliveries`'s safety argument): far
 * beyond any real caller's `x-webhook-idempotency-key` retry window, so a key is
 * freed only long after any legitimate retry could arrive, while keeping the
 * append-per-delivery ledger from growing without bound.
 */
export const DEFAULT_WEBHOOK_RETENTION_MS = 30 * MS_PER_DAY;

/**
 * #1395 OR4 — how long a DEBUG version (the editor's unsaved draft) and its runs
 * are kept. Settled 2026-09-30 as configuration with this default: long enough
 * to come back to a debug run after a weekend, short enough that the throwaway
 * versions a day of debugging mints do not pile up. `DEBUG_RETENTION_DAYS`
 * overrides it; `0` keeps them forever. One instance is one workspace today (the
 * single `local` principal), so the instance setting IS the workspace setting.
 */
export const DEFAULT_DEBUG_RETENTION_MS = 7 * MS_PER_DAY;

/**
 * #1409 OR18 — how long a finished SAVED run (and its event log) is kept before
 * the run sweep may delete it. OFF by default (`0` = kept forever): runs are
 * audit history and stay "never swept" unless the operator opts in with
 * `RUN_RETENTION_DAYS` (FLIGHT, 2026-11-29). Age alone never takes a pipeline's
 * newest runs or its last failure — see `repo/run-retention.ts`.
 */
export const DEFAULT_RUN_RETENTION_MS = 0;

/** #1409 OR18 — each pipeline's newest N runs survive the run sweep whatever their age. `RUN_RETENTION_KEEP_PER_PIPELINE` overrides it; `0` (the default) = age alone decides. */
export const DEFAULT_RUN_RETENTION_KEEP_PER_PIPELINE = 0;

/*
 * #988's default retention floor is NOT restated here. It is derived from
 * `RUN_SINCE_MS['30d']` — the widest window `/api/monitor/ai-activity` can be
 * asked for — beside the table it prunes, and re-exported so this module's two
 * siblings above it still read as a set. A second literal with the same value
 * today is how a constant drifts from itself.
 */
export { DEFAULT_EXTERNAL_ACTIVITY_RETENTION_MS } from './repo/external-agent-activity.js';

/**
 * Resolve a `<NAME>_RETENTION_DAYS` env value → the retention window in ms.
 * Empty/undefined = `defaultMs`; `0` = retention DISABLED (never prune); any
 * other value must be a non-negative integer number of days. VALIDATED (not a
 * silent `Number()`) for the same reason `resolvePort` is: a typo that parsed to
 * `NaN` would flow into `before = now - NaN`, make the `< before` predicate
 * always false, and silently disable pruning — the bug persisting invisibly.
 * `envName` names the offending var in the error so a `WEBHOOK_RETENTION_DAYS`
 * typo does not report `WAKEUP_RETENTION_DAYS`.
 */
export function resolveRetentionMs(
  raw: string | undefined,
  opts: { envName: string; defaultMs: number },
): number {
  const days = resolveEnvInteger(raw, {
    envName: opts.envName,
    min: 0,
    defaultValue: null,
    expected: 'a non-negative integer number of days (0 disables retention)',
  });
  return days === null ? opts.defaultMs : days * MS_PER_DAY;
}

/**
 * The one validated integer-env read behind `resolveRetentionMs`,
 * `resolveRetentionCount` and `resolveGitFetchMaxAgeMs`. Empty, unset or
 * whitespace-only = `defaultValue` — `.trim()` so `Number('   ') === 0` cannot
 * silently become a zero. Anything else must be an integer `>= min`, or boot
 * fails naming the variable and what it `expected`.
 */
function resolveEnvInteger<D>(
  raw: string | undefined,
  opts: { envName: string; min: number; defaultValue: D; expected: string },
): number | D {
  if (raw === undefined || raw.trim() === '') return opts.defaultValue;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < opts.min) {
    throw new Error(`Invalid ${opts.envName} "${raw}" — must be ${opts.expected}`);
  }
  return n;
}

/**
 * #1409 — resolve `RUN_RETENTION_KEEP_PER_PIPELINE` → how many of each
 * pipeline's newest runs the run sweep never takes. `0` is valid (age alone
 * decides), unlike a batch count.
 */
export function resolveRetentionKeepPerPipeline(raw: string | undefined): number {
  return resolveEnvInteger(raw, {
    envName: 'RUN_RETENTION_KEEP_PER_PIPELINE',
    min: 0,
    defaultValue: DEFAULT_RUN_RETENTION_KEEP_PER_PIPELINE,
    expected: 'a non-negative integer (0 = age alone decides)',
  });
}

/** The retention sweeps, named in their errors and log lines. */
type RetentionSweepLabel = 'wakeup' | 'webhook' | 'externalActivity' | 'debug' | 'run';

/** #1476 OR28 — the default for `GIT_FETCH_MAX_AGE_SECONDS`, in ms. */
export const DEFAULT_GIT_FETCH_MAX_AGE_MS = 120_000;

/**
 * #1476 OR28 — resolve `GIT_FETCH_MAX_AGE_SECONDS` → ms: how stale the managed
 * checkout's fetch may be before the editor's git badge read fetches again.
 * `0` fetches on every read. Default 2 minutes: the badge is read on every open,
 * focus and save, and a fetch per focus is a network round trip to the remote
 * each time the operator switches windows.
 */
export function resolveGitFetchMaxAgeMs(raw: string | undefined): number {
  return (
    resolveEnvInteger(raw, {
      envName: 'GIT_FETCH_MAX_AGE_SECONDS',
      min: 0,
      defaultValue: DEFAULT_GIT_FETCH_MAX_AGE_MS / 1000,
      expected: 'a non-negative integer number of seconds (0 fetches on every read)',
    }) * 1000
  );
}

/** The `gitFetchMaxAgeMs` override wins over the env, and is held to the same floor. */
function resolveFetchMaxAgeOption(override: number | undefined): number {
  if (override === undefined) return resolveGitFetchMaxAgeMs(process.env.GIT_FETCH_MAX_AGE_SECONDS);
  if (!Number.isFinite(override) || override < 0) {
    throw new Error(`Invalid gitFetchMaxAgeMs ${override} — must be a finite number >= 0`);
  }
  return override;
}

/**
 * #559 — resolve a retention COUNT env value (rows-per-batch, or max-batches-per
 * -recurring-sweep) → a positive integer. Empty/undefined/whitespace = the given
 * `defaultValue` (the exported `RETENTION_BATCH`/`RETENTION_MAX_BATCHES_PER_SWEEP`
 * constants, which stay the single source of truth for the defaults).
 *
 * Validated exactly like `resolveRetentionMs`, with ONE deliberate difference: a
 * count must be `>= 1`, so `0` is INVALID here. `0` is NOT an "off" switch for a
 * count — disabling a sweep is `retentionMs`'s job (`0` = never prune). A count
 * below 1 is simply meaningless: a `maxBatches` of 0 prunes nothing every tick
 * (`drainByBatches` breaks before the first prune), and a `batch` of 0 would only
 * be silently clamped back to 1 (`Math.max(1, …)`). Reject rather than coerce, so
 * a typo surfaces at boot instead of degrading a sweep invisibly.
 */
export function resolveRetentionCount(
  raw: string | undefined,
  opts: { envName: string; defaultValue: number },
): number {
  return resolveEnvInteger(raw, { ...opts, min: 1, expected: 'a positive integer (>= 1)' });
}

const PORT = resolvePort(process.env.PORT);
// #409 P7 — bind loopback by DEFAULT (safe for local dev), but let a packaged
// image opt into `0.0.0.0` via `HOST` so `docker run -p 8080:8080` is reachable:
// a process bound to loopback inside the container netns is NOT reachable
// through Docker's published-port NAT. Binding non-loopback exposes an
// UNAUTHENTICATED app (single fixed `LOCAL_PRINCIPAL`) — the operator's
// deployment decision; see the Dockerfile/compose + the PR security section.
const HOST =
  process.env.HOST !== undefined && process.env.HOST !== '' ? process.env.HOST : '127.0.0.1';

/**
 * How often the alarm clock sweeps for due wakeups (#5 S1 / #1 F2c).
 *
 * This bounds how LATE an alarm can fire, not how precisely it fires: a retry
 * due at T is delivered somewhere in [T, T + this). One second is far below the
 * 30s floor `retryIntervalSeconds` enforces, so it is invisible against any
 * retry a doc can actually configure, while keeping the tick cheap — the scan is
 * one indexed query per kind, and `listParsedDueWakeups` returns nothing on an
 * idle system.
 */
const ALARM_TICK_MS = 1_000;

/**
 * How often the #464 retention sweep runs. Pure housekeeping (prune settled
 * `scheduled_wakeups` rows past the retention floor), not latency-sensitive —
 * hourly is ample against a 30-day floor. `unref`'d like the alarm timer so a
 * pending sweep never holds the process open at shutdown.
 */
const RETENTION_SWEEP_MS = 60 * 60 * 1000;

export interface BuildAppOptions {
  /** #1600 OR41 C11c — overrides `AUTONOMY_PUBLIC_URL`/the bind address as the base of a Web *Wait for callback*'s `callBackUri`. Call-time only, for test isolation. */
  publicBaseUrl?: string;
  /** Overrides `process.env.DB_PATH` / the built-in default. Call-time only — never a module-eval-time global. */
  dbPath?: string;
  /** Overrides `process.env.AUTONOMY_MASTER_KEY_FILE` for this app instance only; threaded through to `resolveMasterKey`. */
  masterKeyFile?: string;
  /** #1412 OR21 — read instead of `process.env` for the `AUTONOMY_BACKUP_*` settings. Call-time only, for test isolation. */
  backupEnv?: Record<string, string | undefined>;
  /** #1412 OR21 — overrides the scheduled-backup interval (ms; `0` = off). Call-time only, for tests that need it short. */
  backupIntervalMs?: number;
  /** #464 — overrides `WAKEUP_RETENTION_DAYS`/the 30-day default (ms). `0` disables the wakeup retention sweep. Call-time only, for test isolation + operator override. */
  wakeupRetentionMs?: number;
  /** #421 — overrides `WEBHOOK_RETENTION_DAYS`/the 30-day default (ms). `0` disables the webhook-deliveries retention sweep. Call-time only, for test isolation + operator override. */
  webhookRetentionMs?: number;
  /** #988 — overrides `EXTERNAL_ACTIVITY_RETENTION_DAYS`/the 30-day default (ms). `0` disables the reported-activity retention sweep. Call-time only, for test isolation + operator override. */
  externalActivityRetentionMs?: number;
  /** #1395 — overrides `DEBUG_RETENTION_DAYS`/the 7-day default (ms). `0` keeps debug versions and their runs forever. Call-time only, for test isolation + operator override. */
  debugRetentionMs?: number;
  /** #1409 — overrides `RUN_RETENTION_DAYS`/the default of `0` (ms). `0` keeps finished runs forever. Call-time only, for test isolation + operator override. */
  runRetentionMs?: number;
  /** #1409 — overrides `RUN_RETENTION_KEEP_PER_PIPELINE`/the default of 0: each pipeline's newest N runs are never swept. `0` = age alone decides. */
  runRetentionKeepPerPipeline?: number;
  /** #464/#421 — overrides the retention sweep interval (ms) for EVERY sweep; defaults to `RETENTION_SWEEP_MS`. Tests set it small (or disable a sweep via its `*RetentionMs: 0`) to avoid a real hour-long timer. */
  retentionSweepMs?: number;
  /** #559 — overrides `RETENTION_BATCH_ROWS`/`RETENTION_BATCH` (default 1000): rows per bounded DELETE batch, SHARED by every retention sweep. Must be a positive integer. Call-time only, for test isolation + operator override. */
  retentionBatch?: number;
  /** #559 — overrides `RETENTION_SWEEP_MAX_BATCHES`/`RETENTION_MAX_BATCHES_PER_SWEEP` (default 50): cap on batches a RECURRING sweep tick prunes (the boot sweep is always a full drain), SHARED by every sweep. Must be a positive integer. Call-time only, for test isolation + operator override. */
  retentionMaxBatchesPerSweep?: number;
  /** #3 G2 — where managed git checkouts live (`<root>/<ownerId>/repo`). Overrides `process.env.WORKSPACE_GIT_ROOT` / the `data/git` default. Call-time only, for test isolation. Everything under it is DERIVED state (always our own clone) — safe to wipe; a fetch re-clones. */
  workspaceGitRoot?: string;
  /** #1481 OR32 — where the demo ETL pack writes each owner's files (`<demoRoot>/<ownerId>`). Overrides `process.env.AUTONOMY_DEMO_ROOT`; default `<AUTONOMY_DATA_DIR>/demo`, else `demo/` beside the database. Call-time only, for test isolation + operator override. */
  demoRoot?: string;
  /**
   * #1418 OR25 — test seams for the Integrations page: the command runner its
   * version probes use, the latest-version URL (overrides
   * `STUDIO_INTEGRATIONS_LATEST_URL`; `null` is off, as when airgapped) and the
   * fetch that reads it. Left unset, the probes run the real commands.
   */
  /**
   * Test seam for the app-update API: the install layout (`null` = not a managed
   * install), the running build and the fetch that reads the release feed.
   * Unset, the layout resolves from `STUDIO_HOME` and the feed is GitHub's.
   */
  update?: UpdateRoutesOptions;
  integrations?: { exec?: ProbeExec; latestUrl?: string | null; fetchImpl?: LatestFetch };
  /**
   * #912 — test seam: the executor every drive in this app runs through (the run
   * launcher, the retry/wait alarms, rerun, the external-wait completer, the boot
   * reconciler). Defaults to the real connector-facing executor. A test hands it a
   * slow or release-on-demand one (`run/__tests__/stub-executor.ts`) so a run's
   * TIMING is observable end to end: with the production wiring a one-node run
   * settles within microtasks, so "answers before / after the downstream work"
   * cannot be told apart. Call-time only, for test isolation.
   */
  executor?: Executor;
  /** #3 G2 — test seam: a `GitProvider` override (e.g. a real `CliGitProvider` pointed at a missing binary to exercise the 503 path). Defaults to a real CLI provider. */
  workspaceGitProvider?: GitProvider;
  /** #3 G9b — the operator-env GitHub token for auto-opening PRs. Overrides `process.env.GH_TOKEN`/`GITHUB_TOKEN`. Call-time only, for test isolation (`process.env` is shared across concurrent test files). `null`/absent = no token → guided-manual PRs. */
  githubToken?: string | null;
  /** #3 G9b — test seam: a `GitHostClient` override (a fake fetch-backed client). Defaults to a real `GitHubHostClient` (Node global `fetch`). */
  workspaceGitHostClient?: GitHostClient;
  /** #1476 OR28 — overrides `GIT_FETCH_MAX_AGE_SECONDS`/the 2-minute default (ms). `0` fetches on every git badge read. Call-time only, for test isolation + operator override. */
  gitFetchMaxAgeMs?: number;
  /**
   * #409 P7 — directory of the built web bundle to serve the SPA from (same
   * server as the API). Overrides `process.env.WEB_ROOT`. Unlike `dbPath` /
   * `workspaceGitRoot` this has NO built-in filesystem default ON PURPOSE: with
   * nothing configured (dev — vite serves the web; tests — no build present)
   * the server keeps its plain JSON-404 behavior for every route. A packaged
   * image sets `WEB_ROOT` explicitly. Static serving is only wired up when this
   * points at a directory containing an `index.html`, so a misconfigured or
   * empty mount degrades to a clean 404 rather than a 500 on every navigation.
   */
  webRoot?: string;
  /**
   * #1402 OR11 — test seam: the waits between an alert's send attempts
   * (defaults to `ALERT_RETRY_DELAYS_MS`), so a test of a failing receiver
   * does not wait out the real backoff.
   */
  alertRetryDelaysMs?: readonly number[];
  /**
   * #440 (C1) — switches the account-quota surface (`GET /api/quota`) off.
   * Overrides `process.env.CLAUDE_QUOTA_ENABLED` ('0' disables). Defaults to
   * ENABLED, on purpose: the build loop's spend guard reads this figure, and a
   * surface that defaults to off would report "unknown" forever while looking
   * healthy — the exact disarmed-guard failure the endpoint exists to prevent.
   * Disabled means the host credential store is never touched and the reading
   * is always `null`. Call-time only, for test isolation + operator override.
   */
  claudeAccountQuotaEnabled?: boolean;
  /**
   * #440 (C1) — test seam: a reader override.
   *
   * TAKES PRECEDENCE over `claudeAccountQuotaEnabled`: an explicit reader is
   * used whichever way the flag is set. Left unset, the flag decides — the real
   * Keychain + provider reader when enabled, `UNREADABLE_ACCOUNT_QUOTA_READER`
   * when not. So a test that wants to exercise the DISABLED branch must pass
   * `claudeAccountQuotaReader: undefined` explicitly, because the shared test
   * app supplies a stub by default.
   */
  claudeAccountQuotaReader?: ClaudeAccountQuotaReader;
  /**
   * #765 — arms the background quota sampler, which keeps `GET /api/quota` warm
   * instead of polling the provider on the request path.
   *
   * Overrides `process.env.CLAUDE_QUOTA_SAMPLER` ('1' arms it). Defaults to OFF
   * — the OPPOSITE polarity to `claudeAccountQuotaEnabled`, and for the
   * mirror-image reason. That flag fails towards ARMED because a typo that
   * disarmed the spend guard is the worse outcome; this one fails towards
   * DORMANT because a typo that armed a SECOND standing poller against the one
   * measured-rate-limited upstream would breach #770's "exactly one process may
   * poll `/api/oauth/usage` directly" — the invariant C3 preserves by retiring
   * the prototype dashboard's sampler and arming this one in a single step.
   *
   * Unrecognised values THROW at boot rather than defaulting quietly. The
   * failure this prevents is specific: at C3, `CLAUDE_QUOTA_SAMPLER=true` would
   * mean the dashboard retired, this sampler unarmed, and ZERO pollers — with
   * nothing said about it.
   */
  claudeAccountQuotaSamplerEnabled?: boolean;
  /**
   * #765 — the sampler's cadence. Defaults to five reader TTLs; see
   * `DEFAULT_QUOTA_SAMPLE_INTERVAL_MS` for why (#1292). Call-time only (a test
   * wanting to observe several ticks without also driving every other timer in
   * the app passes something tiny).
   */
  claudeAccountQuotaSamplerIntervalMs?: number;
  /**
   * #990 — switches the codex half of the DISPLAY surface off.
   *
   * Overrides `process.env.CODEX_QUOTA_ENABLED` ('0' disables). Defaults ON,
   * the same polarity as `claudeAccountQuotaEnabled` but NOT for the same
   * reason — no spend guard reads codex, so nothing is disarmed by it being
   * off. It defaults on because the panel is the only place an operator can see
   * what a bound codex subscription is costing them, and a surface that
   * defaults to silent is one nobody discovers.
   *
   * Disabled reports `disabled` rather than omitting the key: the operator
   * turned it off, which is a fact worth showing, and is not the same as codex
   * being ABSENT from the host.
   */
  codexAccountQuotaEnabled?: boolean;
  /**
   * #990 — test seam: a codex reader override.
   *
   * THREE-VALUED, unlike its claude counterpart. `undefined` means "decide from
   * the flag and the host" (the production path); an explicit reader is used
   * whichever way the flag is set; and explicit `null` forces codex ABSENT,
   * which is the shared test app's default so that every existing test sees the
   * body it saw before #990 and no fixture had to be rewritten.
   */
  codexAccountQuotaReader?: CodexAccountQuotaReader | null;
  /**
   * #913 — test seam: a destination for the request/application log, so a test can
   * assert on what the logger actually WRITES (that a capability token carried in a
   * URL never reaches it). Left unset, the logger keeps writing to stdout at level
   * `info` exactly as `logger: true` did — this option changes no production
   * posture, it only makes the output observable.
   *
   * Typed STRUCTURALLY rather than as `pino.DestinationStream` on purpose: this
   * package declares `fastify`, not `pino`, so naming a pino type here would be a
   * phantom dependency on a transitive package. `write(msg)` is the entire surface
   * pino uses.
   */
  loggerStream?: { write(msg: string): void };
  /**
   * #1410 — the per-owner budget for routes that reach a store
   * (`STORE_PROBE_RATE_LIMIT` when absent). Overridden only by the connector
   * conformance harness, which drives every kind through every probe and
   * preview on one app and is a test of the connectors, not of the limit.
   */
  storeProbeRateLimit?: RateLimit;
}

export async function buildApp(opts?: BuildAppOptions) {
  const fastify = Fastify({
    // #913 — the logger is configured, not merely enabled, because a URL can carry
    // a secret: `POST /api/external-wait/:token` puts a live capability token in its
    // path. `redact` closes the `incoming request` line (URL as a `req.url` FIELD)
    // and `hooks.logMethod` closes Fastify's unmatched-route line (URL formatted
    // INTO a `msg` string, which no redact path can reach). Both delegate to the one
    // rule in `util/log-redaction.ts`. Everything else about this logger — stdout,
    // level `info` — is what `logger: true` gave.
    logger: {
      redact: { paths: LOGGED_URL_REDACT_PATHS, censor: censorLoggedUrl },
      hooks: { logMethod: redactingLogMethod },
      ...(opts?.loggerStream ? { stream: opts.loggerStream } : {}),
    },
    bodyLimit: REQUEST_BODY_LIMIT_BYTES,
    requestTimeout: REQUEST_TIMEOUT_MS,
  });
  const dbPath = opts?.dbPath ?? process.env.DB_PATH ?? DEFAULT_DB_PATH;

  // #1412 OR21 — backup settings are checked first, so a mistyped one stops
  // the boot before any timer is armed; then a restore staged from the API is
  // applied, before the database opens. A staged file that no longer checks
  // out is dropped and logged rather than keeping the server down.
  const backupSettings = resolveBackupConfig(opts?.backupEnv ?? process.env, dbPath);
  if (opts?.backupIntervalMs !== undefined) {
    if (!Number.isInteger(opts.backupIntervalMs) || opts.backupIntervalMs < 0) {
      throw new Error(
        `Invalid backupIntervalMs ${opts.backupIntervalMs} — must be an integer >= 0`,
      );
    }
    backupSettings.intervalMs = opts.backupIntervalMs;
  }
  try {
    const restored = applyStagedRestore(dbPath);
    if (restored) fastify.log.warn(restored, 'restored the database from a staged backup');
  } catch (err) {
    cancelRestore(dbPath);
    fastify.log.error({ err }, 'staged restore refused; starting on the current database');
  }

  // Resolve the secret-encryption master key ONCE per process, at boot,
  // fail-fast: `resolveMasterKey()` throws a clear error (never falls back
  // to plaintext) if it cannot resolve one, which rejects this promise and
  // must stop the server from ever accepting a request — see
  // `secrets/secrets.ts` for the resolution order (env -> key file ->
  // generate-with-warning) and the module's threat-model doc. When
  // `opts.masterKeyFile` is given (test isolation), it takes precedence over
  // the process-wide `AUTONOMY_MASTER_KEY_FILE` env var so concurrent app
  // instances in the same process never contend over one key file.
  const masterKeyEnv =
    opts?.masterKeyFile !== undefined
      ? { ...process.env, AUTONOMY_MASTER_KEY_FILE: opts.masterKeyFile }
      : process.env;
  const masterKeyResolution = await resolveMasterKey(masterKeyEnv);
  fastify.log.info({ masterKeySource: masterKeyResolution.source }, 'secret master key resolved');
  if (masterKeyResolution.warning) {
    fastify.log.warn(masterKeyResolution.warning);
  }

  const { db, sqlite } = openDb(dbPath);
  fastify.decorate('db', db);
  fastify.decorate('masterKey', masterKeyResolution.key);
  setFingerprintKey(masterKeyResolution.key);

  // One process supervisor PER app instance (not a module global), so this
  // app's graceful-shutdown reap tree-kills ONLY the `agent_cli` subprocesses
  // it spawned — never another app instance's (test isolation, multi-tenant).
  // It is injected into the connector registry below, where the `agent_cli`
  // adapter spawns through it; its `reapAllSupervised()` is wired into shutdown.
  const supervisor = createSupervisor();
  fastify.decorate('supervisor', supervisor);

  // P6 — the live-run-monitor event bus (per app instance, mirroring the
  // supervisor/launcher). The run driver publishes every appended `run_events`
  // envelope to it through the ONE append choke point; the run-events WebSocket
  // route subscribes per run. A subscriber that throws is isolated here (logged,
  // never re-thrown) so a broken tail can never disrupt the driver's pump.
  const runEventBus = createRunEventBus({
    onListenerError: (err, runId) =>
      fastify.log.error({ err, runId }, 'run-event subscriber threw'),
  });
  fastify.decorate('runEventBus', runEventBus);

  // #1402 OR11 — alerts: a finished run is checked from a bus tap; a run still
  // going past a rule's duration is found by the sweep timer armed below.
  const alertService = createAlertService({
    db,
    masterKey: masterKeyResolution.key,
    ...(opts?.alertRetryDelaysMs === undefined ? {} : { retryDelaysMs: opts.alertRetryDelaysMs }),
    log: fastify.log,
  });
  fastify.decorate('alerts', alertService);
  const unsubscribeAlerts = alertService.subscribe(runEventBus);

  // #440 (C1) — the account-quota reader. Per-app so two instances in one
  // process never share a TTL cache. LAZY: constructing it does no I/O, so an
  // install that neither calls `GET /api/quota` nor arms the #765 sampler below
  // never touches the credential store. Disabled resolves to a reader that
  // always reports UNREADABLE rather than to an absent decoration, so the route
  // stays uniform.
  // Only the exact string '0' disables; anything else (including `false`/`off`)
  // leaves it ENABLED. Deliberate, and the safe direction for this particular
  // flag: a typo that silently DISARMED the spend guard would be far worse than
  // one that leaves it armed. Documented as `0` in the README for that reason.
  const claudeAccountQuotaEnabled =
    opts?.claudeAccountQuotaEnabled ?? process.env.CLAUDE_QUOTA_ENABLED !== '0';
  const baseClaudeAccountQuota: ClaudeAccountQuotaReader =
    opts?.claudeAccountQuotaReader ??
    (claudeAccountQuotaEnabled
      ? createClaudeAccountQuotaReader({
          // TRANSITIONS only, never per read. Without this an UNREADABLE
          // reading is undiagnosable from outside the process: a missing
          // credential, a provider outage and a rate-limited account all
          // present as the same `null`, which is what produced #765's original
          // misdiagnosis.
          //
          // The level is no longer uniform, and the rule that decides it lives
          // in `describeQuotaLogEvent` so it is one testable definition rather
          // than a condition written inline here, where nothing covers it.
          // `warn` still means exactly what it meant: the spend guard is blind.
          // #1032's window events never are — they are derived from a reading
          // that WAS served — so they log at `info`, and what happened is read
          // off the event's `reason` rather than off its level. Every payload is
          // scalars only, no credential and no provider body, so all of them are
          // safe at any level.
          log: (event) => {
            const { level, msg } = describeQuotaLogEvent(event);
            fastify.log[level](event, msg);
          },
        })
      : UNREADABLE_ACCOUNT_QUOTA_READER);
  // #987 — everything in the app holds the WRAPPED reader, so both the request
  // path and the background sampler's ticks keep the display's last-known value
  // warm. The wrapper is transparent: it returns its inner reader's outcome
  // unchanged, so `GET /api/quota` and the spend guard behind it are unaffected,
  // and the reader still serves no last-good value after a failed read.
  //
  // NOT wrapped when the surface is switched off. The always-UNREADABLE reader
  // can never produce a reading, so it can never produce a last-known one
  // either — the wrapper there is provably inert indirection, and leaving it off
  // keeps the decoration IDENTITY-equal to that singleton, which is what pins
  // "disabled" apart from "enabled but on a host with no credential" (both
  // answer `null`, so the wiring is the only observable difference, and the
  // alternative — calling `read()` to tell them apart — is a real Keychain and
  // provider call from the unit suite). Same reasoning as the sampler's own
  // skip-the-disabled-reader branch below.
  const quotaLastKnownRecorder =
    baseClaudeAccountQuota === UNREADABLE_ACCOUNT_QUOTA_READER
      ? null
      : createLastKnownQuotaRecorder(baseClaudeAccountQuota);
  const claudeAccountQuota = quotaLastKnownRecorder?.reader ?? baseClaudeAccountQuota;
  fastify.decorate('claudeAccountQuota', claudeAccountQuota);
  // An arrow, not the bound method: Fastify rebinds `this` on a function-valued
  // decoration, which would detach it from the recorder's closure. Always
  // decorated (never absent) so the display route is uniform, exactly as
  // `claudeAccountQuota` itself is.
  fastify.decorate(
    'claudeAccountQuotaLastKnown',
    () => quotaLastKnownRecorder?.lastKnown() ?? null,
  );

  // #990 — codex. Three outcomes, and they are three different facts:
  //   an explicit override        -> use it (`null` forces ABSENT)
  //   switched off                -> a reader reporting `disabled`
  //   on, but no codex on the host-> `null`, i.e. the key is omitted entirely
  //
  // The host probe runs ONCE, at boot, because the route needs to know whether
  // to emit the key at all and re-probing per request would put a `stat` on
  // every panel refresh to detect something that changes when software is
  // installed. The cost is that a host which installs codex later needs a
  // restart before the panel shows it, which is noted in the README.
  //
  // No last-known recorder wraps this one: a codex reading already carries its
  // own `read_at` and is rendered aged, so retaining a previous one would be a
  // second staleness mechanism stacked on a value that already states its age.
  const codexAccountQuotaEnabled =
    opts?.codexAccountQuotaEnabled ?? process.env.CODEX_QUOTA_ENABLED !== '0';
  const codexAccountQuota: CodexAccountQuotaReader | null =
    opts?.codexAccountQuotaReader !== undefined
      ? opts.codexAccountQuotaReader
      : !codexAccountQuotaEnabled
        ? DISABLED_CODEX_QUOTA_READER
        : (await codexQuotaSourcePresent())
          ? createCodexAccountQuotaReader()
          : null;
  // #998 — the display registry, built once. Claude's entry is the SAME reader
  // the guard route and the sampler use (recorder-wrapped), so the surfaces
  // cannot disagree; the guard and recorder wiring above stays claude-only.
  fastify.decorate('accountQuotaReaders', {
    claude: claudeAccountQuota,
    codex: codexAccountQuota,
  } satisfies AccountQuotaReaders);

  // #765 — the sampler's flag + cadence are resolved and VALIDATED here, before
  // any timer anywhere in this function is armed, so a mistyped value can only
  // ever fail boot cleanly. The sampler itself is armed at the very end (see
  // `quotaSampler` below) — later than the retention sweeps, because this is the
  // one timer that reaches an EXTERNAL rate-limited provider, and a boot that
  // threw between arming and returning would leave it polling forever with no
  // `app.close()` ever coming to stop it.
  //
  // `'1'` arms, `'0'`/empty/unset is dormant, ANYTHING ELSE THROWS — see
  // `resolveQuotaSamplerEnabled` for why silence is the wrong default here.
  const claudeAccountQuotaSamplerEnabled = resolveQuotaSamplerEnabled(
    opts?.claudeAccountQuotaSamplerEnabled,
    process.env.CLAUDE_QUOTA_SAMPLER,
  );
  const claudeAccountQuotaSamplerIntervalMs =
    opts?.claudeAccountQuotaSamplerIntervalMs ?? DEFAULT_QUOTA_SAMPLE_INTERVAL_MS;
  if (
    claudeAccountQuotaSamplerEnabled &&
    (!Number.isFinite(claudeAccountQuotaSamplerIntervalMs) ||
      claudeAccountQuotaSamplerIntervalMs <= 0)
  ) {
    throw new Error(
      `Invalid claudeAccountQuotaSamplerIntervalMs ${claudeAccountQuotaSamplerIntervalMs} — must be a finite number > 0`,
    );
  }

  // Prove the DB round-trips on boot: upsert a "last_boot" row, then read it
  // straight back.
  const bootKey = 'last_boot';
  const bootValue = new Date().toISOString();
  db.insert(appMeta)
    .values({ key: bootKey, value: bootValue })
    .onConflictDoUpdate({ target: appMeta.key, set: { value: bootValue } })
    .run();
  const bootRow = db.select().from(appMeta).where(eq(appMeta.key, bootKey)).get();
  fastify.log.info({ bootRow }, 'app_meta boot round-trip');

  // The run engine's impure boundary: a doc resolver (a run's immutable
  // pipeline version) + the real connector-facing executor. P3b completes the
  // adapter set (`http`, `anthropic_api`, `openai_api`, `ollama`, `agent_cli`);
  // a Connection kind with no adapter still fails its node loudly at dispatch.
  // #508 — the resolver throws `DocUnresolvableError` (not a plain `Error`) when
  // the immutable version is gone, so the boot reconciler can tell a PERMANENT
  // fault (terminalize) from a transient one (retry next boot). The contract +
  // its test live with `makeDocResolver` in `driver.ts`.
  const resolveDoc: DocResolver = makeDocResolver(db);
  // ONE registry per app, shared by the executor and the #1191 test-connection
  // routes. Not two: `createConnectorRegistry` builds a fresh `agent_cli`
  // adapter around the supervisor it is handed, so a second registry would mean
  // a second adapter instance for the one kind that holds process state.
  const connectors = createConnectorRegistry({ supervisor });
  fastify.decorate('connectors', connectors);
  fastify.decorate(
    'storeProbeLimiter',
    createRateLimiter(opts?.storeProbeRateLimit ?? STORE_PROBE_RATE_LIMIT),
  );
  const executor: Executor =
    opts?.executor ??
    createExecutor({
      db,
      masterKey: masterKeyResolution.key,
      // #1600 OR41 C11c — the base of a Web *Wait for callback*'s `callBackUri`.
      publicBaseUrl:
        opts?.publicBaseUrl ?? resolvePublicBaseUrl(process.env.AUTONOMY_PUBLIC_URL, HOST, PORT),
      resolveDoc,
      adapters: connectors,
      // #796 (P3b) — the `call_pipeline` spawn seam, closed LAZILY over `childRuns`
      // below for the same reason `alarms.arm` is closed over `alarmClock`: the
      // wiring is genuinely mutually recursive (the executor spawns a child, which
      // is driven by the driver, which calls the executor), and these closures only
      // ever run long after this function body has returned.
      childRuns: {
        ensure: (command, parentRunId) => childRuns.ensure(command, parentRunId),
        kick: (run) => childRuns.kick(run),
        result: (childRunId) => childRuns.result(childRunId),
      },
    });

  // #5 S1 + #1 F2c: the ALARM CLOCK, and its first consumer — node retries.
  //
  // Construction is MUTUALLY RECURSIVE, and genuinely so rather than by
  // accident: the driver ARMS alarms (a transient failure emits `scheduleRetry`),
  // while the clock's retry handler DRIVES runs (a due alarm re-dispatches the
  // node — whose next failure arms attempt-2's alarm). One lazy `arm` closes the
  // loop, referencing `alarmClock` above its own declaration. Safe rather than
  // clever: `arm` only ever runs long after this function body has returned, so
  // the temporal-dead-zone window is shut before anything could enter it — and a
  // `const` states "assigned exactly once", where a `let` + undefined-check would
  // only pretend to handle a case that cannot happen.
  const alarms: RetryAlarms = {
    arm: (input) => alarmClock.arm(input),
    // Reads the row `arm` would return, from the SAME table `arm` writes (`arm`
    // goes through the clock only to validate the kind + ref; both end at the
    // `scheduled_wakeups` repo). The key is DERIVED from the same input by the
    // same function, so the two halves cannot disagree about an alarm's identity.
    find: (input) => getWakeupByKey(db, input.kind, buildDedupeKey(input)),
  };
  // F2c — the per-run DRIVE LOCK. ONE registry for the whole app, shared by every
  // entry point that can pump a run (the launcher below, and the retry alarm's
  // handler via `driverBoundary`). Sharing it is the entire mechanism: two
  // registries would hand the launcher and the alarm separate locks for the same
  // run, which serializes nothing and is precisely the divergence F2c fixes.
  const drives = createRunDrives();
  // `log` belongs HERE, on the shared boundary, not on the launcher alone. Both
  // drive entry points terminalize a thrown drive through the same
  // `terminalizeInterrupted`, and both report it through `deps.log` — so a
  // boundary without a logger gives the alarm's drive a silent `log?.error(...)`
  // while the launcher's identical fault is reported. That is the very
  // launcher-vs-alarm asymmetry F2c exists to remove, reintroduced by wiring
  // rather than by code.
  // #4 A13 — the webhook external-wait token signer, closed over the master key so
  // the driver derives a parked node's capability token without handling the key
  // itself. The SAME derivation the routes use (`webhooks/external-wait-token.ts`),
  // so the token the driver hashes into the row and the token the owner endpoint
  // re-derives can never disagree. ONE closure, shared by the driver boundary AND
  // the boot reconciler (which RESUMES a `ready` webhook and re-derives the same
  // deterministic token) so the two cannot drift.
  const signExternalWaitToken = (args: { runId: string; nodeId: string; attemptId: string }) =>
    deriveExternalWaitToken(masterKeyResolution.key, args);
  // CX2 (#1320) — the ONE cancel registry, for the reason `drives` is one: a
  // cancel must reach whichever holder owns the run (a live pump, a drive queued
  // behind the lock, or the boot reconciler), so they all read the same map.
  // CX3 (#1320, spec D8) — its `cancelChildren` reaches a run's live children
  // through the canceller below. Lazy, because the canceller is built FROM the
  // driver boundary that holds this registry; it is declared before anything
  // can fold a cancel (child spawns, boot reconcile), so the closure never meets
  // its temporal dead zone.
  const cancels = createRunCancels({
    cancelChildren: (parentRunId, source) =>
      cancelLiveChildren({ db, resolveDoc, canceller, log: fastify.log }, parentRunId, source),
  });
  const driverBoundary = {
    db,
    resolveDoc,
    executor,
    alarms,
    drives,
    cancels,
    bus: runEventBus,
    log: fastify.log,
    signExternalWaitToken,
  };
  // CX2 (#1320) — the cancel route's half. Built HERE, before child execution and
  // boot reconcile, because both can fold a cancel whose propagation (CX3) calls
  // it. `tumblingService` is declared further down; the closure runs only on a
  // queued-run cancel, long after this body returns.
  const canceller = createRunCanceller({
    ...driverBoundary,
    onQueuedRunCancelled: (runId) => tumblingService.settleRunWindow(runId),
  });
  // #796 (P3b) — `call_pipeline` child execution: the spawn seam the executor's
  // lazy closure above resolves to, plus the reactor that returns a finished
  // child's result to its parent. Subscribed BEFORE the boot reconcile below,
  // deliberately: reconciling a parent with a `waiting` call node re-spawns its
  // child, and without the reactor already listening that child would terminalize
  // with nobody to carry its result back.
  const childRuns = createChildRuns(driverBoundary);
  const unsubscribeChildReturns = subscribeChildReturns({
    ...driverBoundary,
    bus: runEventBus,
    childRuns,
  });

  // #5 S5 — the `schedule_tick` handler moves schedule triggers off in-memory
  // crons onto this same durable clock. Its only extra dependency is the launcher
  // (to SPAWN a run, which the clock's contract forbids inside a fire tx — so it
  // goes via `afterCommit`). The launcher is constructed below, after the clock,
  // so a lazy closure resolves it at fire time — the identical pattern to
  // `alarms.arm` above, and safe for the identical reason (called long after this
  // body returns). The boot `tick()` that could fire it runs AFTER `runLauncher`
  // is assigned (see the reordered wiring below).
  const scheduleTickHandler = createScheduleTickHandler({
    launcher: { fire: (t, fc) => runLauncher.fire(t, fc) },
    log: fastify.log,
  });
  // #5 S7 — the run-lease service: ONE module owning the heartbeat sweep, the
  // `run_lease` handler, and the reclaim (they share the reclaims-in-flight set
  // and the alarm-identity scheme). Same driver boundary as the retry alarm —
  // the reclaim is the second sanctioned caller of the reconcile policy and
  // takes the drive lock through it (`reconcile.ts`'s lock contract).
  const leaseService = createLeaseService(driverBoundary);
  // #5 S9 — the tumbling-window service: the `window_due` handler + reconciler
  // + completion tap + boot reconcile in ONE module (they share the epoch/key
  // scheme — the lease-service precedent). Both seams are lazy closures over
  // values constructed BELOW (`alarmClock.arm` / `runLauncher.fire`), resolved
  // at call time — the identical pattern (and safety argument) as
  // `scheduleTickHandler`'s launcher closure above.
  const tumblingService = createTumblingService({
    db,
    arm: (input) => alarmClock.arm(input),
    launcher: { fire: (t, fc) => runLauncher.fire(t, fc) },
    log: fastify.log,
  });
  // #1408 OR17 — the storage-event poll: the `storage_poll` handler + its
  // reconciler, with the same lazy closures as the tumbling service above. A
  // poll lists the watched folder through the connection's own adapter.
  const storageEventService = createStorageEventService({
    db,
    arm: (input) => alarmClock.arm(input),
    launcher: { fire: (t, fc) => runLauncher.fire(t, fc) },
    listFolder: createAdapterFolderLister({
      db,
      registry: connectors,
      masterKey: masterKeyResolution.key,
    }),
    log: fastify.log,
  });
  const alarmClock: AlarmClock = createAlarmClock({
    db,
    handlers: [
      createRetryAlarmHandler(driverBoundary),
      // #4 A5/A6 — the durable `wait` timer's `node_wait` handler; S1's second
      // node-level alarm consumer, wired here the same way retry's is.
      createWaitAlarmHandler(driverBoundary),
      // #1600 OR41 C8d — a Get metadata Wait until's next check (`node_recheck`).
      createRecheckAlarmHandler(driverBoundary),
      // #4 A13 — the `webhook` EXPIRY handler (`node_external_wait`); S1's third
      // node-level consumer, appending `externalWait.expired` when no callback arrives.
      createExternalWaitAlarmHandler(driverBoundary),
      // #4 A17 — the `loop` wall-clock timeout handler (`container_timeout`); S1's
      // FIRST container-level consumer, appending `container.timedOut` when a loop
      // outruns its wall-clock bound.
      createContainerTimeoutAlarmHandler(driverBoundary),
      scheduleTickHandler,
      // #5 S7 — `run_lease` expiry → reclaim; S1's first RUN-level consumer.
      leaseService.handler,
      // #5 S9 — `window_due` → tumbling window creation + materialization.
      tumblingService.handler,
      // #5 S11c — `window_retry` → a failed window's retry interval elapsed.
      tumblingService.retryHandler,
      // #1408 OR17 — `storage_poll` → list a watched folder, fire for new files.
      storageEventService.handler,
    ],
    bus: runEventBus,
    log: fastify.log,
  });

  // P2d/P3 boot reconcile: any `runs` row still `running` could not have
  // survived this restart (the driver is in-process). Freeze runs whose
  // non-idempotent activity was in flight (`interrupted`); re-sync a row whose
  // log already ended terminal; leave a run HELD on a retry to its durable alarm
  // — re-arming that alarm if the HOLD→ARM crash window lost it (F2c/B2); and,
  // WITH a real executor, actually RESUME an idempotent-resumable run.
  //
  // Runs AFTER the clock is constructed, not before: a resumed run can fail
  // transiently mid-reconcile and arm a retry like any other.
  const reconcileReport = await reconcileOnBoot({
    db,
    resolveDoc,
    executor,
    alarms,
    // #796 — boot reconcile takes the per-run drive lock now that reconciling a
    // parent can spawn a child drive mid-scan (see `reconcile.ts`'s lock contract).
    drives,
    cancels,
    bus: runEventBus,
    // #4 A13 — the reconciler RESUMES a `ready` webhook (a crash between the
    // predecessor event and `externalWait.created` left its `scheduleExternalWait`
    // un-armed), which re-derives the same deterministic token — so it needs the
    // signer too, or `armExternalWait` would throw mid-reconcile. Same closure as
    // the driver boundary above.
    signExternalWaitToken,
    // #796 item 2 — the sweep STARTS a detached child that never ran instead of
    // burying it; its parent's call node is terminal and will never re-emit.
    kickChild: (run) => childRuns.kick(run),
  });
  fastify.log.info({ reconcileReport }, 'boot reconcile complete');
  // #646 — corruption is a needs-attention verdict, not routine boot noise: an
  // operator watching warn/error must see it without reading the info report.
  if (reconcileReport.corrupt.length > 0) {
    fastify.log.error(
      { corrupt: reconcileReport.corrupt },
      'boot reconcile found unreadable stored run state — needs operator repair',
    );
  }

  // P4a: the run launcher — the one place a trigger becomes a run (manual fire,
  // the scheduler, and webhooks all reuse it). Per-app, sharing this instance's
  // driver boundary (db + doc resolver + real executor), so "unbound never fires"
  // + concurrency admission are enforced in ONE place. Built BEFORE the boot tick
  // below so the `schedule_tick` handler's lazy `fire` closure can resolve it if
  // a schedule row is already due at boot (#5 S5).
  const runLauncher = createRunLauncher({ ...driverBoundary });
  fastify.decorate('runLauncher', runLauncher);

  // #5 S6a — recover the durable admission QUEUE: admit the oldest `queued` run
  // of every trigger whose slot is now free (the rest cascade on settle). Runs
  // AFTER the awaited reconcile above (so the drain's DB active-count already
  // reflects any run it resumed to `running` — no double-admit past a single
  // slot) and BEFORE the scheduler seeds + the boot tick fires, so a queued fire
  // keeps its place ahead of a fresh schedule fire for the same trigger.
  runLauncher.recoverQueued();

  // #4 A13 — the webhook external-wait COMPLETER: the run-side of
  // `POST /api/external-wait/:token`. Shares the same driver boundary (so the
  // completion append + downstream drive run under the shared per-run lock), exactly
  // as `runLauncher` does.
  fastify.decorate('externalWaitCompleter', createExternalWaitCompleter(driverBoundary));

  // RS2 — the rerun-from-failed producer: `POST /api/runs/:id/rerun-from-failed`.
  // Same driver boundary as `runLauncher`/`externalWaitCompleter` so R2's reseed
  // append + downstream drive run under the shared per-run lock.
  fastify.decorate('reseedService', createReseedService(driverBoundary));
  fastify.decorate('runCanceller', canceller);

  // P4b/#5 S5: the schedule RECONCILER — reconciles the durable `schedule_tick`
  // outbox rows against the DB's schedulable triggers (croner is a CALCULATOR
  // now, not a firing source). Per-app; trigger routes re-`sync()` it after any
  // write, and this boot `sync()` SEEDS whatever is already enabled — done BEFORE
  // the boot tick so a freshly-seeded row that is already due fires on that tick.
  const scheduler = createScheduler({ db, arm: alarmClock.arm, log: fastify.log });
  // #5 S9 — ONE trigger-reconcile seam (the composite): trigger routes call
  // `fastify.scheduler.sync()` after every write, and pairing a second
  // `tumblingService.sync()` at each of those call sites by convention is how
  // a future fourth site silently misses one — so the decorator composes both
  // behind the interface the routes already use.
  const triggerReconciler = {
    sync(): void {
      scheduler.sync();
      tumblingService.sync();
      storageEventService.sync();
    },
    stop(): void {
      scheduler.stop();
      tumblingService.stop();
      storageEventService.stop();
    },
  };
  fastify.decorate('scheduler', triggerReconciler);
  // #5 S9 — the window-side boot reconcile, in its load-bearing slot: AFTER
  // `reconcileOnBoot` + `recoverQueued` above (run statuses + DB admission
  // counts are settled, so a link-heal reads terminal facts and a re-fire
  // admits against true counts) and BEFORE the seeds + boot tick below (a
  // reconciled window must not race its own `window_due` fire).
  tumblingService.reconcile();
  // #5 S9 — the run-terminal completion tap (window succeeded/failed follows
  // its run). Wired before the boot tick so a window run that terminalizes on
  // that first tick already completes its window.
  const unsubscribeWindowTap = tumblingService.subscribeCompletion(runEventBus);
  triggerReconciler.sync();

  // The clock is a SCAN, not a per-alarm timer: one tick sweeps every due row of
  // every registered kind (retry + schedule ticks). The interval bounds LATENESS
  // (an alarm fires at most this late), which `WakeupDelivery.latenessMs` reports
  // honestly. It is `unref`'d so a pending tick can never hold the process open at
  // shutdown.
  //
  // Started strictly AFTER the reconcile above has been AWAITED, and that order is
  // load-bearing (`reconcile.ts` documents the other half). The boot reconciler
  // pumps runs WITHOUT the drive lock, which is safe only while it is the sole
  // pump source; a 1s tick running against a run it is mid-`pump` on would be the
  // two-concurrent-drives divergence F2c exists to prevent. The launcher +
  // scheduler are constructed above but neither pumps until this tick fires a due
  // row, which is after the awaited reconcile — so the invariant holds.
  // #5 S7 — the BOOT lease sweep, deliberately BEFORE the boot tick below: the
  // tick can fire a stale-lease alarm whose reclaim registers in the drive
  // registry, and a sweep that then observed that registration would stamp
  // `heartbeatAt` (live-drive evidence) off a reclaim — a false liveness record
  // — and renew the lease out from under the reclaim's guard. Running first,
  // it sees only the reconciler's final states: every still-`running` row
  // (held / crash-gap parked) gets its lease alarm ensured or its generation
  // bumped, so the tick right after delivers whatever is genuinely due.
  leaseService.sweep();

  const alarmTimer = setInterval(() => alarmClock.tick(), ALARM_TICK_MS);
  alarmTimer.unref();

  // The recurring heartbeat: renews live-drive runs' leases (superseding their
  // alarms to the new generation) and self-heals lost reclaims. `unref`'d like
  // every other housekeeping timer here.
  const leaseTimer = setInterval(() => leaseService.sweep(), LEASE_SWEEP_MS);
  leaseTimer.unref();

  // #1402 OR11 — the long-running-run alert sweep. A rule's duration is at
  // least a minute, so a 30s sweep alerts at most 30s late.
  const alertSweepTimer = setInterval(() => {
    alertService.sweep().catch((err: unknown) => {
      fastify.log.error({ err }, 'alert sweep failed');
    });
  }, ALERT_SWEEP_MS);
  alertSweepTimer.unref();

  // A held retry alarm OR a schedule tick may already be due (armed before the
  // crash, the process down past its `dueAt`). Sweep once at boot so it fires now
  // rather than at the first interval — S1's "re-armed at boot", the durable row
  // is what makes it possible. ≤1 late fire for schedule ticks: exactly one row
  // per trigger goes overdue, and the handler arms the next FUTURE occurrence.
  alarmClock.tick();

  // #464/#421/#988 — RETENTION SWEEPS. Three ledgers grow without bound (an
  // always-on schedule/retry writes settled `scheduled_wakeups` forever; every
  // delivery appends a `webhook_deliveries` row). Each is pruned past its OWN
  // configurable floor, in bounded batches drained to a fixpoint, and each is
  // disabled entirely when its retentionMs is 0. Both share the sweep interval.
  const retentionSweepMs = opts?.retentionSweepMs ?? RETENTION_SWEEP_MS;

  // Resolve + VALIDATE both windows FIRST, before arming ANY timer. `label` names
  // the offending option in the error. The env path is already validated by
  // `resolveRetentionMs`, but the `BuildAppOptions` override path is not — so this
  // fail-fast (consistent with port/master-key) covers it. Crucially, ALL throwing
  // happens here: if `WEBHOOK_RETENTION_DAYS` is a typo, we must reject BEFORE the
  // wakeup sweep's interval is armed, because the boot error path runs before the
  // `onClose` teardown is registered — an interval armed then abandoned would keep
  // firing hourly against the open `db`.
  const resolveRetentionWindow = (
    label: RetentionSweepLabel,
    overrideMs: number | undefined,
    envName: string,
    defaultMs: number,
  ): number => {
    const ms = overrideMs ?? resolveRetentionMs(process.env[envName], { envName, defaultMs });
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(
        `Invalid ${label}RetentionMs ${ms} — must be a finite number ≥ 0 (0 disables retention)`,
      );
    }
    return ms;
  };
  const wakeupRetentionMs = resolveRetentionWindow(
    'wakeup',
    opts?.wakeupRetentionMs,
    'WAKEUP_RETENTION_DAYS',
    DEFAULT_WAKEUP_RETENTION_MS,
  );
  const webhookRetentionMs = resolveRetentionWindow(
    'webhook',
    opts?.webhookRetentionMs,
    'WEBHOOK_RETENTION_DAYS',
    DEFAULT_WEBHOOK_RETENTION_MS,
  );

  const externalActivityRetentionMs = resolveRetentionWindow(
    'externalActivity',
    opts?.externalActivityRetentionMs,
    'EXTERNAL_ACTIVITY_RETENTION_DAYS',
    DEFAULT_EXTERNAL_ACTIVITY_RETENTION_MS,
  );
  const debugRetentionMs = resolveRetentionWindow(
    'debug',
    opts?.debugRetentionMs,
    'DEBUG_RETENTION_DAYS',
    DEFAULT_DEBUG_RETENTION_MS,
  );
  const runRetentionMs = resolveRetentionWindow(
    'run',
    opts?.runRetentionMs,
    'RUN_RETENTION_DAYS',
    DEFAULT_RUN_RETENTION_MS,
  );
  // A floor, not a batch bound, so `0` is meaningful here ("age alone decides")
  // and `resolveRetentionCount`'s `>= 1` does not apply.
  const runRetentionKeepPerPipeline =
    opts?.runRetentionKeepPerPipeline ??
    resolveRetentionKeepPerPipeline(process.env.RUN_RETENTION_KEEP_PER_PIPELINE);
  if (!Number.isInteger(runRetentionKeepPerPipeline) || runRetentionKeepPerPipeline < 0) {
    throw new Error(
      `Invalid runRetentionKeepPerPipeline ${runRetentionKeepPerPipeline} — must be an integer >= 0`,
    );
  }
  // The manual purge (`POST /api/runs/purge`) applies the same rules on demand.
  fastify.decorate('runRetention', {
    retentionMs: runRetentionMs,
    keepPerPipeline: runRetentionKeepPerPipeline,
  });
  // The debug route reports the window back ("kept for N days"), so the editor
  // says what the hoster configured rather than a hardcoded 7.
  fastify.decorate(
    'debugRetentionDays',
    debugRetentionMs === 0 ? null : debugRetentionMs / MS_PER_DAY,
  );

  // #559 — the SHARED sweep bounds (rows-per-batch, max-batches-per-recurring
  // -tick). Resolved + validated UNCONDITIONALLY here (like the windows above, and
  // before any timer is armed) so a mistyped bound surfaces at boot rather than
  // silently degrading a sweep's throughput. `resolveRetentionCount` validates the
  // env path; this covers the `BuildAppOptions` override path the same way
  // `resolveRetentionWindow` does — `label` names the offending option in the error.
  const resolveRetentionCountOption = (
    label: 'retentionBatch' | 'retentionMaxBatchesPerSweep',
    override: number | undefined,
    envName: string,
    defaultValue: number,
  ): number => {
    const n = override ?? resolveRetentionCount(process.env[envName], { envName, defaultValue });
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`Invalid ${label} ${n} — must be a positive integer (>= 1)`);
    }
    return n;
  };
  const retentionBatch = resolveRetentionCountOption(
    'retentionBatch',
    opts?.retentionBatch,
    'RETENTION_BATCH_ROWS',
    RETENTION_BATCH,
  );
  const retentionMaxBatchesPerSweep = resolveRetentionCountOption(
    'retentionMaxBatchesPerSweep',
    opts?.retentionMaxBatchesPerSweep,
    'RETENTION_SWEEP_MAX_BATCHES',
    RETENTION_MAX_BATCHES_PER_SWEEP,
  );

  // A degenerate `retentionSweepMs <= 0` would make `setInterval` fire
  // continuously — only matters once at least one sweep is enabled.
  if (
    (wakeupRetentionMs > 0 ||
      webhookRetentionMs > 0 ||
      externalActivityRetentionMs > 0 ||
      debugRetentionMs > 0 ||
      runRetentionMs > 0) &&
    (!Number.isFinite(retentionSweepMs) || retentionSweepMs <= 0)
  ) {
    throw new Error(`Invalid retentionSweepMs ${retentionSweepMs} — must be a finite number > 0`);
  }

  // Arm ONE ledger's boot + recurring sweep. Returns the interval timer (or
  // `undefined` when disabled) so `onClose` can clear it. Reached only after all
  // validation above, so no timer is armed before a possible throw.
  const startRetentionSweep = (
    label: RetentionSweepLabel,
    retentionMs: number,
    drain: (before: number, maxBatches?: number) => number,
  ): ReturnType<typeof setInterval> | undefined => {
    if (retentionMs === 0) return undefined;
    // A DB fault here must never crash a headless server — the same structural
    // guard the alarm tick (and cron ticks) use. `maxBatches` bounds a RECURRING
    // sweep's blocking (see `RETENTION_MAX_BATCHES_PER_SWEEP`, tunable via #559's
    // `retentionMaxBatchesPerSweep`); the BOOT sweep passes undefined = a one-time
    // full drain before serving.
    const sweep = (maxBatches?: number): void => {
      try {
        const pruned = drain(Date.now() - retentionMs, maxBatches);
        if (pruned > 0) fastify.log.info({ pruned }, `${label} retention: pruned rows`);
      } catch (err) {
        fastify.log.error({ err }, `${label} retention sweep failed`);
      }
    };
    // Full drain at boot (a long downtime — or first deploy of the feature — may
    // have piled up a backlog): synchronous better-sqlite3 blocks boot until
    // clear, but each batch is an index range scan and the server is not yet
    // serving. The recurring interval is BOUNDED so it can never stall in-flight
    // requests if a backlog builds during operation. `unref`'d so a pending
    // interval sweep never holds the process open at shutdown.
    sweep();
    const timer = setInterval(() => sweep(retentionMaxBatchesPerSweep), retentionSweepMs);
    timer.unref();
    return timer;
  };

  // All THREE sweeps deliberately share the one `retentionSweepMs` interval
  // (hourly housekeeping either way); each is independently disabled via its own
  // `*RetentionMs: 0`. A per-ledger interval is not worth the extra option surface
  // until an instance actually needs to sweep the ledgers at different rates.
  const wakeupRetentionTimer = startRetentionSweep(
    'wakeup',
    wakeupRetentionMs,
    (before, maxBatches) => drainSettledWakeups(db, { before, batch: retentionBatch, maxBatches }),
  );
  const webhookRetentionTimer = startRetentionSweep(
    'webhook',
    webhookRetentionMs,
    (before, maxBatches) =>
      drainWebhookDeliveries(db, { before, batch: retentionBatch, maxBatches }),
  );
  // #988 — reported external activity. Pruned by `reported_at_ms` (STUDIO's
  // clock), not by the reporter-supplied start stamp, so retention cannot be
  // evaded by a caller whose clock is wrong.
  const externalActivityRetentionTimer = startRetentionSweep(
    'externalActivity',
    externalActivityRetentionMs,
    (before, maxBatches) =>
      drainExternalAgentActivity(db, { before, batch: retentionBatch, maxBatches }),
  );
  // #1395 — debug versions and their runs, by the VERSION's `created_at`. A
  // version with a run still in flight is skipped until it settles. Its own,
  // smaller batch (`DEBUG_VERSION_BATCH`) rather than the shared row count: one
  // version carries all its runs and their event logs.
  const debugRetentionTimer = startRetentionSweep('debug', debugRetentionMs, (before, maxBatches) =>
    drainDebugVersions(db, { before, maxBatches }),
  );
  // #1409 — finished saved runs and their logs, by when the run ended. Its own
  // small batch (`RUN_RETENTION_BATCH`) for the debug sweep's reason: one run
  // cascades its whole event log.
  const runRetentionTimer = startRetentionSweep('run', runRetentionMs, (before, maxBatches) =>
    drainRuns(db, { before, keepPerPipeline: runRetentionKeepPerPipeline, maxBatches }),
  );

  // #1412 OR21 — the one backup runner, shared by `POST /api/backups` and the
  // schedule. One at a time: a second ask while a copy runs is refused (429)
  // rather than racing it for the same file name.
  let backupInFlight: Promise<unknown> | undefined;
  const backupNow = async () => {
    if (backupInFlight !== undefined) throw new BusyError('a backup is already running');
    const running = createBackup(sqlite, backupSettings);
    backupInFlight = running;
    try {
      const file = await running;
      fastify.log.info({ backup: file.name }, 'database backed up');
      return file;
    } finally {
      backupInFlight = undefined;
    }
  };
  // The first scheduled backup is one interval after start, not at start: a
  // restart loop must not fill the directory and push real backups out.
  const backupTimer =
    backupSettings.intervalMs === 0
      ? undefined
      : setInterval(() => {
          backupNow().catch((err: unknown) => {
            if (err instanceof BusyError) return;
            fastify.log.error({ err }, 'scheduled backup failed');
          });
        }, backupSettings.intervalMs);
  backupTimer?.unref();

  // Auth seam + the one global error handler, registered before any route so
  // every request (and every thrown error) is covered.
  registerAuthHook(fastify);
  registerErrorHandler(fastify);

  // #1412 OR21 — every API route, as registered, for the OpenAPI document.
  // Added before any route so it sees them all. HEAD is Fastify's automatic
  // twin of each GET, and the static web's `/*` is not part of the API.
  const apiRoutes: RegisteredRoute[] = [];
  fastify.addHook('onRoute', (route) => {
    if (route.url !== '/health' && !route.url.startsWith('/api/')) return;
    for (const method of [route.method].flat()) {
      if (method !== 'HEAD') apiRoutes.push({ method, url: route.url });
    }
  });

  // @fastify/websocket must be registered before any `{ websocket: true }` route;
  // it applies process-wide (fastify-plugin), so the auth `onRequest` hook above
  // still runs for the upgrade request and stamps `request.principal`.
  await fastify.register(fastifyWebsocket);

  await fastify.register(connectionsRoutes);
  await fastify.register(datasetsRoutes);
  await fastify.register(secretsRoutes);
  await fastify.register(globalParamsRoutes);
  await fastify.register(workspaceSettingsRoutes);
  await fastify.register(workspaceIntegrationsRoutes, {
    integrations: createIntegrationsService({
      exec: opts?.integrations?.exec ?? defaultProbeExec,
      latest: createLatestSource({
        url:
          opts?.integrations?.latestUrl !== undefined
            ? opts.integrations.latestUrl
            : process.env.STUDIO_INTEGRATIONS_LATEST_URL || null,
        ...(opts?.integrations?.fetchImpl ? { fetchImpl: opts.integrations.fetchImpl } : {}),
      }),
    }),
  });
  await fastify.register(pipelinesRoutes);
  await fastify.register(triggersRoutes);
  await fastify.register(webhooksRoutes);
  await fastify.register(eventsRoutes);
  await fastify.register(externalWaitRoutes);
  await fastify.register(runsRoutes);
  await fastify.register(runStreamRoutes);
  await fastify.register(importRoutes);
  // #3 G2 — cwd-relative default like `dbPath` (the checkout is derived
  // state: worst case a different launch cwd just re-clones, unlike the
  // master key, whose default must be cwd-independent — see secrets.ts).
  await fastify.register(workspaceGitRoutes, {
    workspaceGitRoot: opts?.workspaceGitRoot ?? process.env.WORKSPACE_GIT_ROOT ?? 'data/git',
    provider: opts?.workspaceGitProvider,
    // #3 G9b — operator-env token for auto-opening GitHub PRs (else guided-manual).
    // `gh`-CLI precedence: GH_TOKEN over GITHUB_TOKEN. Normalized (trim/empty → no
    // token) inside the route. An EXPLICIT override (including `null`) is honored
    // over the env — `??` would treat a caller's `githubToken: null` (force
    // no-token, e.g. a test isolating from an ambient env token) the same as
    // `undefined` and silently fall through to `process.env`, so the override
    // presence is checked with `!== undefined`.
    githubToken:
      opts?.githubToken !== undefined
        ? opts.githubToken
        : (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? null),
    hostClient: opts?.workspaceGitHostClient,
    // #1476 OR28 — the badge read's refresh policy. Validated at boot like the
    // retention windows, so a typo fails loudly rather than fetching on every focus.
    fetchMaxAgeMs: resolveFetchMaxAgeOption(opts?.gitFetchMaxAgeMs),
  });
  await fastify.register(workspaceAuditRoutes);
  await fastify.register(homeRoutes);
  await fastify.register(monitorRoutes);
  await fastify.register(alertsRoutes);
  await fastify.register(quotaRoutes);
  // #1481 OR32 — the demo ETL pack's loader; its root is boot-resolved here
  // (see `resolveDemoRoot` for the precedence).
  await fastify.register(demoRoutes, { demoRoot: resolveDemoRoot(opts?.demoRoot, dbPath) });
  // #1094 — the master key's PROVENANCE, resolved once at boot above. Passed
  // as a registration option rather than read off a decoration: it is a fact
  // about this process that cannot change while it runs, and `masterKeyStatusOf`
  // is the only thing that strips the key material off the resolution.
  await fastify.register(settingsRoutes, { masterKey: masterKeyStatusOf(masterKeyResolution) });
  await fastify.register(versionRoutes);
  await fastify.register(updateRoutes, opts?.update ?? {});
  await fastify.register(backupRoutes, { dbPath, settings: backupSettings, backupNow });
  await fastify.register(docsRoutes, { routes: apiRoutes });

  fastify.get('/health', async () => ({ ok: true }));

  // Left in place from the P0 scaffold — harmless, unrelated to the config
  // CRUD surface above; not worth removing in this ticket.
  fastify.get('/api/hello', async (): Promise<Hello> => {
    const hello: Hello = { message: 'hello from @autonomy-studio/server', ts: Date.now() };
    return HelloSchema.parse(hello);
  });

  // #409 P7 — serve the built web SPA from this same server (single-container
  // self-host). The specific `/api/*` + `/health` routes always win over the
  // static `/*` catch-all because Fastify (find-my-way) matches by route
  // SPECIFICITY, not registration order — registering here, after the API
  // routes, is just for readability. Guarded on an actual `index.html`: with no
  // `webRoot` (dev/test) or an incomplete build, we register nothing and keep
  // the plain JSON-404 behavior — never a 500 on every navigation.
  const webRoot = opts?.webRoot ?? process.env.WEB_ROOT;
  if (webRoot !== undefined && webRoot !== '' && existsSync(join(webRoot, 'index.html'))) {
    await registerStaticWeb(fastify, webRoot);
  }

  // The P0b process-supervisor contract: that module is a LIBRARY and
  // deliberately does not own process exit, so the HOST app must call
  // `reapAllSupervised()` from its own graceful-shutdown sequence. Fastify's
  // `onClose` hook runs on a graceful `app.close()` (including the
  // SIGTERM/SIGINT-triggered one wired up in `main()` below) — this is that
  // wiring, so no in-flight `agent_cli` subprocess tree survives a graceful
  // restart/deploy.
  // #765 — declared before the teardown hook that stops it, ASSIGNED after it
  // (below). The hook closes over the binding, so registration order and arming
  // order are independent.
  let quotaSampler: QuotaSampler | undefined;

  fastify.addHook('onClose', async () => {
    // #765 — stop the quota sampler first: it is the only timer here that talks
    // to an external provider, and #770 caps the number of processes polling it
    // at one, so a sampler outliving its app instance is the failure that matters
    // most. `undefined` unless armed.
    quotaSampler?.stop();
    // Stop the scheduler FIRST (no further cron ticks can call the launcher),
    // then the launcher (no new fires, drop the queue) so nothing new spawns
    // while we reap; in-flight background runs are left to settle or be
    // recovered by the boot reconciler on next start. Then tree-kill any
    // in-flight `agent_cli` subprocess.
    triggerReconciler.stop(); // every part: cron scheduler, tumbling service, storage poll
    // #5 S9 — drop the window-completion tap so a terminal event after
    // shutdown neither writes nor keeps this instance reachable (the #629
    // launcher-tap discipline; idempotent).
    unsubscribeWindowTap();
    // #796 — and the child-return tap, for the same reason: a child terminalizing
    // after shutdown must not append to a parent this instance no longer drives.
    unsubscribeChildReturns();
    // The alarm clock is stopped alongside the scheduler and for the identical
    // reason: it is the OTHER thing that can start work on a timer. Clearing the
    // interval stops future ticks; `stop()` stops firing.
    //
    // It does NOT refuse ARMS, and that is the point of stopping it this way. A
    // run still settling below can fail transiently and arm a retry like any
    // other; refusing that arm would turn an ordinary transient failure into a
    // DEAD run, killed by nothing but our shutdown timing. The old reason given
    // here — "an alarm nothing will ever serve" — was simply false: the row is
    // DURABLE, and the boot sweep above serves it on the next start.
    clearInterval(alarmTimer);
    alarmClock.stop();
    // #5 S7 — no further heartbeat sweeps (arming/renewing would be pointless
    // work against a closing db; pending lease alarms are durable regardless).
    clearInterval(leaseTimer);
    // #1402 OR11 — no more alert sweeps or bus-tap sends; let sends already
    // started settle before the db closes.
    clearInterval(alertSweepTimer);
    unsubscribeAlerts();
    alertService.stop();
    await alertService.idle();
    // #464/#421 — stop both retention sweeps too; they are pure housekeeping, safe
    // to drop instantly (the next boot sweeps again). `undefined` when that sweep
    // is disabled.
    if (wakeupRetentionTimer !== undefined) clearInterval(wakeupRetentionTimer);
    if (webhookRetentionTimer !== undefined) clearInterval(webhookRetentionTimer);
    if (externalActivityRetentionTimer !== undefined) {
      clearInterval(externalActivityRetentionTimer);
    }
    if (debugRetentionTimer !== undefined) clearInterval(debugRetentionTimer);
    if (runRetentionTimer !== undefined) clearInterval(runRetentionTimer);
    // #1412 OR21 — no more scheduled backups, and one already copying finishes
    // before the database it reads from closes.
    if (backupTimer !== undefined) clearInterval(backupTimer);
    await backupInFlight?.catch(() => undefined);
    runLauncher.stop();
    await supervisor.reapAllSupervised();
    // #1410 — LAST, once nothing above can write again: close the main DB so a
    // graceful shutdown checkpoints the WAL and releases the file, rather than
    // leaving both to process exit.
    sqlite.close();
  });

  // #765 — arm the sampler LAST, after the `onClose` teardown above is
  // registered and after every throw-point in this function's own body. That
  // matters more here than for the other boot-time timers because, unlike the
  // retention sweeps (which touch a local db), this one reaches the rate-limited
  // provider #770 caps at ONE poller, so an armed-then-abandoned instance is a
  // breach of that invariant rather than wasted housekeeping.
  //
  // It is NOT an absolute guarantee, and the distinction is worth stating rather
  // than implying: Fastify defers plugin and route execution to `ready()`, which
  // runs after this function returns, so a plugin that throws THERE would leave
  // this armed with no `close()` ever coming. That exposure is shared by every
  // timer armed in here and is not introduced by this one; in the real entry
  // point `main()` exits the process on any post-`buildApp` failure, which takes
  // the `unref`'d interval with it. What arming here does buy is that none of
  // the four validation throws above can leak it.
  //
  // Armed against the DECORATED reader (injected or real), skipping the
  // always-UNREADABLE one: sampling a constant is pure waste, and it is also
  // how the disabled surface stays a true no-op without reading the flag twice.
  //
  // The "is it the disabled reader" test is on the BASE reader, because the
  // decorated one is the #987 wrapper and never identity-equals anything. The
  // sampler itself is still armed with the WRAPPER — that is the load-bearing
  // half: once the sampler is armed almost every successful read is a tick, so a
  // wrapper the ticks bypassed would retain nearly nothing.
  if (claudeAccountQuotaSamplerEnabled) {
    if (baseClaudeAccountQuota === UNREADABLE_ACCOUNT_QUOTA_READER) {
      // The zero-poller state, said out loud. Silence here is exactly how a
      // cutover ends up with the old sampler retired and no replacement running.
      fastify.log.warn(
        'account-quota sampler requested but the quota surface is disabled — nothing will be sampled',
      );
    } else {
      quotaSampler = startClaudeQuotaSampler(claudeAccountQuota, {
        intervalMs: claudeAccountQuotaSamplerIntervalMs,
        // `read()` never rejects by contract; anything arriving here is an
        // injected reader breaking it, which is worth an error line rather than
        // the process-ending unhandled rejection it would otherwise be.
        onError: (err) => fastify.log.error({ err }, 'account-quota sample threw'),
      });
      fastify.log.info(
        { intervalMs: claudeAccountQuotaSamplerIntervalMs },
        'account-quota sampler armed',
      );
    }
  }

  return fastify;
}

async function main() {
  const app = await buildApp();
  await app.listen({ port: PORT, host: HOST });

  // Own graceful shutdown: SIGTERM/SIGINT closes Fastify (draining
  // connections and running the `onClose` hook above, which reaps any
  // in-flight supervised subprocess) before the process exits. Per the
  // process-supervisor module's own contract doc, THIS is the "host's own
  // SIGTERM/SIGINT handler" it expects — that module intentionally does not
  // install one itself.
  const shutdown = (signal: NodeJS.Signals) => {
    app.log.info({ signal }, 'received shutdown signal, closing gracefully');
    app.close().then(
      () => process.exit(0),
      (err: unknown) => {
        console.error(err);
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
