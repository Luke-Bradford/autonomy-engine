import { createHash, createHmac } from 'node:crypto';
import {
  DEFAULT_AZURE_AUTHORITY_HOST,
  DEFAULT_AZURE_BLOB_TIMEOUT_MS,
  azureBlobConnectionConfigSchema,
  type AzureBlobAuth,
  type DatasetKind,
} from '@autonomy-studio/shared';
import { DatasetIoError } from './dataset-io-error.js';
import { redactSecrets } from './redact.js';
import {
  aborted,
  boundedText,
  objectKey,
  responseBytes,
  statusKind,
  xmlUnescape,
} from './remote-object.js';

/**
 * #1404 OR13 S4a — a minimal Azure Blob Storage client over `fetch`, with
 * nothing from the Azure SDK. It speaks to Azure and to the Azurite emulator
 * alike, and to an ADLS Gen2 account through its Blob endpoint. It does only
 * what the readers need: GET a blob as a byte stream, and list a folder (the
 * connection probe and a wildcard's folder); and what the copy sink needs
 * (#1404 S4b): whether a blob exists, and an upload that places it whole;
 * and what Delete needs (#1404 S4c): a listing with each blob's size and
 * modified time, a blob's properties, and Delete Blob; and what Get metadata
 * needs (#1404 S4d): a listing that keeps subfolders, and a one-blob folder
 * probe.
 *
 * Two ways to authorise, as the connection's `auth` says:
 * - `shared_key` (the default): the secret is the storage account key, and
 *   every request carries a Shared Key `Authorization` header — an HMAC over
 *   the request that `azure-blob-client.test.ts` pins to Microsoft's documented
 *   string-to-sign and to an HMAC computed outside this code.
 * - `sas`: the secret is a SAS token, appended to every request's query.
 * - `service_principal` (#1404 S4f): the secret is a client secret, sent only
 *   to Entra ID's token endpoint; every Blob request carries the bearer token
 *   it answers ({@link servicePrincipalToken}).
 *
 * SECURITY. The account key is only the HMAC seed, a SAS token only ever goes
 * into the URL `fetch` sends, and a client secret only into the sign-in body:
 * none is in a label, an error or an event.
 * Errors name `azure://<account>/<container>/<blob>`, never the request URL,
 * and every caught error's message is redacted of the secret besides. Every
 * blob name goes through {@link azureBlobName}, which confines it under the
 * connection's `prefix`; only the connection owner sets the prefix, the
 * endpoint, the account and the container (`CONNECTION_NON_OVERRIDABLE_CONFIG_KEYS`).
 */

/** The dataset kinds an `azure_blob` connection holds (read by `azure-blob.ts`). */
export const AZURE_BLOB_DATASET_KINDS: readonly DatasetKind[] = ['delimited'];

/** The REST version every request asks for; Azurite serves it too. */
export const AZURE_BLOB_API_VERSION = '2021-08-06';

/** Everything a request needs: where the container is, and how to authorise. */
export interface AzureBlobTarget {
  readonly account: string;
  readonly container: string;
  readonly endpoint?: string;
  readonly auth: AzureBlobAuth;
  /** The account key, the SAS token or the client secret, as `auth` says. */
  readonly secret: string;
  /** S4f — a service principal's tenant, client ID and sign-in host. */
  readonly tenantId?: string;
  readonly clientId?: string;
  readonly authorityHost?: string;
  /** The wait for a response's headers; a body streams for as long as it has bytes. */
  readonly timeoutMs: number;
}

export type AzureBlobConnectionConfig = ReturnType<typeof azureBlobConnectionConfigSchema.parse>;

/** The connection's config and secret as a target. */
export function azureBlobTargetFrom(
  config: AzureBlobConnectionConfig,
  secret: string,
): AzureBlobTarget {
  return {
    account: config.account,
    container: config.container,
    ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    auth: config.auth ?? 'shared_key',
    secret,
    ...(config.tenantId === undefined ? {} : { tenantId: config.tenantId }),
    ...(config.clientId === undefined ? {} : { clientId: config.clientId }),
    ...(config.authorityHost === undefined ? {} : { authorityHost: config.authorityHost }),
    timeoutMs: config.timeoutMs ?? DEFAULT_AZURE_BLOB_TIMEOUT_MS,
  };
}

