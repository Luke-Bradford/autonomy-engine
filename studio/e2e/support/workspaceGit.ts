import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type APIRequestContext } from '@playwright/test';

/**
 * #1689 — a reading that waits on `POST /api/workspace/git/sync` after a
 * reload, a focus or a navigation. In CI each sync costs 3–6 s against the
 * suite's accumulated workspace (~300 pipelines), and the editor starts up to
 * three overlapping ones of which only the newest is applied, so the default
 * 5 s timeout fails while the product is still right. A tolerance until #1689
 * single-flights the sync; not the fix.
 *
 * #969 — the first reading after *Check for incoming* waits on it too: the
 * check fetches the branch and builds an import preview over the same whole
 * workspace, so it costs what a sync costs. It failed the 5 s default at each
 * of its first readings in CI (#1784's three attempts and main's), and passed
 * in 16 s run alone.
 *
 * #1857 — and so does the first reading after *Import*: the import fetches the
 * branch, parses every managed file and applies it over the whole workspace,
 * queued per owner behind any sync still running. Both workspace-git specs
 * failed there on main (runs 46175365233 and 46328709259: no outcome `status`
 * within 5 s) and passed on the next run.
 */
export const SYNC_SETTLES = { timeout: 20_000 };

/**
 * A scratch `git init --bare` repo for a workspace-git spec to connect to.
 *
 * NOT under `data/e2e`: `reset-state.mjs` wipes that tree, and putting
 * spec-authored content inside it invites a future widening of that delete. The
 * caller removes it in its own teardown.
 */
export function makeBareRepo(prefix = 'studio-git-e2e-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '--bare', '--initial-branch=main', dir], { stdio: 'ignore' });
  return dir;
}

/**
 * Take the workspace out of git mode, for a spec's teardown.
 *
 * Git mode is workspace-wide and the database is shared with every later spec
 * file, so a disconnect that silently fails leaves them all running in a mode
 * they did not ask for. A 404 is the one acceptable failure: the workspace was
 * never connected (the test failed first) or the test already disconnected.
 */
export async function disconnectWorkspaceGit(request: APIRequestContext): Promise<void> {
  const res = await request.delete('/api/workspace/git');
  expect(
    res.ok() || res.status() === 404,
    `disconnecting the workspace: ${String(res.status())} ${await res.text()}`,
  ).toBe(true);
}
