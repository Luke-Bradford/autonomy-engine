import { join } from 'node:path';

/**
 * Where a packaged install keeps its pieces (docs/2026-07-30-packaging-and-updates.md,
 * "Installation layout"). Code and state are separate directories, which is what
 * makes replacing `app/` wholesale safe: nothing under `state/` is ever touched
 * by an update.
 *
 * The request and result markers live IN `state/` (the design's apply flow says
 * `state/update-request.json`): the server already owns that directory, so it
 * needs no write access to the install root, and the updater agent — which owns
 * `app/` and `app-previous/` — only ever writes the result there.
 */
export interface InstallLayout {
  home: string;
  app: string;
  appPrevious: string;
  state: string;
  requestPath: string;
  resultPath: string;
}

export function layoutFor(home: string): InstallLayout {
  const state = join(home, 'state');
  return {
    home,
    app: join(home, 'app'),
    appPrevious: join(home, 'app-previous'),
    state,
    requestPath: join(state, 'update-request.json'),
    resultPath: join(state, 'update-result.json'),
  };
}

/**
 * The layout of a PACKAGED install, or `null` for anything else. `STUDIO_HOME` is
 * set by the launchd plist the installer writes and by nothing else, so a dev
 * checkout, a Docker container and `pnpm preview` all resolve to `null` — and the
 * apply/rollback routes refuse there rather than writing a marker no agent is
 * watching.
 */
export function resolveInstallLayout(env: NodeJS.ProcessEnv): InstallLayout | null {
  const home = env.STUDIO_HOME;
  if (home === undefined || home.trim() === '') return null;
  return layoutFor(home);
}