/** The OAuth scope a service principal's token is asked for: Azure Storage. */
export const AZURE_STORAGE_SCOPE = 'https://storage.azure.com/.default';

/** A cached token is replaced this long before it expires, so no request carries a dying one. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * S4f — signed-in tokens, by sign-in host, tenant, client and a hash of the
 * client secret (so a rotated secret signs in afresh, and no secret is a map
 * key). A pending sign-in is shared by every request that needs it; a failed
 * one is dropped, so the next request tries again.
 */
const tokens = new Map<string, Promise<{ token: string; expiresAt: number }>>();

/**
 * A service principal's bearer token for Azure Storage: Entra ID's
 * client-credentials grant, POSTed to `<authorityHost>/<tenant>/oauth2/v2.0/token`
 * with the client secret, and cached until five minutes before it expires. A
 * refusal (a wrong secret, an unknown client) is `permanent`; a 429, a 5xx,
 * a network fault or the timeout is `transient`. The message names Entra's
 * `AADSTS` code and the first line of its description, never the secret or
 * the token.
 */
export async function servicePrincipalToken(
  target: AzureBlobTarget,
  signal: AbortSignal | undefined,
): Promise<string> {
  const authority = (target.authorityHost ?? DEFAULT_AZURE_AUTHORITY_HOST).replace(/\/$/, '');
  if (target.tenantId === undefined || target.clientId === undefined) {
    throw new DatasetIoError(
      'permanent',
      'a service principal needs its tenant ID and client ID in the connection config',
    );
  }
  const key = [
    authority,
    target.tenantId,
    target.clientId,
    createHash('sha256').update(target.secret).digest('hex'),
  ].join('\n');
  const cached = tokens.get(key);
  if (cached !== undefined) {
    const held = await cached.catch(() => undefined);
    if (held !== undefined && held.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
      return held.token;
    }
    if (tokens.get(key) === cached) tokens.delete(key);
  }
  const pending = signIn(target, authority, signal);
  tokens.set(key, pending);
  try {
    return (await pending).token;
  } catch (err) {
    if (tokens.get(key) === pending) tokens.delete(key);
    throw err;
  }
}

