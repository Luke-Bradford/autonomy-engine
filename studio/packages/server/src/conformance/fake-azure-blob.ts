import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { sharedKeyAuthorization } from '../connectors/azure-blob-client.js';

/**
 * #1404 OR13 S4a — a small Azure Blob service for tests, addressed as Azurite
 * is (`<endpoint>/<container>/<blob>`, the account in the endpoint's path):
 * one in-memory container, Get Blob, and List Blobs with a delimiter and
 * markers; and, for the sink (#1404 S4b), Get Blob Properties (HEAD), Put
 * Blob, Put Block and Put Block List, with `If-None-Match: *` refused as Azure
 * refuses it (409 `BlobAlreadyExists`); and, for Delete (#1404 S4c), Delete
 * Blob, each blob's `Last-Modified`, and ADLS Gen2 directory entries; and,
 * for Get metadata (#1404 S4d), each blob's `x-ms-creation-time` and a
 * directory's own properties. It CHECKS every request's authorisation — a Shared Key signature
 * against the one account key it holds, or a SAS token's `sig` against the one
 * token it issued — so a wrong secret is refused as Azure refuses it (403
 * `AuthenticationFailed`). For a service principal (#1404 S4f) it also serves
 * Entra ID's client-credentials token endpoint at `/<tenant>/oauth2/v2.0/token`
 * and honours the bearer tokens it issued until they expire.
 *
 * It recomputes the Shared Key signature with the client's own signer, so on
 * its own it proves the request is consistent, not that Azure would accept it.
 * That half is `azure-blob-client.test.ts` (Microsoft's documented
 * string-to-sign, and an HMAC computed outside this code) and the live Azurite
 * block in `azure-blob.test.ts`.
 */

export const FAKE_AZURE_BLOB_ACCOUNT = 'fakeaccount';
/** A base64 account key, as Azure issues them. */
export const FAKE_AZURE_BLOB_KEY = Buffer.from('fake-azure-account-key/with+specials').toString(
  'base64',
);
/** The one SAS token it honours; its `sig` has characters a URL must encode. */
export const FAKE_AZURE_BLOB_SAS = 'sv=2021-08-06&ss=b&srt=co&sp=rl&sig=fake%2Bsas%2Fsig%3D';
/** #1404 S4f — the tenant its sign-in endpoint serves. */
export const FAKE_AZURE_TENANT = 'fake-tenant.onmicrosoft.com';
/** #1404 S4f — the client secret of every service principal it knows. */
export const FAKE_AZURE_CLIENT_SECRET = 'fake~client.secret_with+specials';

export interface FakeAzureBlob {
  /** The endpoint a connection's `endpoint` names: the account's path-style root. */
  readonly endpoint: string;
  readonly account: string;
  readonly container: string;
  /** Store a blob, last modified now or at `modified`. */
  put(name: string, body: Buffer | string, modified?: Date): void;
  /** Add an ADLS Gen2 directory entry at `name`, as a hierarchical namespace lists it. */
  putDirectory(name: string): void;
  /** Every blob and directory name under `prefix`, sorted. */
  names(prefix?: string): string[];
  /** A committed blob's bytes, or undefined. */
  get(name: string): Buffer | undefined;
  /** How many staged blocks wait, uncommitted, for `name`. */
  uncommittedBlocks(name: string): number;
  /** Answer the next request (the next with `method`, when named) with this status and Azure error code instead. */
  failNext(status: number, code: string, method?: string): void;
  /** Every Blob request's method, URL path and `comp` query value (`''` for none), in order. */
  readonly requests: { readonly method: string; readonly path: string; readonly comp: string }[];
  /** #1404 S4f — the sign-in endpoint a connection's `authorityHost` names. */
  readonly authority: string;
  /** #1404 S4f — the tenant it signs in to. */
  readonly tenant: string;
  /** #1404 S4f — let a service principal with this client ID sign in. */
  registerClient(clientId: string): void;
  /** #1404 S4f — how many token requests it has answered. */
  readonly tokenRequests: number;
  /** #1404 S4f — the lifetime, in seconds, of the tokens it issues from now on. */
  tokenLifetime(seconds: number): void;
  /** #1404 S4f — answer the next token request with this status. */
  failNextToken(status: number): void;
  close(): Promise<void>;
}

