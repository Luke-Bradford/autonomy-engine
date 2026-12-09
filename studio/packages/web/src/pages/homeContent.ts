import type { HomeSummary } from '@autonomy-studio/shared';
import { quickActionPath } from '../lib/quickAction';
import { PIPELINES_PATH } from './author/pipelinePath';
import { helpPathFor } from './help/guidePages';
import { headingSlug } from './help/markdown';

/** #1399 OR8 — what Home links to: its quick actions and first-run checklist. */

export const CONNECTIONS_PATH = '/manage/connections';
export const AI_ACTIVITY_PATH = '/monitor/ai';
const GETTING_STARTED = 'getting-started.md';

/** A section of the guide's getting-started page, by its heading text. */
export function gettingStartedPath(heading: string): string {
  return `${helpPathFor(GETTING_STARTED)}#${headingSlug(heading)}`;
}

/**
 * #1399 OR8 — the first-run checklist: each step's `setup` flag and the
 * getting-started heading it links to (the guide's own numbering).
 */
export const GET_STARTED_STEPS = [
  { key: 'connection', label: 'Create a connection', heading: '2. Add a connection' },
  { key: 'pipeline', label: 'Build a pipeline', heading: '3. Build a pipeline' },
  { key: 'run', label: 'Run it', heading: '4. Run it' },
  { key: 'trigger', label: 'Schedule it', heading: '5. Schedule it' },
] as const satisfies readonly { key: keyof HomeSummary['setup']; label: string; heading: string }[];

/** Home's quick actions: each opens the page's own toolbar action (`?do=`). */
export const HOME_QUICK_ACTIONS = [
  { label: 'New pipeline', to: quickActionPath(PIPELINES_PATH, 'new') },
  { label: 'New connection', to: quickActionPath(CONNECTIONS_PATH, 'new') },
  { label: 'Import', to: quickActionPath(PIPELINES_PATH, 'import') },
] as const;
