import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sharedKeyAuthorization } from '../connectors/azure-blob-client.js';

/**
 * #1404 OR13 S4a — a small Azure Blob service for tests, addressed as Azurite
 * is (`<endpoint>/<container>/<blob>`, the account in the endpoint's path):
 * one in-memory container, Get Blob, and List Blobs with a delimiter and
 * markers. It CHECKS every request's authorisation — a Shared Key signature
 * against the one account key it holds, or a SAS token's `sig` against the one
 * token it issued — so a wrong secret is refused as Azure refuses it (403
 * `AuthenticationFailed`).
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

export interface FakeAzureBlob {
  /** The endpoint a connection's `endpoint` names: the account's path-style root. */
  readonly endpoint: string;
  readonly account: string;
  readonly container: string;
  /** Store a blob, last modified now. */
  put(name: string, body: Buffer | string): void;
  /** Answer the next request with this status and Azure error code instead. */
  failNext(status: number, code: string): void;
  /** Every request's method and URL path, in order. */
  readonly requests: { readonly method: string; readonly path: string }[];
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

/** Whether the request carries a Shared Key signature or the SAS this server issued. */
function authorised(req: IncomingMessage, url: URL): boolean {
  if (url.searchParams.has('sig')) {
    const expected = new URLSearchParams(FAKE_AZURE_BLOB_SAS).get('sig');
    return url.searchParams.get('sig') === expected;
  }
  const authorization = req.headers.authorization;
  if (authorization === undefined) return false;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (name.startsWith('x-ms-') || name === 'content-length' || name === 'content-type') {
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
  sizeOf: (name: string) => number,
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
            `<Last-Modified>${new Date().toUTCString()}</Last-Modified>` +
            `<Content-Length>${sizeOf(e.name)}</Content-Length></Properties></Blob>`
          : `<BlobPrefix><Name>${xmlText(e.folder!)}</Name></BlobPrefix>`,
      )
      .join('') +
    `</Blobs>${next === undefined ? '<NextMarker />' : `<NextMarker>${xmlText(next)}</NextMarker>`}` +
    `</EnumerationResults>`
  );
}

export async function startFakeAzureBlob(container = 'bench'): Promise<FakeAzureBlob> {
  const blobs = new Map<string, Buffer>();
  const requests: { method: string; path: string }[] = [];
  let failure: { status: number; code: string } | undefined;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    requests.push({ method: req.method ?? 'GET', path: url.pathname });
    if (failure !== undefined) {
      const { status, code } = failure;
      failure = undefined;
      xmlError(res, status, code, 'injected by the test');
      return;
    }
    if (!authorised(req, url)) {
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
        listXml([...blobs.keys()].sort(), (n) => blobs.get(n)?.length ?? 0, {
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
    xmlError(res, 405, 'UnsupportedHttpVerb', 'The fake Blob service does not serve this request');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // A suite that forgets `close()` must not hold its worker open.
  server.unref();
  const { port } = server.address() as AddressInfo;

  return {
    endpoint: `http://127.0.0.1:${port}/${FAKE_AZURE_BLOB_ACCOUNT}`,
    account: FAKE_AZURE_BLOB_ACCOUNT,
    container,
    put(name, body) {
      blobs.set(name, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
    },
    failNext(status, code) {
      failure = { status, code };
    },
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err === undefined ? resolve() : reject(err)));
      }),
  };
}