async function signIn(
  target: AzureBlobTarget,
  authority: string,
  signal: AbortSignal | undefined,
): Promise<{ token: string; expiresAt: number }> {
  const what = `signing in to ${authority} as ${target.clientId}`;
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), target.timeoutMs);
  const both = signal === undefined ? timer.signal : AbortSignal.any([signal, timer.signal]);
  let response: Response;
  let body: string;
  try {
    response = await fetch(
      `${authority}/${encodeURIComponent(target.tenantId!)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: target.clientId!,
          client_secret: target.secret,
          scope: AZURE_STORAGE_SCOPE,
        }).toString(),
        signal: both,
      },
    );
    body = await boundedText(response);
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
    throw new DatasetIoError('transient', `${what} failed: ${redact(target, message)}`);
  } finally {
    clearTimeout(timeout);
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

/** The blob name for `path` under the connection's `prefix`, or a refusal. */
export const azureBlobName = objectKey;

/** How a blob is named in a message: never the request URL, which may hold a SAS. */
export function azureBlobLabel(
  target: Pick<AzureBlobTarget, 'account' | 'container'>,
  name = '',
): string {
  return `azure://${target.account}/${target.container}/${name}`;
}

/**
 * The request URL for `blob` (or the container itself) with `query` sorted.
 * Absent an endpoint it is Azure's own host for the account; with one it is
 * path-style under it, as Azurite and private endpoints are addressed. A SAS
 * token is NOT here: {@link azureBlobSend} adds it, so nothing that labels a
 * request can carry it.
 */
export function azureBlobUrl(
  target: Pick<AzureBlobTarget, 'account' | 'container' | 'endpoint'>,
  blob?: string,
  query: Readonly<Record<string, string>> = {},
): URL {
  const base =
    target.endpoint === undefined
      ? `https://${target.account}.blob.core.windows.net`
      : target.endpoint.replace(/\/$/, '');
  const name = blob === undefined ? '' : `/${blob.split('/').map(encodeURIComponent).join('/')}`;
  const search = Object.keys(query)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(query[key]!)}`)
    .join('&');
  return new URL(
    `${base}/${encodeURIComponent(target.container)}${name}${search === '' ? '' : `?${search}`}`,
  );
}

/**
 * A SAS token as query pairs, with or without its leading `?`. A token with no
 * `sig` is refused, naming none of the token.
 */
export function sasQuery(token: string): [string, string][] {
  const pairs = [...new URLSearchParams(token.replace(/^\?/, '')).entries()];
  if (!pairs.some(([name]) => name === 'sig')) {
    throw new DatasetIoError(
      'permanent',
      'the SAS token has no sig parameter — bind the whole token as the connection secret',
    );
  }
  return pairs;
}

/** The standard headers Shared Key signs by position, in order (version 2015-02-21 on). */
const SIGNED_STANDARD_HEADERS = [
  'content-encoding',
  'content-language',
  'content-length',
  'content-md5',
  'content-type',
  'date',
  'if-modified-since',
  'if-match',
  'if-none-match',
  'if-unmodified-since',
  'range',
] as const;

/**
 * The Shared Key string-to-sign for one request: the verb, the standard
 * headers by position (a zero content length left empty), every `x-ms-`
 * header as a sorted `name:value` line, then the canonicalised resource — the
 * account, the ENCODED path, and each query parameter as a sorted,
 * lower-case `name:value` line. `headers` are lower-case.
 */
export function sharedKeyStringToSign(request: {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly account: string;
}): string {
  const standard = SIGNED_STANDARD_HEADERS.map((name) => {
    const value = request.headers[name] ?? '';
    return name === 'content-length' && value === '0' ? '' : value;
  });
  const msHeaders = Object.keys(request.headers)
    .filter((name) => name.startsWith('x-ms-'))
    .sort()
    .map((name) => `${name}:${request.headers[name]!.trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const params = new Map<string, string[]>();
  for (const [name, value] of request.url.searchParams) {
    const key = name.toLowerCase();
    params.set(key, [...(params.get(key) ?? []), value]);
  }
  const query = [...params.keys()]
    .sort()
    .map((name) => `\n${name}:${params.get(name)!.sort().join(',')}`)
    .join('');
  return [
    request.method,
    ...standard,
    `${msHeaders}/${request.account}${request.url.pathname}${query}`,
  ].join('\n');
}

/** The `Authorization` header Shared Key sends: an HMAC-SHA256 keyed by the decoded account key. */
export function sharedKeyAuthorization(
  request: Parameters<typeof sharedKeyStringToSign>[0],
  accountKey: string,
): string {
  const signature = createHmac('sha256', Buffer.from(accountKey, 'base64'))
    .update(sharedKeyStringToSign(request), 'utf8')
    .digest('base64');
  return `SharedKey ${request.account}:${signature}`;
}

/** Azure's `<Code>` and the first line of its `<Message>`, or the status alone. */
function azureErrorText(status: number, body: string, code: string | null): string {
  const named = code ?? /<Code>([^<]*)<\/Code>/.exec(body)?.[1];
  const message = /<Message>([^<\n]*)/.exec(body)?.[1]?.trim();
  if (named === undefined || named === null) return `HTTP ${status}`;
  return message === undefined || message === ''
    ? `${status} ${named}`
    : `${status} ${named}: ${xmlUnescape(message)}`;
}

/**
 * Send one authorised, body-less request and return the response once its
 * headers arrive. A non-2xx answer, a network fault or the timeout throws a
 * classified {@link DatasetIoError} naming `what`; the caller's abort throws
 * `cancelled`. The timer covers the HEADERS only and is cleared once they
 * arrive. No message it throws holds the secret.
 */
export async function azureBlobSend(
  target: AzureBlobTarget,
  request: {
    readonly method: 'GET' | 'HEAD' | 'PUT' | 'DELETE';
    readonly blob?: string;
    readonly query?: Readonly<Record<string, string>>;
    /** A PUT's body (#1404 S4b); signed by its length. */
    readonly body?: Buffer;
    /** More headers to send and sign, lower-case (`x-ms-blob-type`, `if-none-match`). */
    readonly headers?: Readonly<Record<string, string>>;
    readonly signal: AbortSignal | undefined;
    readonly what: string;
    /** Non-2xx statuses returned to the caller rather than thrown. */
    readonly accept?: readonly number[];
  },
): Promise<Response> {
  const headers: Record<string, string> = {
    ...request.headers,
    'x-ms-date': new Date().toUTCString(),
    'x-ms-version': AZURE_BLOB_API_VERSION,
  };
  if (target.auth === 'service_principal') {
    headers['authorization'] = `Bearer ${await servicePrincipalToken(target, request.signal)}`;
  }
  let url: URL;
  try {
    url = azureBlobUrl(target, request.blob, request.query);
    if (target.auth === 'sas') {
      for (const [name, value] of sasQuery(target.secret)) url.searchParams.append(name, value);
    } else if (target.auth === 'shared_key') {
      // `fetch` sets a body's Content-Length itself; it is signed, not sent, here.
      const signed =
        request.body === undefined
          ? headers
          : { ...headers, 'content-length': String(request.body.length) };
      headers['authorization'] = sharedKeyAuthorization(
        { method: request.method, url, headers: signed, account: target.account },
        target.secret,
      );
    }
  } catch (err) {
    if (err instanceof DatasetIoError) throw err;
    throw new DatasetIoError(
      'permanent',
      `${request.what} failed: ${redact(target, err instanceof Error ? err.message : String(err))}`,
    );
  }

  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), target.timeoutMs);
  const signal =
    request.signal === undefined ? timer.signal : AbortSignal.any([request.signal, timer.signal]);
  let response: Response;
  try {
    response = await fetch(url, {
      method: request.method,
      headers,
      signal,
      ...(request.body === undefined ? {} : { body: request.body }),
    });
  } catch (err) {
    if (request.signal?.aborted === true) {
      throw new DatasetIoError('cancelled', `${request.what} aborted`);
    }
    if (timer.signal.aborted) {
      throw new DatasetIoError(
        'transient',
        `${request.what} failed: no answer within ${target.timeoutMs} ms`,
      );
    }
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    const message = cause instanceof Error ? cause.message : String(cause);
    // No `cause`: a fetch error can carry the request, and with it a SAS.
    throw new DatasetIoError('transient', `${request.what} failed: ${redact(target, message)}`);
  } finally {
    clearTimeout(timeout);
  }
  if (response.ok || request.accept?.includes(response.status) === true) return response;

  const body = request.method === 'HEAD' ? '' : await boundedText(response);
  throw new DatasetIoError(
    statusKind(response.status),
    `${request.what} failed: ${redact(target, azureErrorText(response.status, body, response.headers.get('x-ms-error-code')))}`,
  );
}

