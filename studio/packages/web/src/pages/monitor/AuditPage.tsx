import { useCallback } from 'react';
import type { WorkspaceEventRow } from '@autonomy-studio/shared';
import { fetchWorkspaceAuditPage } from '../../api/workspaceAudit';
import { PAGE_STALLED_LABEL, usePagedList } from '../../hooks/usePagedList';
import { describeWorkspaceEvent } from './describeWorkspaceEvent';
import { When } from '../../lib/When';
import { PageHeader } from '../../lib/PageHeader';
import { OneLine } from '../../lib/OneLine';
import { Skeleton } from '../../lib/Skeleton';
import { useVirtualRows, type VirtualRows } from '../../lib/useVirtualRows';
import { VirtualPad } from '../../lib/VirtualPad';
import { gappedRows } from '../../lib/gappedRows';
import { Status } from '../../shell/announcer';

/** When, Who, What happened. */
const AUDIT_COLUMNS = 3;
/** One line per entry (`OneLine`); the estimate for rows not yet measured. */
const AUDIT_ROW_HEIGHT = 36;

/**
 * #1075 — Monitor › Audit: the workspace's own history.
 *
 * The log (#3 G6a) records the workspace mutations that row state alone cannot
 * answer historically — who connected the repo, when a pipeline was archived
 * and what triggers that disabled, what an import brought in and from which
 * commit, which version was published as active. Every one of those writers
 * shipped with G6a/G6c/#907 and the read route with them; nothing in the app
 * ever called it, so the history existed and was unreadable.
 *
 * WHY MONITOR, not Manage. The events are all mutations of MANAGE resources, so
 * that hub was the tempting home — but the overview spec files this surface
 * under "T13 monitor surfaces" (`docs/2026-07-14-foundation-overview.md`:
 * *"event-source workspace mutations + publish history for non-version
 * audit"*), and the hub split it describes is by ACT: Manage is where you
 * change the workspace, Monitor is where you read what has happened to it. An
 * audit log is only ever read. It sits beside Runs (what each execution did)
 * and AI activity (what the models did) as the third answer to "what happened".
 *
 * READ-ONLY, and PAGED since #1076. It shipped on `usePolledResource`, which
 * owns one value a later fetch replaces; this page's value accumulates instead
 * — a page of newest entries, then older ones on demand — so it uses
 * `usePagedList`, whose docblock states the split between the three load
 * shapes. There is still no mutation on this page and there never should be; an
 * append-only log with a button that changed it would not be an audit log. No
 * polling either: the log only moves when the operator acts elsewhere in the
 * app, so a timer would issue requests for a page that cannot have changed
 * since they last looked at it.
 *
 * NEWEST FIRST, DECIDED BY THE SERVER (#1076). This page used to walk the log
 * to its end and reverse it client-side, because the route was ascending-only.
 * It now asks for `order=desc` and renders what arrives: the newest page costs
 * one request no matter how long the history is. The order is exact rather than
 * approximate in either design — `seq` is the per-owner append order, and it is
 * `seq` the server sorts on, not the wall-clock `createdAt`.
 */
