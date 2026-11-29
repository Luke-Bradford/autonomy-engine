import { DatasetIoError } from './dataset-io-error.js';
import type { ConnectorErrorKind } from './types.js';

/**
 * #1404 OR13 — what every remote object store shares, whatever signs its
 * requests: confining a dataset's path under the connection's prefix, and
 * reading a response body as bytes. `s3-client.ts` and `azure-blob-client.ts`
 * both use these, so a path one store refuses the other refuses in the same
 * words.
 */

/** Why a path cannot become a key, or `null` when it can. Shared by prefix and path. */
function unsafeSegments(value: string, what: string): string | null {
  if (value.startsWith('/')) return `${what} '${value}' must not start with /`;
  if (value.includes('\\')) return `${what} '${value}' must not contain a backslash`;
  const segments = value.split('/');
  if (segments.some((s) => s === '..' || s === '.')) {
    return `${what} '${value}' must not contain . or .. segments`;
  }
  return null;
}

/**
 * The object key for `path` under the connection's `prefix`, or a refusal.
 *
 * The prefix is a FOLDER: `team-a` and `team-a/` both confine to `team-a/…`, so
 * a connection scoped to `team-a` cannot reach `team-a-archive/`. The path must
 * be relative, with no `.`/`..` segment, no backslash and no empty segment, so
 * the key that is signed is the key that is named. An object store itself has
 * no `..`: the refusal is about what the operator reads, not what the store
 * resolves.
 */
export function objectKey(
  prefix: string | undefined,
  path: string,
): { readonly ok: true; readonly key: string } | { readonly ok: false; readonly error: string } {
  const root = prefix ?? '';
  const badPrefix = root === '' ? null : unsafeSegments(root.replace(/\/$/, ''), 'the prefix');
  if (badPrefix !== null) return { ok: false, error: badPrefix };
  if (path === '') return { ok: false, error: 'the path is empty' };
  const badPath = unsafeSegments(path, 'the path');
  if (badPath !== null) return { ok: false, error: badPath };
  if (path.split('/').some((s) => s === '')) {
    return { ok: false, error: `the path '${path}' must not contain an empty segment` };
  }
  if (root === '') return { ok: true, key: path };
  return { ok: true, key: `${root.replace(/\/$/, '')}/${path}` };
}

/** The most of an error body read for its code; a store's are a few hundred bytes. */
const ERROR_BODY_CAP = 4096;

/** At most {@link ERROR_BODY_CAP} bytes of a body, as text; the rest is cancelled. */
export async function boundedText(response: Response): Promise<string> {
  if (response.body === null) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
      size += chunk.byteLength;
      if (size >= ERROR_BODY_CAP) break;
    }
  } catch {
    // An unreadable error body still leaves the status to report.
  }
  return Buffer.concat(chunks).subarray(0, ERROR_BODY_CAP).toString('utf8');
}

/** Read through a call, so a check after an `await` is not narrowed away. */
export const aborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/**
 * A GET's body as it arrives, checking the abort before each chunk. The body
 * is cancelled on every early exit, including a consumer's `return()`.
 */
export async function* responseBytes(
  response: Response,
  what: string,
  signal: AbortSignal | undefined,
): AsyncGenerator<Buffer, void, undefined> {
  const body = response.body;
  if (body === null) return;
  const reader = body.getReader();
  let done = false;
  try {
    for (;;) {
      if (aborted(signal)) throw new DatasetIoError('cancelled', 'dataset read aborted');
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (err) {
        if (aborted(signal)) {
          throw new DatasetIoError('cancelled', 'dataset read aborted', { cause: err });
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new DatasetIoError('transient', `${what} failed mid-stream: ${message}`, {
          cause: err,
        });
      }
      if (next.done) {
        done = true;
        return;
      }
      yield Buffer.from(next.value);
    }
  } finally {
    if (!done) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** XML text with its five escapes and numeric references undone. */
export function xmlUnescape(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ref: string) => {
    if (ref.startsWith('#x')) return String.fromCodePoint(Number.parseInt(ref.slice(2), 16));
    if (ref.startsWith('#')) return String.fromCodePoint(Number.parseInt(ref.slice(1), 10));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[ref]!;
  });
}

/** An HTTP status as a failure kind: throttling and server faults retry, the rest do not. */
export function statusKind(status: number): ConnectorErrorKind {
  if (status === 408 || status === 429 || status >= 500) return 'transient';
  return 'permanent';
}
