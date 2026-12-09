import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { HomeSummary, Paginated, RunSummary } from '@autonomy-studio/shared';
import { HUBS } from '../shell/hubs';
import { listRuns } from '../api/runs';
import { fetchHomeSummary } from '../api/home';
import { fetchAccountQuotaDisplay } from '../api/monitor';
import { messageOf } from '../api/client';
import { usePagedList } from '../hooks/usePagedList';
import { runStatusLabel } from './runs/runStatus';
import { NoRunsYet } from './runs/NoRunsYet';
import { runDetailPath } from './runs/runPath';
import { runsInWindowPath } from './runs/runFilters';
import { pipelinePath } from './author/pipelinePath';
import { triggersPath } from './triggers/triggersPath';
import {
  formatPct,
  quotaUnavailableText,
  readAccountQuotas,
  type ProviderQuotaReading,
} from './monitor/quotaReading';
import { versionLabel } from '../lib/versionLabel';
import {
  AI_ACTIVITY_PATH,
  GET_STARTED_STEPS,
  HOME_QUICK_ACTIONS,
  gettingStartedPath,
} from './homeContent';
import { DemoPanel } from './DemoPanel';
import { When } from '../lib/When';
import { formatTimestamp, type DisplayTimeZone } from '../lib/displayTime';
import { useDisplayTimeZone } from '../lib/useDisplayTimeZone';
import { PageHeader } from '../lib/PageHeader';
import { Section } from '../lib/Section';
import { OneLine } from '../lib/OneLine';
import { FORM_SECTION_HINTS } from '../lib/form/sectionHints';
import { RunStatusPill } from './runs/RunStatusPill';
import { Skeleton } from '../lib/Skeleton';

/**
 * How many recent runs Home shows.
 *
 * Reaches the WIRE as `limit` rather than slicing a full page client-side —
 * `listRuns`'s docblock owns that argument. Exported so the tests and the e2e
 * spec assert against the real value instead of re-literalling it.
 */
export const HOME_RECENT_RUNS = 5;

/**
 * Module-level, NOT an inline arrow. `usePagedList` treats fetcher identity as
 * "this is a different list" and resets on it (`usePagedList.ts:80-100`), so a
 * fetcher rebuilt every render would blank the list every render. Home has no
 * filter axes, so there is nothing to memoize on — one constant fetcher is the
 * honest expression of "this list never varies".
 */
const fetchRecentRuns = (
  cursor: string | undefined,
  signal: AbortSignal,
): Promise<Paginated<RunSummary>> => listRuns({}, cursor, signal, HOME_RECENT_RUNS);

/** A one-shot read on mount: `null` while pending, then the value or the error. */
type Loaded<T> = { value: T } | { error: string } | null;

function useLoadOnce<T>(fetch: (signal: AbortSignal) => Promise<T>): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setState({ value });
      },
      (err: unknown) => {
        if (!controller.signal.aborted) setState({ error: messageOf(err) });
      },
    );
    return () => controller.abort();
  }, [fetch]);
  return state;
}

/**
 * The Home hub's landing page (U15 slice 1, #1085; #1399 OR8).
 *
 * `/` is both the app's entry point and the router's CATCH-ALL. It answers "is
 * my workspace healthy, and what do I do next?": four tiles (the last 24h of
 * runs, pipelines needing attention, the next fires, quota), the recently
 * edited pipelines and the newest runs, three quick actions, and — until every
 * step is done — the first-run checklist.
 *
 * Every count is the SERVER's (`GET /api/home`), never a count of rows the
 * client happened to load: a derived display must say something about the
 * data. The recent-runs table is a PREFIX: one page, never walked.
 *
 * Quota is read ONCE on mount and never on a timer (`fetchAccountQuotaDisplay`
 * says why); an unreadable reading says so and never reads as 0%.
 */