export function AuditPage() {
  const fetchPage = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => fetchWorkspaceAuditPage(cursor, signal),
    [],
  );
  const { items, error, loading, busy, stalled, hasMore, lastUpdatedAt, loadMore, refresh } =
    usePagedList(fetchPage);
  // #1411 OR20 — the log only grows as older pages load; past a hundred
  // entries only the rows in view are drawn.
  const {
    attachBody: auditAttachBody,
    indexes: auditIndexes,
    gapBefore: auditGapBefore,
    padTop: auditPadTop,
    padBottom: auditPadBottom,
    rowCount: auditRowCount,
    rowProps: auditRowProps,
  } = useVirtualRows({ count: items?.length ?? 0, rowHeight: AUDIT_ROW_HEIGHT });

  return (
    <section aria-labelledby="audit-heading">
      <PageHeader title="Audit" headingId="audit-heading">
        {/* Named, like every other refresh control in the app ("Refresh
            quota", "Refresh diagnostics") — a bare "Refresh" makes the reader
            infer the target. Disabled while ANY request is in flight, which
            since #1076 includes a refresh and an older page: `usePagedList` is
            latest-wins rather than drop-the-new, so a second click would abort
            and re-issue a request that was already on its way — until that
            request has STALLED (#1529), when a retry is the only way out short
            of reloading the page. The status is always mounted so its text is
            announced when it appears. */}
        <button type="button" onClick={refresh} disabled={busy && !stalled}>
          Refresh audit log
        </button>
        <Status as="span">{stalled ? PAGE_STALLED_LABEL : ''}</Status>
      </PageHeader>

      <p className="page-hint">
        What has happened to this workspace: repositories connected, pipelines archived and
        restored, imports applied, versions published. Runs are not here — a run is what a pipeline
        did, and lives under Runs.
      </p>

      {/* The two failures are worded apart because they are different news: one
          means there is no history on screen, the other means the history on
          screen is real and merely stops short of where the reader asked. */}
      {error !== null && (
        <p role="alert" className="error">
          {error.scope === 'more'
            ? `Could not load older entries: ${error.message}`
            : `Could not load the audit log: ${error.message}`}
        </p>
      )}

      {loading && error === null && <Skeleton label="Loading the audit log…" shape="table" />}

      {/* Suppressed while an error is showing. Both sentences can be true at
          once — the log WAS empty as of the last good read, and the refresh
          then failed — but printed together they read as one confused message,
          and the reader cannot tell which one is the news. The alert wins: it
          is the newer fact, and it is the one that says the screen is not
          current. */}
      {items !== null && items.length === 0 && error === null && (
        <Status className="notice">
          Nothing has happened to this workspace yet. Connecting a repository, archiving a pipeline
          or applying an import records an entry here.
        </Status>
      )}

      {items !== null && items.length > 0 && (
        <table aria-rowcount={auditRowCount}>
          <caption className="visually-hidden">
            Workspace audit log, most recent entry first
          </caption>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Who</th>
              <th scope="col">What happened</th>
            </tr>
          </thead>
          <tbody ref={auditAttachBody}>
            <VirtualPad height={auditPadTop} columns={AUDIT_COLUMNS} />
            {gappedRows(
              auditIndexes,
              auditGapBefore,
              AUDIT_COLUMNS,
              (i) => items[i]!.id,
              (i) => (
                <AuditRow row={items[i]!} rowProps={auditRowProps(i)} />
              ),
            )}
            <VirtualPad height={auditPadBottom} columns={AUDIT_COLUMNS} />
          </tbody>
        </table>
      )}

      {/* Rendered only when the server said there IS an older page. An
          always-present button that sometimes did nothing would make the end of
          the log indistinguishable from a log that had stopped loading — and
          the end of the history is exactly the fact a reader is checking. */}
      {hasMore && (
        <button type="button" onClick={loadMore} disabled={busy}>
          Load older entries
        </button>
      )}

      {lastUpdatedAt !== null && (
        <p className="page-hint">
          Audit log as of <When ms={lastUpdatedAt} />.
        </p>
      )}
    </section>
  );
}

function AuditRow({
  row,
  rowProps,
}: {
  row: WorkspaceEventRow;
  rowProps: ReturnType<VirtualRows['rowProps']>;
}) {
  const { summary, detail } = describeWorkspaceEvent(row.payload);
  const hasDetail = detail !== null && detail !== '';
  return (
    <tr {...rowProps}>
      <td>
        <When ms={row.createdAt} />
      </td>
      {/* The actor is a single local principal today, so this column reads the
          same on every row. It stays because the field is half the log's reason
          to exist ("who?") and a column added later would leave the history
          before it unattributed — the page hint does not claim more than the
          one principal the server currently stamps. */}
      <td>{row.payload.by}</td>
      <td>
        <OneLine wide title={hasDetail ? `${summary} — ${detail}` : summary}>
          {summary}
          {hasDetail && <span className="audit-detail"> — {detail}</span>}
        </OneLine>
      </td>
    </tr>
  );
}
