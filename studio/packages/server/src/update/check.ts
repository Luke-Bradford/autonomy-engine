import {
  BuildInfoSchema,
  ReleaseManifestSchema,
  type BuildInfo,
  type ReleaseManifest,
  type UpdateStatus,
} from '@autonomy-studio/shared';
import { DEV_VERSION } from '../build-info.js';

const RELEASE_DOWNLOAD_BASE =
  'https://github.com/Luke-Bradford/autonomy-engine/releases/latest/download';

/**
 * Where the published manifest for an architecture lives. One manifest per
 * architecture because the artifacts are architecture-specific (`better-sqlite3`
 * is a native addon): the updater must be told about the build that will boot,
 * not the one that happened to be uploaded last. `STUDIO_LATEST_MANIFEST_URL`
 * overrides for tests and forks.
 */
export function latestManifestUrl(arch: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.STUDIO_LATEST_MANIFEST_URL ?? `${RELEASE_DOWNLOAD_BASE}/manifest-${arch}.json`;
}

export type FetchImpl = (url: string, init?: { signal: AbortSignal }) => Promise<Response>;

/**
 * This endpoint is polled by the chrome of every page, so a blackholed
 * github.com must not hold the request open for undici's 300s default —
 * bounded the same way `github-host.ts`'s `request()` bounds its calls, via an
 * `AbortController` timeout threaded into `fetch` as `signal`. 10s is generous
 * for a small static-file GET (the manifest is a few bytes of JSON) while
 * still being far shorter than a page load should ever wait on a purely
 * informational check.
 */
const DEFAULT_TIMEOUT_MS = 10_000;

/** What the feed said: the identity, and the full release when it carries one. */
export interface LatestRelease {
  info: BuildInfo;
  /** `null` for a phase-1 manifest: it names a version but nothing to download. */
  release: ReleaseManifest | null;
}

/**
 * Read the published manifest for `arch`, or `null` when it cannot be read.
 * TOTAL, like the check below: offline, a hang, a non-2xx and a wrong shape all
 * come back as `null` — "could not tell", never a guess.
 */
export async function fetchLatest(
  arch: string,
  fetchImpl: FetchImpl = (url, init) => fetch(url, init),
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<LatestRelease | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // A hang lands here the same way a network error does: `fetch` rejects
    // once the timeout aborts the signal, so both fall into the existing
    // "could not check" path — never a wrong answer.
    const res = await fetchImpl(latestManifestUrl(arch), { signal: controller.signal });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const release = ReleaseManifestSchema.safeParse(body);
    if (release.success) return { info: release.data, release: release.data };
    const info = BuildInfoSchema.safeParse(body);
    return info.success ? { info: info.data, release: null } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Compare the running build against the published one.
 *
 * Runs SERVER-SIDE, not in the browser: it avoids a cross-origin request from the
 * app, and it is where a token would go if the release ever becomes private —
 * neither of which would be true if the page fetched GitHub directly.
 */
export async function checkForUpdate(
  current: BuildInfo,
  fetchImpl: FetchImpl = (url, init) => fetch(url, init),
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<UpdateStatus> {
  const unknown: UpdateStatus = { current, latest: null, updateAvailable: false, notes: null };
  // A dev build has no meaningful version to compare, and its placeholder differs
  // from every release — without this it would show the banner forever.
  if (current.version === DEV_VERSION) return unknown;

  const latest = await fetchLatest(current.arch, fetchImpl, timeoutMs);
  if (latest === null) return unknown;

  return {
    current,
    latest: latest.info,
    updateAvailable: latest.info.version !== current.version,
    notes: latest.release?.notes ?? null,
  };
}
