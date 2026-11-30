import { useEffect, useMemo, useRef, useState } from 'react';
import {
  INTEGRATION_VERSION_STATUS_LABELS,
  type IntegrationChoices,
  type IntegrationConcernView,
  type IntegrationOptionView,
  type IntegrationsResponse,
} from '@autonomy-studio/shared';
import { getIntegrations, putIntegrations } from '../api/integrations';
import { messageOf } from '../api/client';
import { useGuardedLoad, type GuardedHandlers } from '../hooks/useGuardedLoad';
import { LabelledControl } from '../lib/LabelledControl';
import { PageHeader } from '../lib/PageHeader';
import { Section } from '../lib/Section';
import { When } from '../lib/When';
import { Skeleton } from '../lib/Skeleton';

/** The section's `?` where the concern has no bring-your-own seam yet. */
const NO_SEAM_HELP =
  'Which option this workspace uses, and the version of each found on this server.';

/** The stored document the view was built from: what the next PUT starts from. */
function choicesOf(view: IntegrationsResponse): IntegrationChoices {
  const choices: IntegrationChoices = { overrides: {}, disabled: {} };
  for (const c of view.concerns) {
    if (c.override !== null) choices.overrides[c.concern] = c.override;
    const off = c.options.filter((o) => !o.enabled).map((o) => o.id);
    if (off.length > 0) choices.disabled[c.concern] = off;
  }
  return choices;
}

function StatusCell({ option }: { option: IntegrationOptionView }) {
  return (
    <td>
      <span className={`integration-status integration-status--${option.status}`}>
        {INTEGRATION_VERSION_STATUS_LABELS[option.status]}
      </span>
      {option.changelogUrl !== null && (
        <>
          {' '}
          <a href={option.changelogUrl} target="_blank" rel="noreferrer">
            Changelog
          </a>
        </>
      )}
    </td>
  );
}

function ConcernSection({
  concern,
  onPick,
  onToggle,
}: {
  concern: IntegrationConcernView;
  onPick: (optionId: string | null) => void;
  onToggle: (optionId: string, enabled: boolean) => void;
}) {
  const shippedDefault = concern.options.find((o) => o.id === concern.defaultOption);
  return (
    <Section level={2} landmark heading={concern.label} help={concern.byo ?? NO_SEAM_HELP}>
      {shippedDefault !== undefined && (
        <div className="field-form">
          <LabelledControl label="Default" hint={`Shipped default: ${shippedDefault.label}`}>
            {(id, hintId) => (
              <select
                id={id}
                aria-describedby={hintId}
                value={concern.override ?? ''}
                onChange={(e) => onPick(e.target.value === '' ? null : e.target.value)}
              >
                <option value="">{`${shippedDefault.label} (shipped default)`}</option>
                {concern.options
                  .filter((o) => o.id !== concern.defaultOption && o.enabled)
                  .map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label}
                    </option>
                  ))}
              </select>
            )}
          </LabelledControl>
        </div>
      )}
      <table className="integration-table">
        <caption className="visually-hidden">{`${concern.label}: options and versions`}</caption>
        <thead>
          <tr>
            <th scope="col">Option</th>
            <th scope="col">Enabled</th>
            <th scope="col" className="num">
              Installed
            </th>
            <th scope="col">Supported</th>
            <th scope="col" className="num">
              Latest
            </th>
            <th scope="col">Version status</th>
          </tr>
        </thead>
        <tbody>
          {concern.options.map((o) => (
            <tr key={o.id}>
              <th scope="row">
                {o.label}
                {o.id === concern.effective && (
                  <span className="integration-in-use"> (in use)</span>
                )}
              </th>
              <td>
                {o.canDisable ? (
                  <input
                    type="checkbox"
                    aria-label={`${o.label} enabled`}
                    checked={o.enabled}
                    onChange={(e) => onToggle(o.id, e.target.checked)}
                  />
                ) : (
                  'Always on'
                )}
              </td>
              <td className="num">{o.installed ?? '—'}</td>
              <td>{o.supportedRange ?? 'Any'}</td>
              <td className="num">{o.latest ?? '—'}</td>
              <StatusCell option={o} />
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

/**
 * #1418 OR25 — `#/settings/integrations`. The page answers: which option does
 * this workspace use for each pluggable concern, and is each piece installed on
 * this server current?
 *
 * One section per concern: its default with a picker to override it, then its
 * options with whether each is on, the version found on this server, the range
 * studio supports, the latest release (when a latest-version source is set) and
 * the standing that follows from those. Saved on change; each save is built
 * from the last document sent or received, as the Settings page does, so two
 * quick changes do not undo each other.
 */
export function IntegrationsPage() {
  const [view, setView] = useState<IntegrationsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef<IntegrationChoices | null>(null);
  const confirmed = useRef<IntegrationChoices | null>(null);
  const guarded = useGuardedLoad();
  const handlers = useMemo<GuardedHandlers<IntegrationsResponse>>(
    () => ({
      onData: (answer) => {
        const choices = choicesOf(answer);
        latest.current = choices;
        confirmed.current = choices;
        setView(answer);
        setError(null);
      },
      onError: (cause) => {
        latest.current = confirmed.current;
        setError(messageOf(cause));
      },
    }),
    [],
  );

  useEffect(() => {
    void guarded(getIntegrations, handlers);
  }, [guarded, handlers]);

  const save = (change: (draft: IntegrationChoices) => void) => {
    if (latest.current === null) return;
    const next: IntegrationChoices = structuredClone(latest.current);
    change(next);
    latest.current = next;
    void guarded(() => putIntegrations(next), handlers);
  };

  return (
    <>
      <PageHeader title="Integrations" />
      {error !== null && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {view === null && error === null && <Skeleton label="Loading integrations…" shape="table" />}
      {view !== null && (
        <>
          <p className="integration-latest-source">
            {view.latestSource.configured ? (
              view.latestSource.checkedAt !== null ? (
                <>
                  Latest versions checked <When ms={view.latestSource.checkedAt} />.
                </>
              ) : (
                'Latest versions could not be checked yet.'
              )
            ) : (
              'Latest versions are not checked: no version source is set (STUDIO_INTEGRATIONS_LATEST_URL).'
            )}
          </p>
          {view.concerns.map((concern) => (
            <ConcernSection
              key={concern.concern}
              concern={concern}
              onPick={(optionId) =>
                save((draft) => {
                  if (optionId === null) delete draft.overrides[concern.concern];
                  else draft.overrides[concern.concern] = optionId;
                })
              }
              onToggle={(optionId, enabled) =>
                save((draft) => {
                  const off = new Set(draft.disabled[concern.concern] ?? []);
                  if (enabled) off.delete(optionId);
                  else off.add(optionId);
                  if (off.size === 0) delete draft.disabled[concern.concern];
                  else draft.disabled[concern.concern] = [...off];
                })
              }
            />
          ))}
        </>
      )}
    </>
  );
}
