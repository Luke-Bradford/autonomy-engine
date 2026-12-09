import { lazyPage } from './lazyPage';

/**
 * #1411 OR20 — every routed page, loaded on demand.
 *
 * #698 split only the canvas (React Flow is reachable from it alone) and noted
 * that the other pages "would each buy back single-digit kB for a Suspense
 * boundary apiece" (the note in `vite.config.ts`). By OR20 they had grown, and
 * the user guide alone (`guidePages`, 260.77 kB raw) sat on first paint.
 *
 * MEASURED — the sum of the JS `dist/index.html` loads before any page, built
 * with `origin/main`'s `routes.tsx` restored and then with this file:
 * 1,653,090 -> 1,204,474 bytes raw (-27%), ~478 -> ~350 kB gzip. The entry
 * chunk alone fell 419.57 -> 201.99 kB raw; react-dom now sits in its own
 * `client` chunk (419.08 kB) rather than in a shared one Rollup named after an
 * app module. The first page then costs its own chunk (Home is a few kB).
 *
 * The `<Suspense>` boundary is in `AppShell`, inside `<main>`, so a page load
 * swaps the workspace for a skeleton and leaves the chrome painted.
 *
 * The named exports are picked off each module because `lazy()` needs a
 * component and this codebase exports by name. `LegacyRunRedirect` stays eager:
 * it renders nothing but a `<Navigate>`.
 */
export const HomePage = lazyPage(() => import('./HomePage').then((m) => m.HomePage));
export const ConnectionsPage = lazyPage(() =>
  import('./ConnectionsPage').then((m) => m.ConnectionsPage),
);
export const DatasetsPage = lazyPage(() => import('./DatasetsPage').then((m) => m.DatasetsPage));
export const DatasetDetailRoute = lazyPage(() =>
  import('./datasets/DatasetDetailRoute').then((m) => m.DatasetDetailRoute),
);
export const SecretsPage = lazyPage(() => import('./SecretsPage').then((m) => m.SecretsPage));
export const GlobalParamsPage = lazyPage(() =>
  import('./GlobalParamsPage').then((m) => m.GlobalParamsPage),
);
export const PipelinesPage = lazyPage(() => import('./PipelinesPage').then((m) => m.PipelinesPage));
export const PipelineCanvasRoute = lazyPage(() =>
  import('./author/PipelineCanvasRoute').then((m) => m.PipelineCanvasRoute),
);
export const TriggersPage = lazyPage(() => import('./TriggersPage').then((m) => m.TriggersPage));
export const WorkspaceGitPage = lazyPage(() =>
  import('./WorkspaceGitPage').then((m) => m.WorkspaceGitPage),
);
export const SettingsPage = lazyPage(() => import('./SettingsPage').then((m) => m.SettingsPage));
export const IntegrationsPage = lazyPage(() =>
  import('./IntegrationsPage').then((m) => m.IntegrationsPage),
);
export const RunsPage = lazyPage(() => import('./runs/RunsPage').then((m) => m.RunsPage));
export const RunDetailRoute = lazyPage(() =>
  import('./runs/RunDetailRoute').then((m) => m.RunDetailRoute),
);
export const AiActivityPage = lazyPage(() =>
  import('./monitor/AiActivityPage').then((m) => m.AiActivityPage),
);
export const AuditPage = lazyPage(() => import('./monitor/AuditPage').then((m) => m.AuditPage));
export const AlertsPage = lazyPage(() => import('./monitor/AlertsPage').then((m) => m.AlertsPage));
export const NotFoundPage = lazyPage(() => import('./NotFoundPage').then((m) => m.NotFoundPage));
export const HelpPage = lazyPage(() => import('./help/HelpPage').then((m) => m.HelpPage));

const ALL_PAGES = [
  HomePage,
  ConnectionsPage,
  DatasetsPage,
  DatasetDetailRoute,
  SecretsPage,
  GlobalParamsPage,
  PipelinesPage,
  PipelineCanvasRoute,
  TriggersPage,
  WorkspaceGitPage,
  SettingsPage,
  IntegrationsPage,
  RunsPage,
  RunDetailRoute,
  AiActivityPage,
  AuditPage,
  AlertsPage,
  NotFoundPage,
  HelpPage,
];

/**
 * Load every page's chunk. Tests that mount the real route tree await this at
 * module scope (see `routes.test.tsx` for why not in a hook), so each case
 * renders its page in the first pass instead of racing a cold `import()`.
 *
 * ONE AT A TIME, not `Promise.all`. Nineteen imports in flight together share
 * modules (`api/runs`, the stores), and under a loaded test run vitest
 * evaluated such a module twice: the run page then held a second instance of
 * the mocked API, and a case that re-mocked `getRunDetail` was never called
 * (measured: `routes.test.tsx`'s remount case failed every time beside
 * `pages/runs`, and passed alone). In sequence each shared module is loaded
 * once, by the first page that needs it.
 */
export async function preloadAllPages(): Promise<void> {
  for (const page of ALL_PAGES) await page.preload();
}