/** A message with the secret taken out, raw and as a URL carries it. */
function redact(target: AzureBlobTarget, message: string): string {
  const raw = target.secret.replace(/^\?/, '');
  const sig = target.auth === 'sas' ? new URLSearchParams(raw).get('sig') : null;
  return redactSecrets(message, [
    target.secret,
    raw,
    sig,
    sig === null ? null : encodeURIComponent(sig),
  ]);
}

/** A blob's bytes as they arrive, checking the abort before each chunk. */
export async function* azureBlobBytes(
  target: AzureBlobTarget,
  blob: string,
  signal: AbortSignal | undefined,
): AsyncGenerator<Buffer, void, undefined> {
  const what = `reading ${azureBlobLabel(target, blob)}`;
  const response = await azureBlobSend(target, { method: 'GET', blob, signal, what });
  yield* responseBytes(response, what, signal);
}

/**
 * #1404 OR13 S4e — GET a blob, answering a 403 or a 404 as its status rather
 * than throwing, so a files copy can skip a blob it may not read or that went
 * after the listing. Any other failure throws, as {@link azureBlobSend} does.
 */
export async function azureBlobGet(
  target: AzureBlobTarget,
  blob: string,
  signal: AbortSignal | undefined,
): Promise<{ readonly response: Response; readonly what: string } | 403 | 404> {
  const what = `reading ${azureBlobLabel(target, blob)}`;
  const response = await azureBlobSend(target, {
    method: 'GET',
    blob,
    signal,
    what,
    accept: [403, 404],
  });
  if (response.status === 403 || response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return response.status;
  }
  return { response, what };
}

