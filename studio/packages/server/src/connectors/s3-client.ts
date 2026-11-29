import { createHash, createHmac } from 'node:crypto';
import {
  DEFAULT_S3_TIMEOUT_MS,
  s3ConnectionConfigSchema,
  type DatasetKind,
} from '@autonomy-studio/shared';
import { DatasetIoError } from './dataset-io-error.js';
import type { ConnectorErrorKind } from './types.js';

/**
 * #1404 OR13 S1 — a minimal S3 client: AWS Signature Version 4 over `fetch`,
 * with nothing from the AWS SDK. It speaks to AWS and to S3-compatible stores
 * (MinIO, R2) alike, and it does only what the readers need: GET an object as
 * a byte stream, list a prefix (the connection probe, a wildcard's
 * folder, and S3b's Delete), delete an object, and write an object (S3a: one PUT, or a multipart upload for a
 * body larger than a part, so memory holds one part at most).
 *
 * NO DEPENDENCY, on purpose. The SDK is a large tree for three requests, and
 * SigV4 is a published, test-vectored algorithm: `s3-client.test.ts` pins this
 * signer to AWS's own worked examples, so a drift is a red test, not a 403 in
 * production.
 *
 * SECURITY. The secret access key is used only as the HMAC seed; it is never in
 * a header, a URL, an error or an event. Every key goes through
 * {@link s3ObjectKey}, which confines it under the connection's `prefix` — the
 * part `resolveWithinRoots` plays for `fs`. Only the connection owner sets the
 * prefix, the endpoint and the bucket (`CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS`),
 * so a node cannot send a signed request anywhere its owner did not name.
 */

/**
 * The dataset kinds an `s3` connection holds, read (`s3.ts`) and written
 * (`s3-sink.ts`). Here rather than in either, so neither imports the other.
 */
export const S3_DATASET_KINDS: readonly DatasetKind[] = ['delimited'];

export interface S3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/** Everything a request needs: where the bucket is, and how to sign for it. */
export interface S3Target {
  readonly region: string;
  readonly bucket: string;
  readonly endpoint?: string;
  readonly forcePathStyle?: boolean;
  readonly credentials: S3Credentials;
  /** The wait for a response's headers; a body streams for as long as it has bytes. */
  readonly timeoutMs: number;
}

export type S3ConnectionConfig = ReturnType<typeof s3ConnectionConfigSchema.parse>;

/** The connection's config and secret as a target. */
export function s3TargetFrom(config: S3ConnectionConfig, secret: string): S3Target {
  return {
    region: config.region,
    bucket: config.bucket,
    ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    ...(config.forcePathStyle === undefined ? {} : { forcePathStyle: config.forcePathStyle }),
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: secret },
    timeoutMs: config.timeoutMs ?? DEFAULT_S3_TIMEOUT_MS,
  };
}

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
 * the key that is signed is the key that is named. S3 itself has no `..`: the
 * refusal is about what the operator reads, not what the store resolves.
 */
export function s3ObjectKey(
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

/** RFC 3986 encoding, as SigV4 requires: only `A-Za-z0-9-._~` pass through. */
function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * The request URL for `key` (or the bucket itself) with `query` sorted, encoded
 * exactly as it is signed: the URL `fetch` sends is the one the signature names.
 */
export function s3Url(
  target: Pick<S3Target, 'region' | 'bucket' | 'endpoint' | 'forcePathStyle'>,
  key?: string,
  query: Readonly<Record<string, string>> = {},
): URL {
  const objectPath = key === undefined ? '' : key.split('/').map(awsEncode).join('/');
  const bucket = awsEncode(target.bucket);
  let base: string;
  if (target.endpoint !== undefined) {
    const endpoint = new URL(target.endpoint);
    const basePath = endpoint.pathname.replace(/\/$/, '');
    base =
      target.forcePathStyle === false
        ? `${endpoint.protocol}//${bucket}.${endpoint.host}${basePath}/`
        : `${endpoint.protocol}//${endpoint.host}${basePath}/${bucket}/`;
  } else {
    const host = `s3.${target.region}.amazonaws.com`;
    base =
      target.forcePathStyle === true ? `https://${host}/${bucket}/` : `https://${bucket}.${host}/`;
  }
  const search = Object.keys(query)
    .sort()
    .map((name) => `${awsEncode(name)}=${awsEncode(query[name]!)}`)
    .join('&');
  return new URL(`${base}${objectPath}${search === '' ? '' : `?${search}`}`);
}

const sha256Hex = (data: string): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: Buffer | string, data: string): Buffer =>
  createHmac('sha256', key).update(data).digest();

