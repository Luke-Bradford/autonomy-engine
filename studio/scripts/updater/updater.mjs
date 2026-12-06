/**
 * The updater agent (docs/2026-07-30-packaging-and-updates.md, decision 2).
 *
 * A separate launchd job with ONE purpose, and the only component that may
 * replace `app/`. launchd runs it when `state/update-request.json` changes; it
 * reads the request, does the work, writes `state/update-result.json`, and
 * exits. The server never restarts itself and never touches `app/`.
 *
 * Plain Node ESM with no dependencies, because it is installed OUTSIDE `app/`
 * (it has to survive replacing it) and runs on the machine's own Node copy, not
 * the repo's toolchain. It therefore validates requests by hand rather than
 * importing the shared Zod schemas; `updater.test.ts` parses its output with
 * those schemas, which is what keeps the two in step.
 *
 * Every step that can fail BEFORE `app/` is touched (arch, download, checksum,
 * unpack, the bundle's own identity) is ordered ahead of the swap: a refusal
 * there leaves the running install exactly as it was.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { isMain } from './is-main.mjs';
import { layoutFor } from './layout.mjs';

const execFileAsync = promisify(execFile);

const SHA256 = /^[0-9a-f]{64}$/;

/** What went wrong, in words the operator can act on. Thrown, then recorded. */
class UpdateRefused extends Error {}

/**
 * @typedef {object} UpdaterDeps
 * @property {string} arch                         this machine's architecture (`process.arch`)
 * @property {number} healthAttempts               probes before a build is declared dead
 * @property {number} healthIntervalMs
 * @property {() => Date} now
 * @property {(message: string) => void} log
 * @property {(ms: number) => Promise<void>} sleep
 * @property {(url: string, dest: string) => Promise<void>} download
 * @property {(archive: string, destDir: string) => Promise<void>} extract
 * @property {() => Promise<void>} restart
 * @property {() => Promise<boolean>} healthy
 */

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function writeAtomic(path, body) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, path);
}

function parseRequest(raw) {
  if (raw === null || typeof raw !== 'object')
    throw new UpdateRefused('the update request is unreadable');
  if (typeof raw.id !== 'string' || raw.id === '')
    throw new UpdateRefused('the update request has no id');
  if (raw.action !== 'apply' && raw.action !== 'rollback') {
    throw new UpdateRefused(`the update request names an unknown action "${String(raw.action)}"`);
  }
  if (raw.action === 'apply') {
    const to = raw.to;
    if (
      to === null ||
      typeof to !== 'object' ||
      typeof to.version !== 'string' ||
      to.version === '' ||
      typeof to.arch !== 'string' ||
      typeof to.sha256 !== 'string' ||
      !SHA256.test(to.sha256) ||
      typeof to.url !== 'string' ||
      !to.url.startsWith('https://')
    ) {
      throw new UpdateRefused('the update request does not name a downloadable release');
    }
  }
  return raw;
}