/** The folder a prefix names: `''`, or the prefix ending in `/`. */
const folderOf = (prefix: string | undefined): string =>
  prefix === undefined || prefix === '' ? '' : `${prefix.replace(/\/$/, '')}/`;

/**
 * The connection probe: list at most one blob under the prefix. It proves the
 * endpoint answers, the secret authorises, and it may list the folder the
 * readers will read.
 */
export async function azureBlobProbe(
  target: AzureBlobTarget,
  prefix: string | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const folder = folderOf(prefix);
  const response = await azureBlobSend(target, {
    method: 'GET',
    query: {
      restype: 'container',
      comp: 'list',
      maxresults: '1',
      ...(folder === '' ? {} : { prefix: folder }),
    },
    signal,
    what: `listing ${azureBlobLabel(target, folder)}`,
  });
  await response.body?.cancel().catch(() => undefined);
}

/** The most blobs one List Blobs page asks for: Azure's own ceiling. */
const LIST_PAGE_BLOBS = 5000;

/** One listed blob: its name, its size in bytes and its last-modified time (epoch ms). */
export interface AzureBlobListed {
  readonly key: string;
  readonly size: number;
  readonly lastModified: number;
}

/**
 * The names of the blobs directly in `folder` (`''`, or a name prefix ending
 * in `/`), in Azure's name order, across as many pages as it takes. A
 * subfolder is a `BlobPrefix` and is not descended into, and an ADLS Gen2
 * directory's own entry is not a file. More than `maxEntries` entries is a
 * `permanent` refusal, as an `fs` folder over its list limit is.
 */
export async function azureBlobListFolder(
  target: AzureBlobTarget,
  folder: string,
  options: {
    readonly maxEntries: number;
    readonly signal: AbortSignal | undefined;
    /** Blobs per page; only a test sets it. */
    readonly pageSize?: number;
  },
): Promise<string[]> {
  const listed = await azureBlobListObjects(target, folder, { ...options, recursive: false });
  return listed.map((o) => o.key);
}

/** The options of a folder listing. */
interface AzureBlobListOptions {
  readonly recursive: boolean;
  readonly maxEntries: number;
  readonly signal: AbortSignal | undefined;
  /** Blobs per page; only a test sets it. */
  readonly pageSize?: number;
}

/**
 * #1404 OR13 S4c — the blobs in `folder`, with their size and modified time,
 * in Azure's name order: directly in it, or (`recursive`) at every depth below
 * it. An ADLS Gen2 directory's own entry is not a file and is left out. The
 * entry limit is {@link azureBlobListFolder}'s.
 */
export async function azureBlobListObjects(
  target: AzureBlobTarget,
  folder: string,
  options: AzureBlobListOptions,
): Promise<AzureBlobListed[]> {
  return (await azureBlobListEntries(target, folder, options)).objects;
}