/** `20130524T000000Z` — SigV4's basic ISO 8601 form. */
export function amzDate(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

/** The canonical query string: every pair decoded, re-encoded, sorted by name then value. */
function canonicalQuery(url: URL): string {
  const raw = url.search.startsWith('?') ? url.search.slice(1) : url.search;
  if (raw === '') return '';
  return raw
    .split('&')
    .map((pair) => {
      const at = pair.indexOf('=');
      const name = decodeURIComponent(at === -1 ? pair : pair.slice(0, at));
      const value = at === -1 ? '' : decodeURIComponent(pair.slice(at + 1));
      return [awsEncode(name), awsEncode(value)] as const;
    })
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
}

/**
 * The `Authorization` header for one request (AWS Signature Version 4, service
 * `s3`). `headers` are lower-case and are all signed, with `host` added from
 * the URL. The secret seeds the signing key and appears nowhere in the result.
 */
export function signV4(
  request: {
    readonly method: string;
    readonly url: URL;
    readonly headers: Readonly<Record<string, string>>;
    readonly payloadHash: string;
    readonly region: string;
    readonly now: Date;
  },
  credentials: S3Credentials,
): string {
  const date = amzDate(request.now).slice(0, 8);
  const signed: Record<string, string> = { ...request.headers, host: request.url.host };
  const names = Object.keys(signed)
    .map((n) => n.toLowerCase())
    .sort();
  const canonicalHeaders = names
    .map((n) => `${n}:${signed[n]!.trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    request.method,
    request.url.pathname,
    canonicalQuery(request.url),
    canonicalHeaders,
    signedHeaders,
    request.payloadHash,
  ].join('\n');
  const scope = `${date}/${request.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    signed['x-amz-date'] ?? amzDate(request.now),
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, date), request.region), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return (
    `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope},` +
    `SignedHeaders=${signedHeaders},Signature=${signature}`
  );
}

/** SHA-256 of an empty body, for every request that sends none. */
const EMPTY_PAYLOAD_SHA256 = sha256Hex('');

/** An HTTP status as a failure kind: throttling and server faults retry, the rest do not. */
export function s3StatusKind(status: number): ConnectorErrorKind {
  if (status === 408 || status === 429 || status >= 500) return 'transient';
  return 'permanent';
}

/** S3's `<Code>`/`<Message>` from an error body, or the status alone. */
function s3ErrorText(status: number, body: string): string {
  const code = /<Code>([^<]*)<\/Code>/.exec(body)?.[1];
  const message = /<Message>([^<]*)<\/Message>/.exec(body)?.[1];
  if (code === undefined) return `HTTP ${status}`;
  return message === undefined ? `${status} ${code}` : `${status} ${code}: ${message}`;
}

/** The most of an error body read for its `<Code>`; S3's are a few hundred bytes. */
const ERROR_BODY_CAP = 4096;

/**
 * Send one signed, body-less request and return the response once its headers
 * arrive. A non-2xx answer, a network fault or the timeout throws a classified
 * {@link DatasetIoError} naming `what`; the caller's abort throws `cancelled`.
 * The timer covers the HEADERS only and is cleared once they arrive.
 */
export async function s3Send(
  target: S3Target,
  request: {
    readonly method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE';
    readonly key?: string;
    readonly query?: Readonly<Record<string, string>>;
    /** More headers to send, lower-case; every one is signed. */
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: Buffer;
    readonly signal: AbortSignal | undefined;
    readonly what: string;
    /** Non-2xx statuses returned to the caller rather than thrown (a HEAD's 404). */
    readonly accept?: readonly number[];
  },
): Promise<Response> {
  const url = s3Url(target, request.key, request.query);
  const now = new Date();
  const payloadHash =
    request.body === undefined
      ? EMPTY_PAYLOAD_SHA256
      : createHash('sha256').update(request.body).digest('hex');
  const headers: Record<string, string> = {
    ...request.headers,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate(now),
  };
  const authorization = signV4(
    { method: request.method, url, headers, payloadHash, region: target.region, now },
    target.credentials,
  );

  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), target.timeoutMs);
  const signal =
    request.signal === undefined ? timer.signal : AbortSignal.any([request.signal, timer.signal]);
  let response: Response;
  try {
    response = await fetch(url, {
      method: request.method,
      headers: { ...headers, authorization },
      ...(request.body === undefined ? {} : { body: request.body }),
      signal,
    });
  } catch (err) {
    if (request.signal?.aborted === true) {
      throw new DatasetIoError('cancelled', `${request.what} aborted`, { cause: err });
    }
    if (timer.signal.aborted) {
      throw new DatasetIoError(
        'transient',
        `${request.what} failed: no answer within ${target.timeoutMs} ms`,
        { cause: err },
      );
    }
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new DatasetIoError('transient', `${request.what} failed: ${message}`, { cause: err });
  } finally {
    clearTimeout(timeout);
  }
  if (response.ok || request.accept?.includes(response.status) === true) return response;

  const body = request.method === 'HEAD' ? '' : await boundedText(response);
  throw new DatasetIoError(
    s3StatusKind(response.status),
    `${request.what} failed: ${s3ErrorText(response.status, body)}`,
  );
}

