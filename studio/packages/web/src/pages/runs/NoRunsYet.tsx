import { Link } from 'react-router';
import { EmptyState } from '../../lib/EmptyState';
import { PIPELINES_PATH } from '../author/pipelinePath';
import { NO_RUNS_YET } from './runFilters';

/**
 * #1398 OR7 — an empty run list, on the Runs page and Home: what is missing,
 * and the way to start a run, which begins at a pipeline.
 */
export function NoRunsYet() {
  return (
    <EmptyState
      title={NO_RUNS_YET.title}
      body={NO_RUNS_YET.body}
      action={<Link to={PIPELINES_PATH}>Open pipelines</Link>}
    />
  );
}