function xmlError(res: ServerResponse, status: number, code: string, message: string): void {
  res.writeHead(status, { 'content-type': 'application/xml', 'x-ms-error-code': code });
  res.end(
    `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code>` +
      `<Message>${message}\nRequestId:fake\nTime:${new Date().toISOString()}</Message></Error>`,
  );
}

/** XML text: the five characters XML reserves, escaped. */
function xmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** The standard headers Shared Key signs, as the client sends them. */
const SIGNED_HEADERS = new Set([
  'content-encoding',
  'content-language',
  'content-length',
  'content-md5',
  'content-type',
  'if-modified-since',
  'if-match',
  'if-none-match',
  'if-unmodified-since',
  'range',
]);

/** A request's whole body. */
async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * Whether the request carries a Shared Key signature, the SAS this server
 * issued, or a bearer token its sign-in endpoint issued and has not expired.
 */
function authorised(req: IncomingMessage, url: URL, tokens: Map<string, number>): boolean {
  if (url.searchParams.has('sig')) {
    const expected = new URLSearchParams(FAKE_AZURE_BLOB_SAS).get('sig');
    return url.searchParams.get('sig') === expected;
  }
  const authorization = req.headers.authorization;
  if (authorization === undefined) return false;
  if (authorization.startsWith('Bearer ')) {
    const expires = tokens.get(authorization.slice('Bearer '.length));
    return expires !== undefined && expires > Date.now();
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (name.startsWith('x-ms-') || SIGNED_HEADERS.has(name)) {
      headers[name] = String(value);
    }
  }
  const expected = sharedKeyAuthorization(
    { method: req.method ?? 'GET', url, headers, account: FAKE_AZURE_BLOB_ACCOUNT },
    FAKE_AZURE_BLOB_KEY,
  );
  return expected === authorization;
}

/**
 * One List Blobs page: the names under `prefix`, from `marker` (the first name
 * of this page) on, folded at `delimiter` into blob prefixes, at most
 * `maxResults` entries.
 */
function listXml(
  names: readonly string[],
  facts: (name: string) => {
    readonly size: number;
    readonly modified: Date;
    readonly directory: boolean;
  },
  query: { prefix: string; delimiter: string; marker: string; maxResults: number },
): string {
  const entries: { name?: string; folder?: string; first: string }[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (!name.startsWith(query.prefix)) continue;
    const rest = name.slice(query.prefix.length);
    const cut = query.delimiter === '' ? -1 : rest.indexOf(query.delimiter);
    if (cut === -1) {
      entries.push({ name, first: name });
      continue;
    }
    const folder = query.prefix + rest.slice(0, cut + query.delimiter.length);
    if (seen.has(folder)) continue;
    seen.add(folder);
    entries.push({ folder, first: name });
  }
  const from = entries.filter((e) => query.marker === '' || e.first >= query.marker);
  const shown = from.slice(0, query.maxResults);
  const next = from[query.maxResults]?.first;
  return (
    `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ContainerName="c">` +
    `<Prefix>${xmlText(query.prefix)}</Prefix><MaxResults>${query.maxResults}</MaxResults><Blobs>` +
    shown
      .map((e) =>
        e.name !== undefined
          ? `<Blob><Name>${xmlText(e.name)}</Name><Properties>` +
            `<Last-Modified>${facts(e.name).modified.toUTCString()}</Last-Modified>` +
            `<Content-Length>${facts(e.name).size}</Content-Length>` +
            (facts(e.name).directory ? '<ResourceType>directory</ResourceType>' : '') +
            `</Properties></Blob>`
          : `<BlobPrefix><Name>${xmlText(e.folder!)}</Name></BlobPrefix>`,
      )
      .join('') +
    `</Blobs>${next === undefined ? '<NextMarker />' : `<NextMarker>${xmlText(next)}</NextMarker>`}` +
    `</EnumerationResults>`
  );
}

