import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { generateKeyPairSync, randomUUID, verify, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';

/**
 * #1404 OR13 S5a — a small Google Cloud Storage for tests, speaking the JSON
 * API under `<endpoint>/storage/v1/b/<bucket>/o`: one in-memory bucket, an
 * object download (`alt=media`), and a listing with a delimiter and page
 * tokens. It also serves Google's token endpoint at `/token`: the JWT bearer
 * grant, whose assertion it CHECKS — the signature against the one service
 * account's public key it holds, the issuer, the audience, the scope and the
 * expiry — so a wrong key is refused as Google refuses it (400 `invalid_grant`).
 * Every storage request must carry a bearer token it issued and has not
 * expired, or is refused as Google refuses it (401 `authError`).
 *
 * The token endpoint can also stand in front of a REAL emulator, which takes
 * any token (`gcs.test.ts`'s live block).
 */

/** The one service account it knows. */
export const FAKE_GCS_CLIENT_EMAIL = 'studio-test@fake-project.iam.gserviceaccount.com';

const ACCOUNT = generateKeyPairSync('rsa', { modulusLength: 2048 });
/** A second key pair with the same account: what a wrong or revoked key looks like. */
const STRANGER = generateKeyPairSync('rsa', { modulusLength: 2048 });

/** A service account JSON key file, as Google issues it, signing in at `tokenUri`. */
export function fakeGcsKeyFile(tokenUri: string, wrongKey = false): string {
  const key: KeyObject = wrongKey ? STRANGER.privateKey : ACCOUNT.privateKey;
  return JSON.stringify({
    type: 'service_account',
    project_id: 'fake-project',
    private_key_id: 'fake-key-id',
    private_key: key.export({ type: 'pkcs8', format: 'pem' }).toString(),
    client_email: FAKE_GCS_CLIENT_EMAIL,
    client_id: '100000000000000000001',
    auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    token_uri: tokenUri,
  });
}

export interface FakeGcs {
  /** The endpoint a connection's `endpoint` names. */
  readonly endpoint: string;
  readonly bucket: string;
  /** The token endpoint its key files name. */
  readonly tokenUri: string;
  /** The key file of its service account; `wrongKey` signs with a key it does not know. */
  keyFile(wrongKey?: boolean): string;
  /** Store an object. */
  put(name: string, body: Buffer | string): void;
  /** An object's bytes, or undefined. */
  get(name: string): Buffer | undefined;
  /** Answer the next storage request with this status and Google error reason instead. */
  failNext(status: number, reason: string): void;
  /** Every storage request's method and URL path, in order. */
  readonly requests: { readonly method: string; readonly path: string }[];
  /** How many token requests it has answered. */
  readonly tokenRequests: number;
  /** The scope of the last token it issued. */
  readonly lastScope: string | undefined;
  /** The lifetime, in seconds, of the tokens it issues from now on. */
  tokenLifetime(seconds: number): void;
  close(): Promise<void>;
}

function jsonError(res: ServerResponse, status: number, reason: string, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      error: { code: status, message, errors: [{ message, domain: 'global', reason }] },
    }),
  );
}

async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

const SCOPES = new Set([
  'https://www.googleapis.com/auth/devstorage.read_only',
  'https://www.googleapis.com/auth/devstorage.read_write',
  'https://www.googleapis.com/auth/devstorage.full_control',
]);

/** The assertion's claims when it is signed by the account and addressed here, else why not. */
function checkAssertion(
  assertion: string,
  tokenUri: string,
): { ok: true; scope: string } | { ok: false; description: string } {
  const parts = assertion.split('.');
  if (parts.length !== 3) return { ok: false, description: 'Invalid JWT.' };
  const [header, claims, signature] = parts as [string, string, string];
  const signed = verify(
    'sha256',
    Buffer.from(`${header}.${claims}`),
    ACCOUNT.publicKey,
    Buffer.from(signature, 'base64url'),
  );
  if (!signed) return { ok: false, description: 'Invalid JWT Signature.' };
  let parsed: { alg?: unknown };
  let body: { iss?: unknown; aud?: unknown; scope?: unknown; exp?: unknown; iat?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as typeof parsed;
    body = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as typeof body;
  } catch {
    return { ok: false, description: 'Invalid JWT.' };
  }
  const now = Date.now() / 1000;
  if (parsed.alg !== 'RS256') return { ok: false, description: 'Invalid JWT algorithm.' };
  if (body.iss !== FAKE_GCS_CLIENT_EMAIL) return { ok: false, description: 'Invalid issuer.' };
  if (body.aud !== tokenUri) return { ok: false, description: 'Invalid JWT audience.' };
  if (typeof body.exp !== 'number' || body.exp < now || typeof body.iat !== 'number') {
    return { ok: false, description: 'Invalid JWT: Token must be a short-lived token.' };
  }
  if (typeof body.scope !== 'string' || !SCOPES.has(body.scope)) {
    return { ok: false, description: 'Invalid OAuth scope or ID token audience provided.' };
  }
  return { ok: true, scope: body.scope };
}