/**
 * #1404 OR13 S4d — {@link azureBlobListObjects}, and the subfolders: each
 * `BlobPrefix` Azure folded the listing into, and each ADLS Gen2 directory
 * entry, as a name ending in `/`. A recursive listing folds nothing, so its
 * subfolders are the directory entries alone: the caller derives the rest from
 * the names.
 */
export async function azureBlobListEntries(
  target: AzureBlobTarget,
  folder: string,
  options: AzureBlobListOptions,
): Promise<{ objects: AzureBlobListed[]; folders: string[] }> {
  const objects: AzureBlobListed[] = [];
  const folders: string[] = [];
  const label = azureBlobLabel(target, folder);
  let entries = 0;
  let marker: string | undefined;
  do {
    const response = await azureBlobSend(target, {
      method: 'GET',
      query: {
        restype: 'container',
        comp: 'list',
        ...(options.recursive ? {} : { delimiter: '/' }),
        maxresults: String(options.pageSize ?? LIST_PAGE_BLOBS),
        ...(folder === '' ? {} : { prefix: folder }),
        ...(marker === undefined ? {} : { marker }),
      },
      signal: options.signal,
      what: `listing ${label}`,
    });
    const body = await listingText(response, label, options.signal);
    const nameOf = (item: string) =>
      xmlUnescape(/<Name[^>]*>([^<]*)<\/Name>/.exec(item)?.[1] ?? '');
    const blobs: AzureBlobListed[] = [];
    const named: string[] = [];
    for (const [, item] of body.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
      if (/<ResourceType>directory<\/ResourceType>/.test(item!)) {
        named.push(`${nameOf(item!)}/`);
        continue;
      }
      const size = /<Content-Length>(\d+)<\/Content-Length>/.exec(item!)?.[1];
      const modified = /<Last-Modified>([^<]*)<\/Last-Modified>/.exec(item!)?.[1];
      blobs.push({
        key: nameOf(item!),
        size: size === undefined ? 0 : Number(size),
        lastModified: modified === undefined ? Number.NaN : Date.parse(modified),
      });
    }
    for (const [, item] of body.matchAll(/<BlobPrefix>([\s\S]*?)<\/BlobPrefix>/g)) {
      named.push(nameOf(item!));
    }
    entries += blobs.length + named.length;
    if (entries > options.maxEntries) {
      throw new DatasetIoError(
        'permanent',
        `${label} has more than the ${options.maxEntries}-entry list limit`,
      );
    }
    objects.push(...blobs);
    folders.push(...named);
    const next = /<NextMarker>([^<]+)<\/NextMarker>/.exec(body)?.[1];
    marker = next === undefined ? undefined : xmlUnescape(next);
  } while (marker !== undefined);
  return { objects, folders };
}