export async function startFakeAzureBlob(container = 'bench'): Promise<FakeAzureBlob> {
  const blobs = new Map<string, Buffer>();
  const modified = new Map<string, Date>();
  const created = new Map<string, Date>();
  const directories = new Set<string>();
  const store = (name: string, body: Buffer, at = new Date()): void => {
    blobs.set(name, body);
    // Azure keeps whole seconds.
    const when = new Date(Math.floor(at.getTime() / 1000) * 1000);
    modified.set(name, when);
    // An overwrite keeps the blob's creation time, as Azure does.
    if (!created.has(name)) created.set(name, when);
  };
  const facts = (name: string) => ({
    size: blobs.get(name)?.length ?? 0,
    modified: modified.get(name) ?? new Date(0),
    directory: directories.has(name),
  });
  /** Staged blocks by blob name, then by block id. */
  const staged = new Map<string, Map<string, Buffer>>();
  const requests: { method: string; path: string; comp: string }[] = [];
  let failure: { status: number; code: string; method: string | undefined } | undefined;
  /** S4f — issued bearer tokens by their expiry (epoch ms), and the clients that may sign in. */
  const tokens = new Map<string, number>();
  const clients = new Set<string>();
  let tokenRequests = 0;
  let lifetime = 3600;
  let tokenFailure: number | undefined;

  const server = createServer((req, res) => {
    void serve(req, res).catch((err: unknown) => {
      xmlError(res, 500, 'InternalError', err instanceof Error ? err.message : String(err));
    });
  });

  /** #1404 S4f — Entra ID's client-credentials token endpoint, as it answers. */
  async function signIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    tokenRequests += 1;
    const form = new URLSearchParams((await bodyOf(req)).toString('utf8'));
    const refuse = (status: number, error: string, description: string): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error,
          error_description: `${description}\r\nTrace ID: 0000\r\nCorrelation ID: 0000\r\nTimestamp: ${new Date().toISOString()}`,
          error_codes: [Number(/AADSTS(\d+)/.exec(description)?.[1] ?? 0)],
        }),
      );
    };
    if (tokenFailure !== undefined) {
      const status = tokenFailure;
      tokenFailure = undefined;
      refuse(status, 'temporarily_unavailable', 'AADSTS90033: A transient error has occurred.');
      return;
    }
    if (
      req.method !== 'POST' ||
      !String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded') ||
      form.get('grant_type') !== 'client_credentials' ||
      form.get('scope') !== 'https://storage.azure.com/.default'
    ) {
      refuse(400, 'invalid_request', 'AADSTS900144: The request body is not as expected.');
      return;
    }
    if (!clients.has(form.get('client_id') ?? '')) {
      refuse(400, 'unauthorized_client', 'AADSTS700016: Application not found in the directory.');
      return;
    }
    if (form.get('client_secret') !== FAKE_AZURE_CLIENT_SECRET) {
      refuse(401, 'invalid_client', 'AADSTS7000215: Invalid client secret provided.');
      return;
    }
    const token = `fake-token-${randomUUID()}`;
    tokens.set(token, Date.now() + lifetime * 1000);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        token_type: 'Bearer',
        expires_in: lifetime,
        ext_expires_in: lifetime,
        access_token: token,
      }),
    );
  }

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    if (url.pathname === `/${FAKE_AZURE_TENANT}/oauth2/v2.0/token`) {
      await signIn(req, res);
      return;
    }
    const comp = url.searchParams.get('comp') ?? '';
    requests.push({ method: req.method ?? 'GET', path: url.pathname, comp });
    if (failure !== undefined && (failure.method === undefined || failure.method === req.method)) {
      const { status, code } = failure;
      failure = undefined;
      xmlError(res, status, code, 'injected by the test');
      return;
    }
    if (!authorised(req, url, tokens)) {
      xmlError(
        res,
        403,
        'AuthenticationFailed',
        'Server failed to authenticate the request. Make sure the value of Authorization header is formed correctly including the signature.',
      );
      return;
    }
    const [, account = '', containerName = '', ...rest] = url.pathname.split('/');
    if (account !== FAKE_AZURE_BLOB_ACCOUNT || decodeURIComponent(containerName) !== container) {
      xmlError(res, 404, 'ContainerNotFound', 'The specified container does not exist.');
      return;
    }
    const name = rest.map(decodeURIComponent).join('/');
    if (
      req.method === 'GET' &&
      name === '' &&
      url.searchParams.get('restype') === 'container' &&
      url.searchParams.get('comp') === 'list'
    ) {
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(
        listXml([...blobs.keys()].sort(), facts, {
          prefix: url.searchParams.get('prefix') ?? '',
          delimiter: url.searchParams.get('delimiter') ?? '',
          marker: url.searchParams.get('marker') ?? '',
          maxResults: Number(url.searchParams.get('maxresults') ?? '5000'),
        }),
      );
      return;
    }
    if (req.method === 'GET' && name !== '') {
      const body = blobs.get(name);
      if (body === undefined) {
        xmlError(res, 404, 'BlobNotFound', 'The specified blob does not exist.');
        return;
      }
      res.writeHead(200, { 'content-length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'HEAD' && name !== '') {
      const body = blobs.get(name);
      res.writeHead(body === undefined ? 404 : 200, {
        'content-length': body?.length ?? 0,
        ...(body === undefined
          ? { 'x-ms-error-code': 'BlobNotFound' }
          : {
              'last-modified': facts(name).modified.toUTCString(),
              'x-ms-creation-time': (created.get(name) ?? new Date(0)).toUTCString(),
              // As a hierarchical namespace answers for a directory (#1404 S4d).
              ...(directories.has(name)
                ? { 'x-ms-resource-type': 'directory', 'x-ms-meta-hdi_isfolder': 'true' }
                : {}),
            }),
      });
      res.end();
      return;
    }
    if (req.method === 'DELETE' && name !== '') {
      if (!blobs.has(name)) {
        xmlError(res, 404, 'BlobNotFound', 'The specified blob does not exist.');
        return;
      }
      blobs.delete(name);
      modified.delete(name);
      created.delete(name);
      directories.delete(name);
      res.writeHead(202);
      res.end();
      return;
    }
    if (req.method === 'PUT' && name !== '') {
      const body = await bodyOf(req);
      const exists = (): boolean => {
        if (req.headers['if-none-match'] !== '*' || !blobs.has(name)) return false;
        xmlError(res, 409, 'BlobAlreadyExists', 'The specified blob already exists.');
        return true;
      };
      if (comp === 'block') {
        const id = url.searchParams.get('blockid') ?? '';
        const blocks = staged.get(name) ?? new Map<string, Buffer>();
        blocks.set(id, body);
        staged.set(name, blocks);
        res.writeHead(201);
        res.end();
        return;
      }
      if (comp === 'blocklist') {
        if (exists()) return;
        const blocks = staged.get(name) ?? new Map<string, Buffer>();
        const ids = [...body.toString('utf8').matchAll(/<Latest>([^<]*)<\/Latest>/g)].map(
          (m) => m[1]!,
        );
        if (ids.some((id) => !blocks.has(id))) {
          xmlError(res, 400, 'InvalidBlockList', 'The specified block list is invalid.');
          return;
        }
        store(name, Buffer.concat(ids.map((id) => blocks.get(id)!)));
        staged.delete(name);
        res.writeHead(201);
        res.end();
        return;
      }
      if (comp === '' && req.headers['x-ms-blob-type'] === 'BlockBlob') {
        if (exists()) return;
        staged.delete(name);
        store(name, body);
        res.writeHead(201);
        res.end();
        return;
      }
    }
    xmlError(res, 405, 'UnsupportedHttpVerb', 'The fake Blob service does not serve this request');
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // A suite that forgets `close()` must not hold its worker open.
  server.unref();
  const { port } = server.address() as AddressInfo;

  return {
    endpoint: `http://127.0.0.1:${port}/${FAKE_AZURE_BLOB_ACCOUNT}`,
    account: FAKE_AZURE_BLOB_ACCOUNT,
    container,
    put(name, body, at) {
      store(name, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'), at);
    },
    putDirectory(name) {
      store(name, Buffer.alloc(0));
      directories.add(name);
    },
    names: (prefix = '') => [...blobs.keys()].filter((n) => n.startsWith(prefix)).sort(),
    get: (name) => blobs.get(name),
    uncommittedBlocks: (name) => staged.get(name)?.size ?? 0,
    failNext(status, code, method) {
      failure = { status, code, method };
    },
    requests,
    authority: `http://127.0.0.1:${port}`,
    tenant: FAKE_AZURE_TENANT,
    registerClient(clientId) {
      clients.add(clientId);
    },
    get tokenRequests() {
      return tokenRequests;
    },
    tokenLifetime(seconds) {
      lifetime = seconds;
    },
    failNextToken(status) {
      tokenFailure = status;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err === undefined ? resolve() : reject(err)));
      }),
  };
}
