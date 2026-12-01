import { useEffect, useState } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { useLatestSearchParams } from '../../lib/useLatestSearchParams';
import { useStore } from 'zustand';
import type { Pipeline } from '@autonomy-studio/shared';
import { ApiError } from '../../api/client';
import { getPipeline } from '../../api/pipelines';
import { pipelinesStore, type PipelinesStore } from '../../stores/pipelinesStore';
import { PipelineCanvas } from '../pipeline/PipelineCanvas';
import { prefetchCanvasReads } from '../pipeline/canvasPrefetch';
import { useShellLabel } from '../../shell/shellLabel';
import { PIPELINES_PATH, readOpenNode, readOpenVersion } from './pipelinePath';
import { PageHeader } from '../../lib/PageHeader';
import { Skeleton } from '../../lib/Skeleton';

/**
 * Reads `:pipelineId` out of the URL, resolves the pipeline, and hands both to
 * the canvas (U4).
 *
 * Before U4 the open pipeline was LOCAL state inside `PipelinesPage`, so the
 * canvas had no address: it could not be linked to, bookmarked, or reached from
 * the Factory resources tree, and Back left it. The route is the same shape
 * `runs`/`:runId` already uses, and for the same reasons:
 *
 * 1. `key={pipelineId}` — `PipelineCanvas` holds per-pipeline working state (an
 *    unsaved graph), and React Router REUSES a route component instance when
 *    only a param changes. Without the key, clicking a second pipeline in the
 *    tree would keep the first one's edits mounted under the new id.
 * 2. NO `decodeURIComponent` — `useParams` returns params already decoded, and
 *    `pipelinePath()` is what encoded them.
 *
 * The pipeline is fetched BY ID rather than looked up in `pipelinesStore`: a
 * deep link must not wait on the page-walked list, and a 404 here is a real
 * answer ("no such pipeline, or not yours") rather than "not in the list yet".
 * The store is then read as an OVERLAY for the NAME alone (#720), so a rename
 * in the tree reaches an open canvas — see `liveName` below.
 */
export function PipelineCanvasRoute({ store = pipelinesStore }: { store?: PipelinesStore } = {}) {
  const { pipelineId } = useParams();
  const [searchParams] = useLatestSearchParams();
  // The route only matches with a non-empty `:pipelineId`, so this is defensive.
  if (!pipelineId) return <Navigate to={PIPELINES_PATH} replace />;
  return (
    <CanvasFor
      key={pipelineId}
      pipelineId={pipelineId}
      openVersion={readOpenVersion(searchParams)}
      openNode={readOpenNode(searchParams)}
      store={store}
    />
  );
}

function CanvasFor({
  pipelineId,
  openVersion,
  openNode,
  store,
}: {
  pipelineId: string;
  openVersion: number | undefined;
  openNode: string | undefined;
  store: PipelinesStore;
}) {
  const [pipeline, setPipeline] = useState<Pipeline | null>(null);
  const [error, setError] = useState<{ message: string; missing: boolean } | null>(null);

  // #720 — the LIVE name, if the shared list knows this pipeline.
  //
  // The fetch below answers once, at mount. The Factory resources pane is
  // mounted at the same time over the same list, so renaming there left the two
  // views disagreeing about exactly the fact `pipelinesStore` exists to keep in
  // step — the canvas heading kept the OLD name until a reload. Subscribing here
  // (the selector returns a string, so this re-renders only when the NAME
  // changes, not on every list refresh) settles it.
  //
  // It is an OVERLAY, not a replacement: `undefined` when the store is `idle` or
  // has not paged to this row, which is the normal state of a deep link. The
  // fetch stays the authority for "does this pipeline exist, and is it yours" —
  // a 404 is a real answer, "not in the list yet" is not.
  const liveName = useStore(store, (s) => s.pipelines.find((p) => p.id === pipelineId)?.name);

  // #1392 — the breadcrumb and tab title read this pipeline's name, and follow
  // the #720 live overlay so a rename reaches them too.
  useShellLabel(pipeline ? (liveName ?? pipeline.name) : undefined);

  // Promise-callback form, keeping setState off the synchronous effect body
  // (React's `set-state-in-effect` guidance) — as the canvas's own load does.
  useEffect(() => {
    const ctrl = new AbortController();
    // #720 — the canvas's own reads start NOW, beside this fetch, not after it.
    prefetchCanvasReads(pipelineId);
    getPipeline(pipelineId, ctrl.signal)
      .then(setPipeline)
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setError({
          message: err instanceof Error ? err.message : String(err),
          missing: err instanceof ApiError && err.status === 404,
        });
      });
    return () => ctrl.abort();
  }, [pipelineId]);

  if (error) {
    return (
      <section aria-labelledby="pipeline-missing-heading">
        {/* A deleted-or-never-existed pipeline is not a fault, and saying
            "error" for it would send the user looking for a broken server.
            Anything else IS a fault and keeps its message. */}
        <PageHeader
          title={error.missing ? 'Pipeline not found' : 'Could not open pipeline'}
          headingId="pipeline-missing-heading"
        />
        <p className="error" role="alert">
          {error.missing ? `No pipeline with id ${pipelineId}.` : error.message}
        </p>
        <p>
          <Link to={PIPELINES_PATH}>Back to pipelines</Link>
        </p>
      </section>
    );
  }

  // Nothing to draw yet. The canvas needs the NAME to render its heading, and a
  // placeholder heading that is later replaced reads as a flicker of the wrong
  // pipeline — worse than a moment of "Loading".
  if (!pipeline) return <Skeleton label="Loading pipeline…" shape="canvas" />;

  return (
    <PipelineCanvas
      pipelineId={pipeline.id}
      pipelineName={liveName ?? pipeline.name}
      openVersion={openVersion}
      openNode={openNode}
      /* #907 — the canvas warns on an archived pipeline (every save is
         refused). The fetched row is the authority: unlike the NAME, `archived`
         has no live overlay, because `pipelinesStore` lists only un-archived
         pipelines by default and so cannot answer "is this one archived". */
      archived={pipeline.archived}
      /* #1397 — both acts change which pipelines the side pane lists (it
         holds un-archived ones only), so the shared list is refreshed after
         each. The archive hands back its ROW: the refresh drops this pipeline
         from the store, and with it the name overlay above. */
      onUnarchived={() => {
        setPipeline((p) => (p === null ? p : { ...p, archived: false }));
        void store.getState().refresh();
      }}
      onArchived={(archivedRow) => {
        setPipeline(archivedRow);
        void store.getState().refresh();
      }}
    />
  );
}
