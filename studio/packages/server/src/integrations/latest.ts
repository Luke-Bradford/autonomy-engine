import { z } from 'zod';

/**
 * #1418 OR25 — where the latest release of each integration is read from: a
 * JSON document at a URL the host configures (`STUDIO_INTEGRATIONS_LATEST_URL`),
 *
 *   { "versions": { "host_tools/git": { "version": "2.47.0", "changelogUrl": "…" } } }
 *
 * keyed `<concern>/<option>`. OFF when no URL is set, so an airgapped install
 * makes no call; the page then says no latest was checked. Fetched at most
 * once a day; a failed check keeps the last good answer.
 */
export const LATEST_CACHE_MS = 24 * 60 * 60 * 1000;

/** After a failed check, wait this long before trying again. */
const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000;

/** Same bound as the studio update check (`update/check.ts`). */
const FETCH_TIMEOUT_MS = 10_000;

const LatestDocumentSchema = z.object({
  versions: z.record(
    z.string(),
    z.object({ version: z.string().min(1), changelogUrl: z.url().optional() }),
  ),
});

export interface LatestVersion {
  version: string;
  changelogUrl?: string;
}

export interface LatestRead {
  versions: ReadonlyMap<string, LatestVersion>;
  /** When the versions were fetched; `null` before any success. */
  checkedAt: number | null;
}

export interface LatestSource {
  configured: boolean;
  read(): Promise<LatestRead>;
}

export type LatestFetch = (url: string, init?: { signal: AbortSignal }) => Promise<Response>;

export function createLatestSource(deps: {
  url: string | null;
  fetchImpl?: LatestFetch;
  now?: () => number;
}): LatestSource {
  const { url } = deps;
  const fetchImpl: LatestFetch = deps.fetchImpl ?? ((u, init) => fetch(u, init));
  const now = deps.now ?? Date.now;
  let cached: LatestRead = { versions: new Map(), checkedAt: null };
  let lastFailureAt: number | null = null;

  async function refresh(): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url!, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const doc = LatestDocumentSchema.parse(await res.json());
      cached = { versions: new Map(Object.entries(doc.versions)), checkedAt: now() };
      lastFailureAt = null;
    } catch {
      lastFailureAt = now();
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    configured: url !== null,
    async read() {
      if (url === null) return cached;
      const fresh = cached.checkedAt !== null && now() - cached.checkedAt < LATEST_CACHE_MS;
      const backingOff = lastFailureAt !== null && now() - lastFailureAt < RETRY_AFTER_FAILURE_MS;
      if (!fresh && !backingOff) await refresh();
      return cached;
    },
  };
}
