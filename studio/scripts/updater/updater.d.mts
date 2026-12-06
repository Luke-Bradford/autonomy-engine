/**
 * Hand-written declaration for `updater.mjs`, for the same reason as
 * `write-manifest.d.mts`: the script stays dependency-free JS that runs outside
 * the repo's toolchain, while the server package's typecheck still gets a real
 * signature to check its test against.
 */
import type { InstallLayout } from '../../packages/server/src/update/layout.js';

export interface UpdaterDeps {
  arch: string;
  healthAttempts: number;
  healthIntervalMs: number;
  now: () => Date;
  log: (message: string) => void;
  sleep: (ms: number) => Promise<void>;
  download: (url: string, dest: string) => Promise<void>;
  extract: (archive: string, destDir: string) => Promise<void>;
  restart: () => Promise<void>;
  healthy: () => Promise<boolean>;
}

export function runUpdateRequest(layout: InstallLayout, deps: UpdaterDeps): Promise<void>;
export function realDeps(opts: { label: string; port: number; uid: number }): UpdaterDeps;
