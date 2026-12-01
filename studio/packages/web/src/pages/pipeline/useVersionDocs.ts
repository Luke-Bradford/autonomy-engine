import { useCallback, useEffect, useRef, useState } from 'react';
import type { PipelineVersion } from '@autonomy-studio/shared';
import { messageOf } from '../../api/client';
import { getPipelineVersion } from '../../api/pipelines';

/** One version's doc as the editor holds it. */
export type VersionDocLoad =
  | { status: 'loading' }
  | { status: 'ready'; doc: PipelineVersion }
  | { status: 'error'; message: string };

/**
 * #1410 OR19 — the docs of a pipeline's saved versions, read when the editor
 * opens one (a preview, a comparison) rather than all up front: the version
 * list is summaries. Each `wanted` number is read once and kept, since a saved
 * version never changes. `put` keeps a doc the page already has (the head it
 * loaded, a version it just saved), so it is never read again.
 *
 * A read in flight is not abandoned when `wanted` changes, or when StrictMode
 * re-runs the effects: its answer is still the doc. Only an answer that lands
 * after the page has gone is dropped.
 */
export function useVersionDocs(
  pipelineId: string,
  wanted: readonly number[],
): {
  docOf: (version: number | null) => VersionDocLoad | null;
  put: (doc: PipelineVersion) => void;
  retry: (version: number) => void;
} {
  const [docs, setDocs] = useState<ReadonlyMap<number, PipelineVersion>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<number, string>>(new Map());
  const inFlight = useRef(new Set<number>());
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const wantedKey = wanted.join(',');
  useEffect(() => {
    for (const version of wanted) {
      if (docs.has(version) || errors.has(version) || inFlight.current.has(version)) continue;
      inFlight.current.add(version);
      getPipelineVersion(pipelineId, version)
        .then(
          (doc) => {
            if (mounted.current) setDocs((prev) => new Map(prev).set(version, doc));
          },
          (err: unknown) => {
            if (mounted.current) setErrors((prev) => new Map(prev).set(version, messageOf(err)));
          },
        )
        .finally(() => inFlight.current.delete(version));
    }
    // `wantedKey` stands for `wanted`, so a caller's fresh array of the same
    // numbers does not re-run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pipelineId, wantedKey, docs, errors]);

  const docOf = useCallback(
    (version: number | null): VersionDocLoad | null => {
      if (version === null) return null;
      const doc = docs.get(version);
      if (doc !== undefined) return { status: 'ready', doc };
      const message = errors.get(version);
      return message === undefined ? { status: 'loading' } : { status: 'error', message };
    },
    [docs, errors],
  );
  const put = useCallback((doc: PipelineVersion) => {
    setDocs((prev) => new Map(prev).set(doc.version, doc));
  }, []);
  const retry = useCallback((version: number) => {
    setErrors((prev) => {
      const next = new Map(prev);
      next.delete(version);
      return next;
    });
  }, []);
  return { docOf, put, retry };
}
