import { createHash, createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import {
  DEFAULT_GCS_TIMEOUT_MS,
  gcsConnectionConfigSchema,
  type DatasetKind,
} from '@autonomy-studio/shared';
import { DatasetIoError } from './dataset-io-error.js';
import { redactSecrets } from './redact.js';
import { aborted, boundedText, objectKey, responseBytes, statusKind } from './remote-object.js';

/**
 * #1404 OR13 S5a — a minimal Google Cloud Storage client over `fetch`, with
 * nothing from Google's SDK. It speaks the JSON API to Google and to an
 * emulator alike, and does only what the readers need: GET an object as a
 * byte stream, and list a folder (the connection probe and a wildcard's
 * folder).
 *
 * It signs in as a service account: the connection secret is the account's
 * JSON key file, whole. Its private key signs a JWT ({@link serviceAccountAssertion},
 * RS256 with `node:crypto`), which the key file's `token_uri` exchanges for an
 * access token (OAuth 2.0's JWT bearer grant); every storage request carries
 * that token, cached until five minutes before it expires.
 *
 * SECURITY. The private key never leaves this process: only the assertion it
 * signs is sent, and only to the key file's own `token_uri`. An assertion's
 * audience is that URI, so one sent anywhere else is no use at Google. No
 * message holds the key file, the private key or a token: errors name
 * `gs://<bucket>/<object>`, never the request URL, and every caught error's
 * message is redacted of the secret besides. Every object name goes through
 * {@link gcsObjectName}, which confines it under the connection's `prefix`;
 * only the connection owner sets the prefix, the bucket and the endpoint
 * (`CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS`).
 */

/** The dataset kinds a `gcs` connection holds (read by `gcs.ts`). */
export const GCS_DATASET_KINDS: readonly DatasetKind[] = ['delimited'];

/** Google's storage API, absent an endpoint. */
export const GCS_DEFAULT_ENDPOINT = 'https://storage.googleapis.com';

/** Google's token endpoint, for a key file that names none. */
export const GCS_DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

/** The OAuth scopes a token is asked for: read-only, unless the connection allows writes. */
export const GCS_READ_ONLY_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_only';
export const GCS_READ_WRITE_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write';

/** OAuth 2.0's JWT bearer grant (RFC 7523), as Google's token endpoint takes it. */
export const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

/** How long an assertion is good for: Google's ceiling. */
const ASSERTION_LIFETIME_S = 3600;

/** The parts of a service account's JSON key file this client uses. */
export interface ServiceAccountKey {
  readonly clientEmail: string;
  readonly privateKey: KeyObject;
  readonly privateKeyId?: string;
  readonly tokenUri: string;
}

/** Everything a request needs: where the bucket is, and who signs in. */
export interface GcsTarget {
  readonly bucket: string;
  readonly endpoint?: string;
  readonly key: ServiceAccountKey;
  /** The key file as bound, for redaction and the token cache's key. */
  readonly secret: string;
  readonly scope: string;
  /** The wait for a response's headers; a body streams for as long as it has bytes. */
  readonly timeoutMs: number;
}

export type GcsConnectionConfig = ReturnType<typeof gcsConnectionConfigSchema.parse>;

const NOT_A_KEY =
  "the connection secret is not a service account's JSON key file — bind the whole file Google issued";

/**
 * A service account's JSON key file, checked: an object with `client_email`,
 * a `private_key` that loads as one, and an http(s) `token_uri` when it names
 * one. A refusal is `permanent` and quotes none of the file.
 */
export function parseServiceAccountKey(secret: string): ServiceAccountKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new DatasetIoError('permanent', `${NOT_A_KEY}: it is not JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new DatasetIoError('permanent', `${NOT_A_KEY}: it is not a JSON object`);
  }
  const file = parsed as Record<string, unknown>;
  if (file['type'] !== undefined && file['type'] !== 'service_account') {
    throw new DatasetIoError('permanent', `${NOT_A_KEY}: its type is not service_account`);
  }
  const email = file['client_email'];
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new DatasetIoError('permanent', `${NOT_A_KEY}: it has no client_email`);
  }
  const pem = file['private_key'];
  if (typeof pem !== 'string' || pem === '') {
    throw new DatasetIoError('permanent', `${NOT_A_KEY}: it has no private_key`);
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    throw new DatasetIoError('permanent', `${NOT_A_KEY}: its private_key does not load`);
  }
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new DatasetIoError('permanent', `${NOT_A_KEY}: its private_key is not an RSA key`);
  }
  const tokenUri = file['token_uri'] ?? GCS_DEFAULT_TOKEN_URI;
  if (typeof tokenUri !== 'string' || !/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/i.test(tokenUri)) {
    throw new DatasetIoError('permanent', `${NOT_A_KEY}: its token_uri is not an http(s) URL`);
  }
  const id = file['private_key_id'];
  return {
    clientEmail: email,
    privateKey,
    ...(typeof id === 'string' && id !== '' ? { privateKeyId: id } : {}),
    tokenUri,
  };
}

/** The connection's config and secret as a target; a bad key file throws `permanent`. */
export function gcsTargetFrom(config: GcsConnectionConfig, secret: string): GcsTarget {
  return {
    bucket: config.bucket,
    ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    key: parseServiceAccountKey(secret),
    secret,
    scope: config.writable === true ? GCS_READ_WRITE_SCOPE : GCS_READ_ONLY_SCOPE,
    timeoutMs: config.timeoutMs ?? DEFAULT_GCS_TIMEOUT_MS,
  };
}

const base64url = (value: Buffer | string): string => Buffer.from(value).toString('base64url');

/**
 * The signed JWT a service account signs in with: RS256 over the header and
 * the claims Google's token endpoint asks for — the account (`iss`), the scope,
 * the token endpoint as the audience, and an hour's validity from `now`
 * (epoch seconds).
 */
export function serviceAccountAssertion(
  key: ServiceAccountKey,
  scope: string,
  now: number,
): string {
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    ...(key.privateKeyId === undefined ? {} : { kid: key.privateKeyId }),
  };
  const claims = {
    iss: key.clientEmail,
    scope,
    aud: key.tokenUri,
    iat: now,
    exp: now + ASSERTION_LIFETIME_S,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = createSign('RSA-SHA256').update(signingInput).sign(key.privateKey);
  return `${signingInput}.${base64url(signature)}`;
}

/** A cached token is replaced this long before it expires, so no request carries a dying one. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * Signed-in tokens, by token endpoint, account, scope and a hash of the key
 * file (so a rotated key signs in afresh, and no key is a map key). A pending
 * sign-in is shared by every request that needs it; a failed one is dropped,
 * so the next request tries again.
 */
const tokens = new Map<string, Promise<{ token: string; expiresAt: number }>>();

/**
 * The service account's access token: the JWT bearer grant POSTed to the key
 * file's `token_uri`, cached until five minutes before it expires. A refusal
 * (a revoked key, a wrong signature) is `permanent`; a 429, a 5xx, a network
 * fault or the timeout is `transient`. The message names Google's `error` and
 * its description, never the key or the token.
 */
export async function gcsAccessToken(
  target: GcsTarget,
  signal: AbortSignal | undefined,
): Promise<string> {
  const cacheKey = [
    target.key.tokenUri,
    target.key.clientEmail,
    target.scope,
    createHash('sha256').update(target.secret).digest('hex'),
  ].join('\n');
  const cached = tokens.get(cacheKey);
  if (cached !== undefined) {
    const held = await cached.catch(() => undefined);
    if (held !== undefined && held.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
      return held.token;
    }
    if (tokens.get(cacheKey) === cached) tokens.delete(cacheKey);
  }
  const pending = signIn(target, signal);
  tokens.set(cacheKey, pending);
  try {
    return (await pending).token;
  } catch (err) {
    if (tokens.get(cacheKey) === pending) tokens.delete(cacheKey);
    throw err;
  }
}

/**
 * One `fetch` bounded by `timeoutMs` for its headers, and the caller's abort.
 * A network fault or the timeout throws `transient`, the abort `cancelled`,
 * each naming `what` and redacted of the secret.
 */
async function timedFetch(
  target: GcsTarget,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  what: string,
): Promise<Response> {
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), target.timeoutMs);
  const both = signal === undefined ? timer.signal : AbortSignal.any([signal, timer.signal]);
  try {
    return await fetch(url, { ...init, signal: both });
  } catch (err) {
    if (signal?.aborted === true) throw new DatasetIoError('cancelled', `${what} aborted`);
    if (timer.signal.aborted) {
      throw new DatasetIoError(
        'transient',
        `${what} failed: no answer within ${target.timeoutMs} ms`,
      );
    }
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    const message = cause instanceof Error ? cause.message : String(cause);
    // No `cause`: a fetch error can carry the request, and with it a token.
    throw new DatasetIoError('transient', `${what} failed: ${redact(target, message)}`);
  } finally {
    clearTimeout(timeout);
  }
}

async function signIn(
  target: GcsTarget,
  signal: AbortSignal | undefined,
): Promise<{ token: string; expiresAt: number }> {
  const what = `signing in to Google as ${target.key.clientEmail}`;
  let assertion: string;
  try {
    assertion = serviceAccountAssertion(target.key, target.scope, Math.floor(Date.now() / 1000));
  } catch (err) {
    throw new DatasetIoError(
      'permanent',
      `${what} failed: ${redact(target, err instanceof Error ? err.message : String(err))}`,
    );
  }
  const response = await timedFetch(
    target,
    target.key.tokenUri,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion }).toString(),
    },
    signal,
    what,
  );
  let body: string;
  try {
    body = await boundedText(response);
  } catch {
    body = '';
  }
  let parsed: {
    access_token?: unknown;
    expires_in?: unknown;
    error?: unknown;
    error_description?: unknown;
  } = {};
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    // Not JSON: the status alone says what happened.
  }
  if (!response.ok) {
    const description =
      typeof parsed.error_description === 'string'
        ? parsed.error_description.split(/\r?\n/)[0]!.trim()
        : '';
    const code = typeof parsed.error === 'string' ? ` ${parsed.error}` : '';
    throw new DatasetIoError(
      statusKind(response.status),
      `${what} failed: ${redact(target, `${response.status}${code}${description === '' ? '' : `: ${description}`}`)}`,
    );
  }
  const expiresIn = Number(parsed.expires_in);
  if (typeof parsed.access_token !== 'string' || parsed.access_token === '' || !(expiresIn > 0)) {
    throw new DatasetIoError('transient', `${what} failed: the answer held no access token`);
  }
  return { token: parsed.access_token, expiresAt: Date.now() + expiresIn * 1000 };
}

/** The object name for `path` under the connection's `prefix`, or a refusal. */
export const gcsObjectName = objectKey;

/** How an object is named in a message: never the request URL. */
export function gcsLabel(target: Pick<GcsTarget, 'bucket'>, name = ''): string {
  return `gs://${target.bucket}/${name}`;
}

/**
 * The JSON API URL for the bucket's objects (`object` absent: the listing) or
 * one object, with `query` sorted. An object name is ONE path segment, its `/`
 * encoded, as the JSON API requires.
 */
export function gcsUrl(
  target: Pick<GcsTarget, 'bucket' | 'endpoint'>,
  object?: string,
  query: Readonly<Record<string, string>> = {},
): string {
  const base = (target.endpoint ?? GCS_DEFAULT_ENDPOINT).replace(/\/$/, '');
  const name = object === undefined ? '' : `/${encodeURIComponent(object)}`;
  const search = Object.keys(query)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(query[key]!)}`)
    .join('&');
  return `${base}/storage/v1/b/${encodeURIComponent(target.bucket)}/o${name}${search === '' ? '' : `?${search}`}`;
}

/** Google's error `reason` and the first line of its `message`, or the status alone. */
function gcsErrorText(status: number, body: string): string {
  let error: { message?: unknown; errors?: { reason?: unknown }[] } | undefined;
  try {
    error = (JSON.parse(body) as { error?: typeof error }).error;
  } catch {
    return `HTTP ${status}`;
  }
  if (typeof error !== 'object' || error === null) return `HTTP ${status}`;
  const reason = error.errors?.[0]?.reason;
  const message = typeof error.message === 'string' ? error.message.split(/\r?\n/)[0]!.trim() : '';
  const named = typeof reason === 'string' ? `${status} ${reason}` : `HTTP ${status}`;
  return message === '' ? named : `${named}: ${message}`;
}

/**
 * Send one authorised GET and return the response once its headers arrive. A
 * non-2xx answer, a network fault or the timeout throws a classified
 * {@link DatasetIoError} naming `what`; the caller's abort throws `cancelled`.
 * No message it throws holds the secret or the token.
 */
export async function gcsSend(
  target: GcsTarget,
  request: {
    readonly object?: string;
    readonly query?: Readonly<Record<string, string>>;
    readonly signal: AbortSignal | undefined;
    readonly what: string;
  },
): Promise<Response> {
  const token = await gcsAccessToken(target, request.signal);
  const response = await timedFetch(
    target,
    gcsUrl(target, request.object, request.query),
    { method: 'GET', headers: { authorization: `Bearer ${token}` } },
    request.signal,
    request.what,
  );
  if (response.ok) return response;
  const body = await boundedText(response);
  throw new DatasetIoError(
    statusKind(response.status),
    `${request.what} failed: ${redact(target, gcsErrorText(response.status, body))}`,
  );
}

/** A message with the key file and its private key taken out. */
function redact(target: GcsTarget, message: string): string {
  let pem: string | undefined;
  try {
    const file = JSON.parse(target.secret) as { private_key?: unknown };
    if (typeof file.private_key === 'string') pem = file.private_key;
  } catch {
    // A secret that is not JSON is redacted whole, below.
  }
  return redactSecrets(message, [target.secret, pem]);
}

/** An object's bytes as they arrive, checking the abort before each chunk. */
export async function* gcsBytes(
  target: GcsTarget,
  object: string,
  signal: AbortSignal | undefined,
): AsyncGenerator<Buffer, void, undefined> {
  const what = `reading ${gcsLabel(target, object)}`;
  const response = await gcsSend(target, { object, query: { alt: 'media' }, signal, what });
  yield* responseBytes(response, what, signal);
}

/** The folder a prefix names: `''`, or the prefix ending in `/`. */
const folderOf = (prefix: string | undefined): string =>
  prefix === undefined || prefix === '' ? '' : `${prefix.replace(/\/$/, '')}/`;

/**
 * The connection probe: list at most one object under the prefix. It proves
 * the endpoint answers, the key signs in, and the account may list the folder
 * the readers will read.
 */
export async function gcsProbe(
  target: GcsTarget,
  prefix: string | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const folder = folderOf(prefix);
  const response = await gcsSend(target, {
    query: { maxResults: '1', ...(folder === '' ? {} : { prefix: folder }) },
    signal,
    what: `listing ${gcsLabel(target, folder)}`,
  });
  await response.body?.cancel().catch(() => undefined);
}

/** The most objects one list page asks for: Google's own ceiling. */
const LIST_PAGE_OBJECTS = 1000;

/** One list page, as the JSON API answers it. */
interface GcsListPage {
  readonly items?: readonly { readonly name?: unknown }[];
  readonly prefixes?: readonly unknown[];
  readonly nextPageToken?: unknown;
}

/**
 * The names of the objects directly in `folder` (`''`, or a name prefix ending
 * in `/`), in Google's name order, across as many pages as it takes. A
 * subfolder is a `prefixes` entry and is not descended into, and a folder
 * placeholder (a name ending in `/`) is not a file. More than `maxEntries`
 * entries is a `permanent` refusal, as an `fs` folder over its list limit is.
 */
export async function gcsListFolder(
  target: GcsTarget,
  folder: string,
  options: {
    readonly maxEntries: number;
    readonly signal: AbortSignal | undefined;
    /** Objects per page; only a test sets it. */
    readonly pageSize?: number;
  },
): Promise<string[]> {
  const names: string[] = [];
  const label = gcsLabel(target, folder);
  let entries = 0;
  let pageToken: string | undefined;
  do {
    const response = await gcsSend(target, {
      query: {
        delimiter: '/',
        maxResults: String(options.pageSize ?? LIST_PAGE_OBJECTS),
        ...(folder === '' ? {} : { prefix: folder }),
        ...(pageToken === undefined ? {} : { pageToken }),
      },
      signal: options.signal,
      what: `listing ${label}`,
    });
    let page: GcsListPage;
    try {
      page = (await response.json()) as GcsListPage;
    } catch (err) {
      if (aborted(options.signal)) {
        throw new DatasetIoError('cancelled', 'dataset read aborted', { cause: err });
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new DatasetIoError('transient', `listing ${label} failed mid-stream: ${message}`);
    }
    const listed = (page.items ?? [])
      .map((item) => item.name)
      .filter((name): name is string => typeof name === 'string' && name !== folder);
    entries += listed.length + (page.prefixes?.length ?? 0);
    if (entries > options.maxEntries) {
      throw new DatasetIoError(
        'permanent',
        `${label} has more than the ${options.maxEntries}-entry list limit`,
      );
    }
    names.push(...listed.filter((name) => !name.endsWith('/')));
    pageToken =
      typeof page.nextPageToken === 'string' && page.nextPageToken !== ''
        ? page.nextPageToken
        : undefined;
  } while (pageToken !== undefined);
  return names;
}