export function HomePage() {
  const hubs = HUBS.filter((hub) => hub.id !== 'home');
  const { items: runs, error, loading } = usePagedList(fetchRecentRuns);
  const summary = useLoadOnce(fetchHomeSummary);
  const quota = useLoadOnce(fetchAccountQuotaDisplay);
  const navigate = useNavigate();
  const home = summary !== null && 'value' in summary ? summary.value : null;

  return (
    <>
      <PageHeader title="Home">
        {/* Toolbar buttons, as on every other page: each lands on its page
            with that page's own toolbar action pressed (`?do=`). */}
        {HOME_QUICK_ACTIONS.map((a) => (
          <button key={a.label} type="button" onClick={() => void navigate(a.to)}>
            {a.label}
          </button>
        ))}
      </PageHeader>

      {summary !== null && 'error' in summary && (
        <p role="alert" className="error">
          {summary.error}
        </p>
      )}

      {home !== null && <GetStarted setup={home.setup} />}

      <div className="home-tiles">
        <Section
          level={2}
          landmark
          heading="Runs, last 24h"
          help={FORM_SECTION_HINTS.home.runsToday}
        >
          {home === null ? (
            summary === null && <Skeleton label="Loading run counts…" shape="list" />
          ) : home.runs.total === 0 ? (
            <p className="home-tile__empty">No runs in the last 24 hours.</p>
          ) : (
            <>
              <p className="home-tile__figure">
                <Link to={runsInWindowPath(home.runs.since)}>
                  {home.runs.total} {home.runs.total === 1 ? 'run' : 'runs'}
                </Link>
              </p>
              <ul className="home-tile__list" aria-label="Runs by status">
                {home.runs.byStatus.map((s) => (
                  <li key={s.status}>
                    <Link
                      to={runsInWindowPath(home.runs.since, s.status)}
                      aria-label={`${String(s.count)} ${runStatusLabel(s.status)}`}
                    >
                      <RunStatusPill status={s.status} />{' '}
                      <span className="home-tile__count">{s.count}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Section>

        <Section
          level={2}
          landmark
          heading="Needs attention"
          help={FORM_SECTION_HINTS.home.attention}
        >
          {home === null ? (
            summary === null && <Skeleton label="Loading failures…" shape="list" />
          ) : home.attention.total === 0 ? (
            <p className="home-tile__empty">Nothing failing: every pipeline’s latest run passed.</p>
          ) : (
            <>
              <p className="home-tile__figure">
                {home.attention.total}{' '}
                {home.attention.total === 1 ? 'pipeline failing' : 'pipelines failing'}
              </p>
              <ul className="home-tile__list">
                {home.attention.items.map((a) => (
                  <li key={a.pipelineId}>
                    <OneLine title={a.pipelineName}>
                      <Link to={runDetailPath(a.runId)}>{a.pipelineName}</Link>
                    </OneLine>{' '}
                    <RunStatusPill status={a.status} /> <When ms={a.startedAt} compact />
                  </li>
                ))}
              </ul>
            </>
          )}
        </Section>

        <Section
          level={2}
          landmark
          heading="Next scheduled"
          help={FORM_SECTION_HINTS.home.nextFires}
          actions={<Link to={triggersPath()}>Triggers</Link>}
        >
          {home === null ? (
            summary === null && <Skeleton label="Loading schedules…" shape="list" />
          ) : home.nextFires.length === 0 ? (
            <p className="home-tile__empty">No schedules armed.</p>
          ) : (
            <ul className="home-tile__list">
              {home.nextFires.map((f) => (
                <li key={f.triggerId}>
                  <When ms={f.at} compact />{' '}
                  <OneLine
                    title={`${f.triggerName}${f.pipelineName === null ? '' : ` → ${f.pipelineName}`}`}
                  >
                    {f.pipelineId === null ? (
                      f.triggerName
                    ) : (
                      <Link to={pipelinePath(f.pipelineId)}>
                        {f.triggerName} → {f.pipelineName}
                      </Link>
                    )}
                  </OneLine>
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section
          level={2}
          landmark
          heading="Quota"
          help={FORM_SECTION_HINTS.home.quota}
          actions={<Link to={AI_ACTIVITY_PATH}>AI activity</Link>}
        >
          {quota === null && <Skeleton label="Loading quota…" shape="list" />}
          {quota !== null && 'error' in quota && (
            <p className="home-tile__empty">Quota could not be read: {quota.error}</p>
          )}
          {quota !== null && 'value' in quota && (
            <ul className="home-tile__list">
              {readAccountQuotas(quota.value).map((p) => (
                <QuotaLine key={p.provider} provider={p} />
              ))}
            </ul>
          )}
        </Section>
      </div>

      <Section
        level={2}
        landmark
        heading="Recently edited pipelines"
        help={FORM_SECTION_HINTS.home.recentPipelines}
      >
        {home === null ? (
          summary === null && <Skeleton label="Loading pipelines…" shape="table" />
        ) : home.recentPipelines.length === 0 ? (
          <p className="home-tile__empty">
            No pipelines yet. <Link to={HOME_QUICK_ACTIONS[0].to}>Create one</Link>.
          </p>
        ) : (
          <table className="recent-pipelines" aria-label="Recently edited pipelines">
            <thead>
              <tr>
                <th scope="col">Pipeline</th>
                <th scope="col">Modified</th>
              </tr>
            </thead>
            <tbody>
              {home.recentPipelines.map((p) => (
                <tr key={p.id}>
                  <td>
                    <OneLine title={p.name}>
                      <Link to={pipelinePath(p.id)}>{p.name}</Link>
                    </OneLine>
                  </td>
                  <td>
                    <When ms={p.modifiedAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      {/* #1594 OR40 S6 — Home's sections are the one `Section`, a named
          region each (the e2e reaches them by name), and the runs are a row
          of the one table style rather than a stack of cards. */}
      <Section level={2} landmark heading="Recent runs" help={FORM_SECTION_HINTS.home.recentRuns}>
        {error !== null && (
          <p role="alert" className="error">
            {error.message}
          </p>
        )}

        {/* `items === null` means "the first page has not answered yet" and is
            NOT the same fact as "this workspace has no runs". Rendering the
            empty line while pending would manufacture an absent fact as a
            benign default — the shape of #473, and the reason `usePagedList`
            draws the null/`[]` distinction at all. */}
        {loading && error === null && <Skeleton label="Loading runs…" shape="table" />}

        {runs !== null && runs.length === 0 && error === null && <NoRunsYet />}

        {runs !== null && runs.length > 0 && (
          <table className="recent-runs" aria-label="Recent runs">
            <thead>
              <tr>
                <th scope="col">Pipeline</th>
                <th scope="col">Status</th>
                <th scope="col">Started</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => {
                const version = versionLabel(r.pipelineVersion, r.debug);
                return (
                  <tr key={r.id}>
                    <td>
                      {/* The cell can cut a long name, so the tooltip holds
                          it whole — the Runs grid's pipeline cell does the same. */}
                      <OneLine title={`${r.pipelineName} ${version}`}>
                        <Link to={runDetailPath(r.id)}>
                          {r.pipelineName} <span className="run-version">{version}</span>
                        </Link>
                      </OneLine>
                    </td>
                    <td title={runStatusLabel(r.status)}>
                      <RunStatusPill status={r.status} />
                    </td>
                    {/* Absolute, exactly as the run list renders it. NOT a
                        relative "3m ago": a queued run's `startedAt` is an
                        enqueue placeholder that admission re-stamps, so a
                        relative string would print queue age as a start time. */}
                    <td>
                      <When ms={r.startedAt} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Section>

      {/* #1481 OR32 — a workspace that has never run anything is offered the
          demo, and taken to the pipelines it loaded. Load only: Remove lives on
          the pipelines list, not on the landing page. */}
      {runs !== null && runs.length === 0 && error === null && (
        <DemoPanel allowRemove={false} onChanged={() => void navigate('/author/pipelines')} />
      )}

      <Section level={2} landmark heading="Go to" help={FORM_SECTION_HINTS.home.goTo}>
        <ul className="hub-links">
          {hubs.map((hub) => (
            <li key={hub.id}>
              <Link to={hub.path}>{hub.label}</Link>
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}

/** The first-run checklist, until every step is done. */
function GetStarted({ setup }: { setup: HomeSummary['setup'] }) {
  if (GET_STARTED_STEPS.every((s) => setup[s.key])) return null;
  return (
    <Section level={2} landmark heading="Get started" help={FORM_SECTION_HINTS.home.getStarted}>
      <ol className="home-checklist">
        {GET_STARTED_STEPS.map((s) => {
          const done = setup[s.key];
          return (
            <li key={s.key} data-done={done}>
              <span className="home-checklist__state">{done ? '✓ Done' : 'To do'}</span>{' '}
              <Link to={gettingStartedPath(s.heading)}>{s.label}</Link>
            </li>
          );
        })}
      </ol>
    </Section>
  );
}

/**
 * One provider's quota: each window's used share, or "Unavailable" with the
 * reason — never a 0% for a reading nobody took. A retained older reading is
 * shown only labelled with when it was read.
 */
function QuotaLine({ provider }: { provider: ProviderQuotaReading }) {
  const text = quotaLineText(provider, useDisplayTimeZone());
  // One line each, cut with the whole text as its tooltip; the AI activity
  // page beside it says the rest.
  return (
    <li>
      <OneLine title={text} wide>
        {text}
      </OneLine>
    </li>
  );
}

function windowsText(windows: readonly { label: string; usedPct: number }[]): string {
  return windows.map((w) => `${w.label} ${formatPct(w.usedPct)} used`).join(' · ');
}

/** A provider's quota line, read the same way the AI activity panel reads it. */
function quotaLineText(
  { label, provider, reading }: ProviderQuotaReading,
  zone: DisplayTimeZone,
): string {
  if (reading.kind === 'reading') return `${label}: ${windowsText(reading.windows)}`;
  const unavailable = `${label}: Unavailable. ${quotaUnavailableText(provider, reading.reason)}`;
  if (reading.lastKnown === undefined) return unavailable;
  const readAt = formatTimestamp(reading.generatedAtMs - reading.lastKnown.ageMs, zone);
  return `${unavailable} Last read ${readAt}: ${windowsText(reading.lastKnown.windows)}.`;
}
