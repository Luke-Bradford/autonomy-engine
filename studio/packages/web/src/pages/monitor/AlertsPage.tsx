import { useCallback } from 'react';
import { Link } from 'react-router';
import type { AlertDeliveryView, AlertEvent, AlertDeliveryStatus } from '@autonomy-studio/shared';
import { fetchAlertDeliveriesPage } from '../../api/alerts';
import { PAGE_STALLED_LABEL, usePagedList } from '../../hooks/usePagedList';
import { When } from '../../lib/When';
import { PageHeader } from '../../lib/PageHeader';
import { OneLine } from '../../lib/OneLine';
import { Skeleton } from '../../lib/Skeleton';
import { shortId } from '../../lib/ids';
import { Status } from '../../shell/announcer';

/**
 * #1402 OR11 — Monitor › Alerts: every alert sent, newest first, and whether
 * it got through. The question the page answers: "did anyone get told, and if
 * not, why?"
 *
 * Read-only, paged like Audit (`usePagedList`). Rules and channels are made
 * through the API for now (`/api/alerts/rules`, `/api/alerts/channels`); this
 * page only reads the log.
 */
const ALERT_EVENT_LABEL: Record<AlertEvent, string> = {
  failed: 'Run failed',
  recovered: 'Recovered',
  long_running: 'Running long',
};

const ALERT_STATUS_LABEL: Record<AlertDeliveryStatus, string> = {
  pending: 'Sending',
  sent: 'Sent',
  failed: 'Not sent',
};

const CHANNEL_KIND_LABEL: Record<AlertDeliveryView['channelKind'], string> = {
  webhook: 'Webhook',
  slack: 'Slack',
  email: 'Email',
};

export function AlertsPage() {
  const fetchPage = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => fetchAlertDeliveriesPage(cursor, signal),
    [],
  );
  const { items, error, loading, busy, stalled, hasMore, lastUpdatedAt, loadMore, refresh } =
    usePagedList(fetchPage);

  return (
    <section aria-labelledby="alerts-heading">
      <PageHeader title="Alerts" headingId="alerts-heading">
        <button type="button" onClick={refresh} disabled={busy && !stalled}>
          Refresh alerts
        </button>
        <Status as="span">{stalled ? PAGE_STALLED_LABEL : ''}</Status>
      </PageHeader>

      <p className="page-hint">
        Each alert sent when a run failed, recovered or ran long, and whether it got through.
      </p>

      {error !== null && (
        <p role="alert" className="error">
          {error.scope === 'more'
            ? `Could not load older alerts: ${error.message}`
            : `Could not load alerts: ${error.message}`}
        </p>
      )}

      {loading && error === null && <Skeleton label="Loading alerts…" shape="table" />}

      {items !== null && items.length === 0 && error === null && (
        <Status className="notice">
          No alerts have been sent. Add an alert rule through the API, and each send will be listed
          here.
        </Status>
      )}

      {items !== null && items.length > 0 && (
        <table>
          <caption className="visually-hidden">Alerts sent, most recent first</caption>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Alert</th>
              <th scope="col">Pipeline</th>
              <th scope="col">Run</th>
              <th scope="col">Rule</th>
              <th scope="col">Sent to</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {items.map((row) => (
              <AlertRow key={row.id} row={row} />
            ))}
          </tbody>
        </table>
      )}

      {hasMore && (
        <button type="button" onClick={loadMore} disabled={busy}>
          Load older alerts
        </button>
      )}

      {lastUpdatedAt !== null && (
        <p className="page-hint">
          Alerts as of <When ms={lastUpdatedAt} />.
        </p>
      )}
    </section>
  );
}

/** The status cell: the word, the attempt count when there was more than one, and why a send failed. */
function alertStatusText(row: AlertDeliveryView): string {
  const label = ALERT_STATUS_LABEL[row.status];
  const tries = row.attempts > 1 ? ` after ${String(row.attempts)} tries` : '';
  if (row.status === 'failed') {
    return row.lastError === null ? `${label}${tries}` : `${label}${tries}: ${row.lastError}`;
  }
  return `${label}${tries}`;
}

function AlertRow({ row }: { row: AlertDeliveryView }) {
  const status = alertStatusText(row);
  return (
    <tr>
      <td>
        <When ms={row.createdAt} />
      </td>
      <td>{ALERT_EVENT_LABEL[row.event]}</td>
      <td>
        <OneLine title={row.pipelineName ?? ''}>{row.pipelineName ?? '—'}</OneLine>
      </td>
      <td>
        <Link to={`/monitor/runs/${row.runId}`}>{shortId(row.runId)}</Link>
      </td>
      <td>
        <OneLine title={row.ruleName}>{row.ruleName}</OneLine>
      </td>
      <td>
        <OneLine title={`${CHANNEL_KIND_LABEL[row.channelKind]}: ${row.channelName}`}>
          {CHANNEL_KIND_LABEL[row.channelKind]}: {row.channelName}
        </OneLine>
      </td>
      <td className={row.status === 'failed' ? 'error' : undefined}>
        <OneLine title={status}>{status}</OneLine>
      </td>
    </tr>
  );
}
