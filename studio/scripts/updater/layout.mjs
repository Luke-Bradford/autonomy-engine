import { join } from 'node:path';

/**
 * The paths of an install rooted at `home` — the same shape as the server's
 * `update/layout.ts`. Duplicated rather than imported because this ships beside
 * the updater, outside `app/` and outside the TypeScript build; the server's
 * `updater.test.ts` builds its fixtures from the server's copy, so the two
 * cannot drift apart unnoticed.
 */
export function layoutFor(home) {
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