/** A listing's whole body; a fault mid-body is classified. */
async function listingText(
  response: Response,
  label: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  try {
    return await response.text();
  } catch (err) {
    if (aborted(signal)) {
      throw new DatasetIoError('cancelled', 'dataset read aborted', { cause: err });
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new DatasetIoError('transient', `listing ${label} failed mid-stream: ${message}`);
  }
}

/**
 * #1404 OR13 S4d — whether any blob's name starts with `folder` (a name
 * prefix ending in `/`): what makes a folder hold something. A directory entry
 * below it counts. One page of at most one blob.
 */
export async function azureBlobFolderHasEntry(
  target: AzureBlobTarget,
  folder: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const label = azureBlobLabel(target, folder);
  const response = await azureBlobSend(target, {
    method: 'GET',
    query: { restype: 'container', comp: 'list', maxresults: '1', prefix: folder },
    signal,
    what: `listing ${label}`,
  });
  return /<Blob>/.test(await listingText(response, label, signal));
}

/**
 * #1404 OR13 S4c — a blob's size and modified time, by Get Blob Properties (a
 * HEAD), or `null` when no blob is at `blob`. S4d: and its creation time, and
 * whether it is an ADLS Gen2 directory's own entry rather than a file.
 */
export async function azureBlobProperties(
  target: AzureBlobTarget,
  blob: string,
  signal: AbortSignal | undefined,
): Promise<(AzureBlobListed & { readonly created: number; readonly directory: boolean }) | null> {
  const response = await azureBlobSend(target, {
    method: 'HEAD',
    blob,
    signal,
    what: `checking ${azureBlobLabel(target, blob)}`,
    accept: [404],
  });
  if (response.status === 404) return null;
  const at = (header: string): number => {
    const value = response.headers.get(header);
    return value === null ? Number.NaN : Date.parse(value);
  };
  return {
    key: blob,
    size: Number(response.headers.get('content-length') ?? '0'),
    lastModified: at('last-modified'),
    created: at('x-ms-creation-time'),
    // A hierarchical namespace says so; a flat account marks a folder blob.
    directory:
      response.headers.get('x-ms-resource-type') === 'directory' ||
      response.headers.get('x-ms-meta-hdi_isfolder') === 'true',
  };
}

/**
 * #1404 OR13 S4c — Delete Blob. A blob already gone (404) is not an error, as
 * S3 answers a DELETE the same either way. A blob with snapshots is refused by
 * Azure (409 `SnapshotsPresent`) and the refusal is thrown: deleting the
 * snapshots too is not asked for.
 */
export async function azureBlobDelete(
  target: AzureBlobTarget,
  blob: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const response = await azureBlobSend(target, {
    method: 'DELETE',
    blob,
    signal,
    what: `deleting ${azureBlobLabel(target, blob)}`,
    accept: [404],
  });
  await response.body?.cancel().catch(() => undefined);
}

/** Whether a blob is at `blob`, by Get Blob Properties (a HEAD). */
export async function azureBlobExists(
  target: AzureBlobTarget,
  blob: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const response = await azureBlobSend(target, {
    method: 'HEAD',
    blob,
    signal,
    what: `checking ${azureBlobLabel(target, blob)}`,
    accept: [404],
  });
  return response.status !== 404;
}

/** {@link azureBlobUpload}'s answer when a conditional write found a blob already there. */
export const AZURE_BLOB_EXISTS = Symbol('azure-blob-exists');

/**
 * The size of each block of a large upload, and the most one Put Blob sends.
 * Azure allows far more of both; this bounds what one upload holds in memory.
 */
export const AZURE_BLOB_BLOCK_BYTES = 8 * 1024 * 1024;

/** Azure's limit on the committed blocks of one blob. */
const MAX_BLOCKS = 50_000;

/** `If-None-Match: *`: write only where no blob is. */
const IF_NONE_MATCH = { 'if-none-match': '*' } as const;

/**
 * Whether a conditional write's answer says a blob was already there: Azure
 * answers Put Blob with 409 `BlobAlreadyExists`, and a precondition with 412.
 * Any other 409 (a lease, say) is a real failure and throws.
 */
async function alreadyThere(
  target: AzureBlobTarget,
  response: Response,
  what: string,
): Promise<boolean> {
  if (response.status !== 409 && response.status !== 412) return false;
  const code = response.headers.get('x-ms-error-code');
  const body = await boundedText(response);
  if (
    response.status === 412 ||
    (code ?? /<Code>([^<]*)<\/Code>/.exec(body)?.[1]) === 'BlobAlreadyExists'
  ) {
    return true;
  }
  throw new DatasetIoError(
    statusKind(response.status),
    `${what} failed: ${redact(target, azureErrorText(response.status, body, code))}`,
  );
}

/** A block's id: the same length for every block of a blob, as Azure requires. */
const blockId = (index: number): string =>
  Buffer.from(`block-${String(index).padStart(6, '0')}`).toString('base64');

/**
 * #1404 OR13 S4b — upload `chunks` as the block blob at `blob`, holding at
 * most one block in memory. A body that fits in one block is one Put Blob; a
 * larger one is staged as blocks (Put Block) and committed by one Put Block
 * List, which is when Azure shows it. Either way the blob appears whole or not
 * at all: a body that fails, an abort, or a `beforeCommit` that throws leaves
 * the blob as it was. Staged blocks that are never committed are Azure's to
 * discard (it drops them after a week); there is no call to abort them.
 *
 * `beforeCommit` runs after the last chunk and before the blob is placed: a
 * copy's verify check. With `ifNoneMatch`, the placing write is conditional
 * (`If-None-Match: *`), and a blob already at the name answers
 * {@link AZURE_BLOB_EXISTS} and is left alone.
 */
export async function azureBlobUpload(
  target: AzureBlobTarget,
  blob: string,
  chunks: AsyncIterable<Buffer>,
  options: {
    readonly ifNoneMatch: boolean;
    readonly signal: AbortSignal | undefined;
    readonly beforeCommit?: () => void;
    /** The block size; only a test sets it. */
    readonly blockBytes?: number;
  },
): Promise<'written' | typeof AZURE_BLOB_EXISTS> {
  const { signal } = options;
  const blockBytes = options.blockBytes ?? AZURE_BLOB_BLOCK_BYTES;
  const where = azureBlobLabel(target, blob);
  const conditional = options.ifNoneMatch ? { accept: [409, 412] } : {};
  const condition = options.ifNoneMatch ? IF_NONE_MATCH : {};
  let held: Buffer[] = [];
  let heldBytes = 0;
  const ids: string[] = [];

  const take = (bytes: number): Buffer => {
    const all = Buffer.concat(held);
    held = bytes < all.length ? [all.subarray(bytes)] : [];
    heldBytes = all.length - Math.min(bytes, all.length);
    return all.subarray(0, bytes);
  };
  const sendBlock = async (body: Buffer): Promise<void> => {
    if (ids.length >= MAX_BLOCKS) {
      throw new DatasetIoError(
        'permanent',
        `writing ${where} failed: the blob is larger than ${MAX_BLOCKS} blocks of ${blockBytes} bytes`,
      );
    }
    const id = blockId(ids.length);
    const response = await azureBlobSend(target, {
      method: 'PUT',
      blob,
      query: { comp: 'block', blockid: id },
      body,
      signal,
      what: `writing block ${ids.length + 1} of ${where}`,
    });
    await response.body?.cancel().catch(() => undefined);
    ids.push(id);
  };

  for await (const chunk of chunks) {
    if (aborted(signal)) throw new DatasetIoError('cancelled', 'dataset write aborted');
    held.push(chunk);
    heldBytes += chunk.length;
    // A block is sent only once MORE than a block is held, so the last block
    // is never empty and a body of exactly one block is still one Put Blob.
    while (heldBytes > blockBytes) await sendBlock(take(blockBytes));
  }
  options.beforeCommit?.();
  if (aborted(signal)) throw new DatasetIoError('cancelled', 'dataset write aborted');

  let what: string;
  let response: Response;
  if (ids.length === 0) {
    what = `writing ${where}`;
    response = await azureBlobSend(target, {
      method: 'PUT',
      blob,
      body: take(heldBytes),
      headers: { 'x-ms-blob-type': 'BlockBlob', ...condition },
      signal,
      what,
      ...conditional,
    });
  } else {
    await sendBlock(take(heldBytes));
    what = `committing the blocks of ${where}`;
    response = await azureBlobSend(target, {
      method: 'PUT',
      blob,
      query: { comp: 'blocklist' },
      body: Buffer.from(
        '<?xml version="1.0" encoding="utf-8"?><BlockList>' +
          ids.map((id) => `<Latest>${id}</Latest>`).join('') +
          '</BlockList>',
        'utf8',
      ),
      headers: condition,
      signal,
      what,
      ...conditional,
    });
  }
  if (await alreadyThere(target, response, what)) return AZURE_BLOB_EXISTS;
  await response.body?.cancel().catch(() => undefined);
  return 'written';
}