async function sha256Of(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/** Swap two sibling directories' names through a third, so neither is ever absent mid-way. */
function exchange(layout) {
  const aside = `${layout.app}.swap`;
  rmSync(aside, { recursive: true, force: true });
  renameSync(layout.app, aside);
  renameSync(layout.appPrevious, layout.app);
  renameSync(aside, layout.appPrevious);
}

/** Probe /health until it answers or the attempts run out. */
async function waitHealthy(deps) {
  for (let attempt = 0; attempt < deps.healthAttempts; attempt += 1) {
    if (await deps.healthy()) return true;
    await deps.sleep(deps.healthIntervalMs);
  }
  return false;
}

/** Restart and wait for health; the one question both directions ask. */
async function restartAndCheck(deps) {
  await deps.restart();
  return waitHealthy(deps);
}

const HOW_TO_ROLL_BACK =
  'To go back to the previous version at any time, use Roll back in the app or POST /api/update/rollback.';

async function doApply(layout, deps, request) {
  const release = request.to;
  if (release.arch !== deps.arch) {
    throw new UpdateRefused(
      `this release is built for ${release.arch} but this machine is ${deps.arch}; refusing to install something that will not boot`,
    );
  }

  const downloads = join(layout.home, 'downloads');
  mkdirSync(downloads, { recursive: true });
  const archive = join(downloads, `${request.id}.tar.gz`);
  const next = join(layout.home, 'app-next');
  rmSync(next, { recursive: true, force: true });

  try {
    deps.log(`downloading ${release.version}`);
    await deps.download(release.url, archive);
    if ((await sha256Of(archive)) !== release.sha256) {
      throw new UpdateRefused(
        'the downloaded file does not match its published checksum, so it was discarded and nothing was changed',
      );
    }

    await deps.extract(archive, next);
    const bundle = readJson(join(next, 'manifest.json'));
    if (bundle === null || bundle.version !== release.version) {
      throw new UpdateRefused(
        `the downloaded bundle identifies itself as ${String(bundle?.version)} rather than ${release.version}, so nothing was changed`,
      );
    }
    if (!existsSync(join(next, 'node'))) {
      throw new UpdateRefused('the downloaded bundle has no Node runtime, so nothing was changed');
    }

    // Past this point app/ changes. Keep exactly one previous generation.
    rmSync(layout.appPrevious, { recursive: true, force: true });
    renameSync(layout.app, layout.appPrevious);
    try {
      renameSync(next, layout.app);
    } catch (err) {
      renameSync(layout.appPrevious, layout.app);
      throw err;
    }
  } finally {
    rmSync(archive, { force: true });
    rmSync(next, { recursive: true, force: true });
  }

  deps.log('restarting');
  if (await restartAndCheck(deps)) return { to: release.version, rolledBack: false, message: null };

  // The new build does not answer. Put the old one back and say so.
  deps.log('new build did not answer /health; restoring the previous one');
  const failed = `${layout.app}.failed`;
  rmSync(failed, { recursive: true, force: true });
  renameSync(layout.app, failed);
  renameSync(layout.appPrevious, layout.app);
  rmSync(failed, { recursive: true, force: true });
  const restored = await restartAndCheck(deps);
  return {
    failed: true,
    to: release.version,
    rolledBack: true,
    message: restored
      ? `Version ${release.version} did not answer /health, so the previous version was restored and is running again.`
      : `Version ${release.version} did not answer /health and the restored previous version did not start either. Check the service log, then reinstall.`,
  };
}

async function doRollback(layout, deps) {
  if (!existsSync(layout.appPrevious)) {
    throw new UpdateRefused('there is no previous version on disk to roll back to');
  }
  const was = readJson(join(layout.app, 'manifest.json'))?.version;
  const target = readJson(join(layout.appPrevious, 'manifest.json'))?.version;
  exchange(layout);
  deps.log('restarting');
  if (await restartAndCheck(deps)) {
    return { to: typeof target === 'string' ? target : null, rolledBack: false, message: null };
  }
  // The older build will not start. Exchange back so the install is as it was.
  exchange(layout);
  await restartAndCheck(deps);
  return {
    failed: true,
    to: typeof target === 'string' ? target : null,
    rolledBack: true,
    message: `The previous version${typeof target === 'string' ? ` (${target})` : ''} did not answer /health, so ${typeof was === 'string' ? was : 'the current version'} was put back.`,
  };
}

/**
 * Handle whatever `state/update-request.json` asks, once.
 *
 * Idempotent: launchd can wake this several times for one request (a rename and
 * a write both change the watched path, and `RunAtLoad` fires on every login),
 * so a request that already has a result is left alone. Never throws for a bad
 * request — an unreadable one is itself an outcome, recorded for the UI.
 *
 * @param {import('../../packages/server/src/update/layout.js').InstallLayout} layout
 * @param {UpdaterDeps} deps
 */
export async function runUpdateRequest(layout, deps) {
  const raw = readJson(layout.requestPath);
  if (raw === null) return;
  if (readJson(layout.resultPath)?.id === raw.id) return;

  const from = readJson(join(layout.app, 'manifest.json'))?.version;
  const finish = (fields) => {
    writeAtomic(
      layout.resultPath,
      `${JSON.stringify(
        {
          id: typeof raw.id === 'string' && raw.id !== '' ? raw.id : 'unknown',
          action: raw.action === 'rollback' ? 'rollback' : 'apply',
          outcome: fields.failed ? 'failed' : 'succeeded',
          from: typeof raw.from === 'string' && raw.from !== '' ? raw.from : (from ?? 'unknown'),
          to: fields.to ?? null,
          finishedAt: deps.now().toISOString(),
          message: fields.message ?? null,
          rolledBack: fields.rolledBack ?? false,
        },
        null,
        2,
      )}\n`,
    );
  };

  try {
    const request = parseRequest(raw);
    const outcome =
      request.action === 'apply'
        ? await doApply(layout, deps, request)
        : await doRollback(layout, deps);
    finish(
      outcome.failed ? { ...outcome, message: `${outcome.message} ${HOW_TO_ROLL_BACK}` } : outcome,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log(`refused: ${message}`);
    finish({
      failed: true,
      message:
        err instanceof UpdateRefused
          ? `${message}.`
          : `The update failed unexpectedly: ${message}.`,
    });
  }
}

/** The real dependencies, for the launchd entry point. */
export function realDeps({ label, port, uid }) {
  return {
    arch: process.arch,
    healthAttempts: 60,
    healthIntervalMs: 1000,
    now: () => new Date(),
    log: (message) => console.log(`[updater] ${message}`),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    async download(url, dest) {
      const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
      if (!res.ok || res.body === null)
        throw new UpdateRefused(`downloading the release failed (HTTP ${res.status})`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
    },
    async extract(archive, destDir) {
      mkdirSync(destDir, { recursive: true });
      await execFileAsync('/usr/bin/tar', ['-xzf', archive, '-C', destDir]);
    },
    async restart() {
      await execFileAsync('/bin/launchctl', ['kickstart', '-k', `gui/${uid}/${label}`]);
    },
    async healthy() {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(2000),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}

/** Run directly by launchd. See `isMain` for why this is not a plain URL comparison. */
if (isMain(import.meta.url)) {
  const home = process.env.STUDIO_HOME;
  if (home === undefined || home === '') {
    console.error('[updater] STUDIO_HOME is not set');
    process.exit(1);
  }
  const deps = realDeps({
    label: process.env.STUDIO_SERVICE_LABEL ?? 'com.autonomy.studio',
    port: Number(process.env.STUDIO_PORT ?? 8788),
    uid: process.getuid?.() ?? 0,
  });
  runUpdateRequest(layoutFor(home), deps).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