export async function startFakeGcs(bucket = 'bench'): Promise<FakeGcs> {
  const objects = new Map<string, Buffer>();
  const requests: { method: string; path: string }[] = [];
  const tokens = new Map<string, number>();
  let failure: { status: number; reason: string } | undefined;
  let tokenRequests = 0;
  let lastScope: string | undefined;
  let lifetime = 3600;
  let tokenUri = '';

  async function signIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    tokenRequests += 1;
    const form = new URLSearchParams((await bodyOf(req)).toString('utf8'));
    const refuse = (status: number, error: string, description: string): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error, error_description: description }));
    };
    if (
      req.method !== 'POST' ||
      !String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded') ||
      form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer'
    ) {
      refuse(400, 'unsupported_grant_type', 'Invalid grant_type.');
      return;
    }
    const checked = checkAssertion(form.get('assertion') ?? '', tokenUri);
    if (!checked.ok) {
      refuse(400, 'invalid_grant', checked.description);
      return;
    }
    const token = `ya29.fake-${randomUUID()}`;
    tokens.set(token, Date.now() + lifetime * 1000);
    lastScope = checked.scope;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: token, expires_in: lifetime, token_type: 'Bearer' }));
  }

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    if (url.pathname === '/token') {
      await signIn(req, res);
      return;
    }
    requests.push({ method: req.method ?? 'GET', path: url.pathname });
    if (failure !== undefined) {
      const { status, reason } = failure;
      failure = undefined;
      jsonError(res, status, reason, 'injected by the test');
      return;
    }
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const expires = bearer === undefined ? undefined : tokens.get(bearer);
    if (expires === undefined || expires <= Date.now()) {
      jsonError(res, 401, 'authError', 'Invalid Credentials');
      return;
    }
    const match = /^\/storage\/v1\/b\/([^/]+)\/o(?:\/([^/]+))?$/.exec(url.pathname);
    if (match === null || decodeURIComponent(match[1]!) !== bucket) {
      jsonError(res, 404, 'notFound', 'The specified bucket does not exist.');
      return;
    }
    if (req.method === 'GET' && match[2] === undefined) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const delimiter = url.searchParams.get('delimiter') ?? '';
      const max = Number(url.searchParams.get('maxResults') ?? '1000');
      const from = url.searchParams.get('pageToken') ?? '';
      // Objects and folded prefixes, in name order, as Google pages them.
      const entries: { name?: string; folder?: string; first: string }[] = [];
      const seen = new Set<string>();
      for (const name of [...objects.keys()].sort()) {
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        const cut = delimiter === '' ? -1 : rest.indexOf(delimiter);
        if (cut === -1) {
          entries.push({ name, first: name });
          continue;
        }
        const folder = prefix + rest.slice(0, cut + delimiter.length);
        if (seen.has(folder)) continue;
        seen.add(folder);
        entries.push({ folder, first: name });
      }
      const page = entries.filter((e) => from === '' || e.first >= from);
      const shown = page.slice(0, max);
      const next = page[max]?.first;
      const items = shown.filter((e) => e.name !== undefined);
      const prefixes = shown.filter((e) => e.folder !== undefined).map((e) => e.folder!);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          kind: 'storage#objects',
          ...(items.length === 0
            ? {}
            : {
                items: items.map((e) => ({
                  kind: 'storage#object',
                  name: e.name,
                  bucket,
                  size: String(objects.get(e.name!)!.length),
                })),
              }),
          ...(prefixes.length === 0 ? {} : { prefixes }),
          ...(next === undefined ? {} : { nextPageToken: next }),
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.searchParams.get('alt') === 'media') {
      const body = objects.get(decodeURIComponent(match[2]!));
      if (body === undefined) {
        jsonError(res, 404, 'notFound', `No such object: ${bucket}/${match[2]!}`);
        return;
      }
      res.writeHead(200, { 'content-length': body.length });
      res.end(body);
      return;
    }
    jsonError(res, 405, 'methodNotAllowed', 'The fake GCS does not serve this request');
  }

  const server = createServer((req, res) => {
    void serve(req, res).catch((err: unknown) => {
      jsonError(res, 500, 'backendError', err instanceof Error ? err.message : String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // A suite that forgets `close()` must not hold its worker open.
  server.unref();
  const { port } = server.address() as AddressInfo;
  const endpoint = `http://127.0.0.1:${port}`;
  tokenUri = `${endpoint}/token`;

  return {
    endpoint,
    bucket,
    tokenUri,
    keyFile: (wrongKey = false) => fakeGcsKeyFile(tokenUri, wrongKey),
    put(name, body) {
      objects.set(name, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
    },
    get: (name) => objects.get(name),
    failNext(status, reason) {
      failure = { status, reason };
    },
    requests,
    get tokenRequests() {
      return tokenRequests;
    },
    get lastScope() {
      return lastScope;
    },
    tokenLifetime(seconds) {
      lifetime = seconds;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err === undefined ? resolve() : reject(err)));
      }),
  };
}