/** At most {@link ERROR_BODY_CAP} bytes of a body, as text; the rest is cancelled. */
async function boundedText(response: Response): Promise<string> {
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
const aborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/**
 * An object's bytes as they arrive, checking the abort before each chunk. The
 * body is cancelled on every early exit, including a consumer's `return()`.
 */
export async function* s3ObjectBytes(
  target: S3Target,
  key: string,
  signal: AbortSignal | undefined,
): AsyncGenerator<Buffer, void, undefined> {
  const what = `reading s3://${target.bucket}/${key}`;
  const response = await s3Send(target, { method: 'GET', key, signal, what });
  yield* s3ResponseBytes(response, what, signal);
}

/**
 * #1404 OR13 S3d — GET an object, answering 403 (forbidden) or 404 (missing)
 * as that status rather than a throw, so a files copy can skip it. The bytes
 * of a 200 are read with {@link s3ResponseBytes}.
 */
export async function s3GetObject(
  target: S3Target,
  key: string,
  signal: AbortSignal | undefined,
): Promise<{ readonly response: Response; readonly what: string } | 403 | 404> {
  const what = `reading s3://${target.bucket}/${key}`;
  const response = await s3Send(target, { method: 'GET', key, signal, what, accept: [403, 404] });
  if (response.status === 403 || response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return response.status;
  }
  return { response, what };
}

/**
 * A GET's body as it arrives, checking the abort before each chunk. The body
 * is cancelled on every early exit, including a consumer's `return()`.
 */
export async function* s3ResponseBytes(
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

/**
 * The connection probe: list at most one key under the prefix. It proves the
 * endpoint answers, the credential signs, and the key may list the prefix the
 * readers will read.
 */
export async function s3ProbeList(
  target: S3Target,
  prefix: string | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const folder = prefix === undefined || prefix === '' ? '' : `${prefix.replace(/\/$/, '')}/`;
  const response = await s3Send(target, {
    method: 'GET',
    query: { 'list-type': '2', 'max-keys': '1', ...(folder === '' ? {} : { prefix: folder }) },
    signal,
    what: `listing s3://${target.bucket}/${folder}`,
  });
  await response.body?.cancel().catch(() => undefined);
}

/** XML text with S3's five escapes and numeric references undone. */
function xmlUnescape(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ref: string) => {
    if (ref.startsWith('#x')) return String.fromCodePoint(Number.parseInt(ref.slice(2), 16));
    if (ref.startsWith('#')) return String.fromCodePoint(Number.parseInt(ref.slice(1), 10));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[ref]!;
  });
}

/** The most keys one ListObjectsV2 page asks for: S3's own ceiling. */
const LIST_PAGE_KEYS = 1000;

/** One listed object: its key, its size in bytes and its last-modified time (epoch ms). */
export interface S3ListedObject {
  readonly key: string;
  readonly size: number;
  readonly lastModified: number;
}

/**
 * #1404 OR13 S2 — the keys of the objects directly in `folder` (`''`, or a key
 * prefix ending in `/`), in S3's key order, across as many pages as it takes.
 * A subfolder is a common prefix and is not descended into. More than
 * `maxEntries` entries (objects and subfolders both) is a `permanent` refusal,
 * as an `fs` folder over its list limit is, so a huge folder is never held.
 */
export async function s3ListFolder(
  target: S3Target,
  folder: string,
  options: {
    readonly maxEntries: number;
    readonly signal: AbortSignal | undefined;
    /** Keys per page; only a test sets it. */
    readonly pageSize?: number;
  },
): Promise<string[]> {
  const listed = await s3ListObjects(target, folder, { ...options, recursive: false });
  return listed.map((o) => o.key);
}

/** The options of a folder listing. */
interface S3ListOptions {
  readonly recursive: boolean;
  readonly maxEntries: number;
  readonly signal: AbortSignal | undefined;
  /** Keys per page; only a test sets it. */
  readonly pageSize?: number;
}

/**
 * #1404 OR13 S3b — the objects in `folder`, with their size and modified time,
 * in S3's key order: directly in it, or (`recursive`) at every depth below it.
 * The entry limit is {@link s3ListFolder}'s.
 */
export async function s3ListObjects(
  target: S3Target,
  folder: string,
  options: S3ListOptions,
): Promise<S3ListedObject[]> {
  return (await s3ListEntries(target, folder, options)).objects;
}

/**
 * #1404 OR13 S3c — {@link s3ListObjects}, and the subfolders S3 folded into
 * common prefixes (each a key prefix ending in `/`). A recursive listing folds
 * nothing, so its `folders` is empty: the caller derives them from the keys.
 */
export async function s3ListEntries(
  target: S3Target,
  folder: string,
  options: S3ListOptions,
): Promise<{ objects: S3ListedObject[]; folders: string[] }> {
  const objects: S3ListedObject[] = [];
  const folders: string[] = [];
  let entries = 0;
  let token: string | undefined;
  do {
    const response = await s3Send(target, {
      method: 'GET',
      query: {
        'list-type': '2',
        ...(options.recursive ? {} : { delimiter: '/' }),
        'max-keys': String(options.pageSize ?? LIST_PAGE_KEYS),
        ...(folder === '' ? {} : { prefix: folder }),
        ...(token === undefined ? {} : { 'continuation-token': token }),
      },
      signal: options.signal,
      what: `listing s3://${target.bucket}/${folder}`,
    });
    let body: string;
    try {
      body = await response.text();
    } catch (err) {
      if (aborted(options.signal)) {
        throw new DatasetIoError('cancelled', 'dataset read aborted', { cause: err });
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new DatasetIoError(
        'transient',
        `listing s3://${target.bucket}/${folder} failed mid-stream: ${message}`,
        { cause: err },
      );
    }
    const page = [...body.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((m) => {
      const item = m[1]!;
      const key = /<Key>([^<]*)<\/Key>/.exec(item)?.[1] ?? '';
      const size = /<Size>(\d+)<\/Size>/.exec(item)?.[1];
      const modified = /<LastModified>([^<]*)<\/LastModified>/.exec(item)?.[1];
      return {
        key: xmlUnescape(key),
        size: size === undefined ? 0 : Number(size),
        lastModified: modified === undefined ? Number.NaN : Date.parse(modified),
      };
    });
    const prefixes = [
      ...body.matchAll(/<CommonPrefixes>\s*<Prefix>([^<]*)<\/Prefix>\s*<\/CommonPrefixes>/g),
    ].map((m) => xmlUnescape(m[1]!));
    entries += page.length + prefixes.length;
    if (entries > options.maxEntries) {
      throw new DatasetIoError(
        'permanent',
        `s3://${target.bucket}/${folder} has more than the ${options.maxEntries}-entry list limit`,
      );
    }
    objects.push(...page);
    folders.push(...prefixes);
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(body);
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(body)?.[1];
    token = truncated && next !== undefined ? xmlUnescape(next) : undefined;
  } while (token !== undefined);
  return { objects, folders };
}

/**
 * #1404 OR13 S3c — whether any object's key starts with `folder` (a key prefix
 * ending in `/`): what makes a folder exist on S3, which has no folders. One
 * page of at most one key.
 */
export async function s3FolderHasEntry(
  target: S3Target,
  folder: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const response = await s3Send(target, {
    method: 'GET',
    query: { 'list-type': '2', 'max-keys': '1', prefix: folder },
    signal,
    what: `listing s3://${target.bucket}/${folder}`,
  });
  let body: string;
  try {
    body = await response.text();
  } catch (err) {
    if (aborted(signal)) {
      throw new DatasetIoError('cancelled', 'dataset read aborted', { cause: err });
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new DatasetIoError(
      'transient',
      `listing s3://${target.bucket}/${folder} failed mid-stream: ${message}`,
      { cause: err },
    );
  }
  return /<Contents>/.test(body);
}

/**
 * #1404 OR13 S3b — an object's size and modified time, by a HEAD, or `null`
 * when no object is at `key`.
 */
export async function s3ObjectHead(
  target: S3Target,
  key: string,
  signal: AbortSignal | undefined,
): Promise<S3ListedObject | null> {
  const response = await s3Send(target, {
    method: 'HEAD',
    key,
    signal,
    what: `checking s3://${target.bucket}/${key}`,
    accept: [404],
  });
  if (response.status === 404) return null;
  const modified = response.headers.get('last-modified');
  return {
    key,
    size: Number(response.headers.get('content-length') ?? '0'),
    lastModified: modified === null ? Number.NaN : Date.parse(modified),
  };
}

/** #1404 OR13 S3b — delete the object at `key`. S3 answers the same when none is there. */
export async function s3DeleteObject(
  target: S3Target,
  key: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const response = await s3Send(target, {
    method: 'DELETE',
    key,
    signal,
    what: `deleting s3://${target.bucket}/${key}`,
  });
  await response.body?.cancel().catch(() => undefined);
}

/** Whether an object is at `key`, by a HEAD. */
export async function s3ObjectExists(
  target: S3Target,
  key: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const response = await s3Send(target, {
    method: 'HEAD',
    key,
    signal,
    what: `checking s3://${target.bucket}/${key}`,
    accept: [404],
  });
  return response.status !== 404;
}

/** {@link s3Upload}'s answer when a conditional write found an object already at the key. */
export const S3_OBJECT_EXISTS = Symbol('s3-object-exists');

/** `If-None-Match: *`: write only where no object is. */
const IF_NONE_MATCH = { 'if-none-match': '*' } as const;

/** Upload one object whole, signed over its SHA-256. */
export async function s3PutObject(
  target: S3Target,
  key: string,
  body: Buffer,
  signal: AbortSignal | undefined,
  options: { readonly ifNoneMatch?: boolean } = {},
): Promise<'written' | typeof S3_OBJECT_EXISTS> {
  const response = await s3Send(target, {
    method: 'PUT',
    key,
    body,
    signal,
    what: `writing s3://${target.bucket}/${key}`,
    ...(options.ifNoneMatch === true ? { headers: IF_NONE_MATCH, accept: [412] } : {}),
  });
  await response.body?.cancel().catch(() => undefined);
  return response.status === 412 ? S3_OBJECT_EXISTS : 'written';
}

/**
 * The size of each part of a multipart upload, and the most one PUT sends. S3
 * wants every part but the last to be at least 5 MiB.
 */
export const S3_PART_BYTES = 8 * 1024 * 1024;

/** S3's limit on the parts of one upload. */
const MAX_PARTS = 10_000;

/** A response body as text, read in full; a fault reading it is `transient`. */
async function bodyText(response: Response, what: string, signal: AbortSignal | undefined) {
  try {
    return await response.text();
  } catch (err) {
    if (aborted(signal)) throw new DatasetIoError('cancelled', `${what} aborted`, { cause: err });
    const message = err instanceof Error ? err.message : String(err);
    throw new DatasetIoError('transient', `${what} failed mid-stream: ${message}`, { cause: err });
  }
}

/** XML text with the three characters element content reserves escaped. */
function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * #1404 OR13 S3a — upload `chunks` as the object at `key`, holding at most one
 * part in memory. A body that fits in one part is one PUT; a larger one is a
 * multipart upload, which S3 shows as the object only when it is completed.
 * Either way the object appears whole or not at all: a body that fails, an
 * abort, or a `beforeCommit` that throws leaves the key as it was, and a begun
 * multipart upload is aborted so its parts are not kept (and billed).
 *
 * `beforeCommit` runs after the last chunk and before the object is placed: a
 * copy's verify check. With `ifNoneMatch`, the write is conditional
 * (`If-None-Match: *`), and an object already at the key answers
 * {@link S3_OBJECT_EXISTS} and is left alone. A store that ignores the header
 * would overwrite, which is why a caller that must not replace also checks
 * first ({@link s3ObjectExists}).
 */
export async function s3Upload(
  target: S3Target,
  key: string,
  chunks: AsyncIterable<Buffer>,
  options: {
    readonly ifNoneMatch: boolean;
    readonly signal: AbortSignal | undefined;
    readonly beforeCommit?: () => void;
    /** The part size; only a test sets it. */
    readonly partBytes?: number;
  },
): Promise<'written' | typeof S3_OBJECT_EXISTS> {
  const { signal } = options;
  const partBytes = options.partBytes ?? S3_PART_BYTES;
  const where = `s3://${target.bucket}/${key}`;
  const conditional = options.ifNoneMatch ? { headers: IF_NONE_MATCH, accept: [412] } : {};
  let held: Buffer[] = [];
  let heldBytes = 0;
  let uploadId: string | undefined;
  const etags: string[] = [];

  const take = (bytes: number): Buffer => {
    const all = Buffer.concat(held);
    held = bytes < all.length ? [all.subarray(bytes)] : [];
    heldBytes = all.length - Math.min(bytes, all.length);
    return all.subarray(0, bytes);
  };
  const sendPart = async (body: Buffer): Promise<void> => {
    if (etags.length >= MAX_PARTS) {
      throw new DatasetIoError(
        'permanent',
        `writing ${where} failed: the object is larger than ${MAX_PARTS} parts of ${partBytes} bytes`,
      );
    }
    if (uploadId === undefined) {
      const what = `starting an upload to ${where}`;
      const created = await s3Send(target, {
        method: 'POST',
        key,
        query: { uploads: '' },
        signal,
        what,
      });
      const id = /<UploadId>([^<]*)<\/UploadId>/.exec(await bodyText(created, what, signal))?.[1];
      if (id === undefined) {
        throw new DatasetIoError('transient', `${what} failed: the answer named no upload`);
      }
      uploadId = xmlUnescape(id);
    }
    const partNumber = etags.length + 1;
    const response = await s3Send(target, {
      method: 'PUT',
      key,
      query: { partNumber: String(partNumber), uploadId },
      body,
      signal,
      what: `writing part ${partNumber} of ${where}`,
    });
    await response.body?.cancel().catch(() => undefined);
    const etag = response.headers.get('etag');
    if (etag === null) {
      throw new DatasetIoError(
        'transient',
        `writing part ${partNumber} of ${where} failed: the answer had no ETag`,
      );
    }
    etags.push(etag);
  };

  try {
    for await (const chunk of chunks) {
      if (aborted(signal)) throw new DatasetIoError('cancelled', 'dataset write aborted');
      held.push(chunk);
      heldBytes += chunk.length;
      // A part is sent only once MORE than a part is held, so the last part is
      // never empty and a body of exactly one part is still one PUT.
      while (heldBytes > partBytes) await sendPart(take(partBytes));
    }
    options.beforeCommit?.();
    if (aborted(signal)) throw new DatasetIoError('cancelled', 'dataset write aborted');

    if (uploadId === undefined) {
      return await s3PutObject(target, key, take(heldBytes), signal, {
        ifNoneMatch: options.ifNoneMatch,
      });
    }
    await sendPart(take(heldBytes));
    const what = `completing the upload to ${where}`;
    const completed = await s3Send(target, {
      method: 'POST',
      key,
      query: { uploadId },
      body: Buffer.from(
        '<CompleteMultipartUpload>' +
          etags
            .map(
              (etag, i) =>
                `<Part><PartNumber>${i + 1}</PartNumber><ETag>${xmlEscape(etag)}</ETag></Part>`,
            )
            .join('') +
          '</CompleteMultipartUpload>',
        'utf8',
      ),
      signal,
      what,
      ...conditional,
    });
    if (completed.status === 412) {
      await completed.body?.cancel().catch(() => undefined);
      return S3_OBJECT_EXISTS;
    }
    // S3 can answer 200 and still fail the completion, in the body.
    const text = await bodyText(completed, what, signal);
    const code = /<Error>[\s\S]*?<Code>([^<]*)<\/Code>/.exec(text)?.[1];
    if (code !== undefined) {
      throw new DatasetIoError(
        code === 'InternalError' || code === 'SlowDown' ? 'transient' : 'permanent',
        `${what} failed: ${code}`,
      );
    }
    uploadId = undefined;
    return 'written';
  } finally {
    if (uploadId !== undefined) await abortUpload(target, key, uploadId);
  }
}

/**
 * Abort a multipart upload, best effort: it runs on the way out of a failure,
 * so it takes no caller signal (a cancelled copy still cleans up) and never
 * throws over the failure that brought it here.
 */
async function abortUpload(target: S3Target, key: string, uploadId: string): Promise<void> {
  try {
    const response = await s3Send(target, {
      method: 'DELETE',
      key,
      query: { uploadId },
      signal: undefined,
      what: `aborting the upload to s3://${target.bucket}/${key}`,
    });
    await response.body?.cancel().catch(() => undefined);
  } catch {
    // An upload left behind is S3's to expire (a lifecycle rule); the failure
    // that got here is the one to report.
  }
}
