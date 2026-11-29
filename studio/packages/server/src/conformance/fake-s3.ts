import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signV4, type S3Credentials } from '../connectors/s3-client.js';

/**
 * #1404 OR13 S1 — a small S3-compatible server for tests: path-style, one
 * in-memory bucket, GET and PUT object and ListObjectsV2 (S2: with a
 * delimiter and continuation tokens; S3a: HEAD object, multipart uploads and
 * `If-None-Match: *` conditional writes; S3b: DELETE object, and each listed
object's `Size` and `LastModified`). It CHECKS every request's
 * SigV4 signature against the one credential it holds, so a request signed
 * with the wrong secret is refused as S3 refuses it (403
 * `SignatureDoesNotMatch`).
 *
 * It recomputes the signature with the client's own signer, so on its own it
 * proves the request is consistent, not that AWS would accept it. That half is
 * `s3-client.test.ts` (AWS's published vectors) and the live MinIO block in
 * `s3.test.ts`.
 */

export const FAKE_S3_CREDENTIALS: S3Credentials = {
  accessKeyId: 'fake-access-key',
  secretAccessKey: 'fake-secret-key/with+specials',
};
export const FAKE_S3_REGION = 'us-east-1';

export interface FakeS3 {
  /** The endpoint a connection's `endpoint` names (path-style). */
  readonly endpoint: string;
  readonly bucket: string;
  /** Store an object, as an upload would, last modified now or at `modified`. */
  put(key: string, body: Buffer | string, modified?: Date): void;
  /** Every key under `prefix`, sorted. */
  keys(prefix?: string): string[];
  /** An object's bytes, or `undefined` when there is none. */
  get(key: string): Buffer | undefined;
  /** Multipart uploads begun and neither completed nor aborted. */
  pendingUploads(): number;
  /** Answer the next request with this status and S3 error code instead. */
  failNext(status: number, code: string): void;
  /** Every request's method and URL path, in order. */
  readonly requests: { readonly method: string; readonly path: string }[];
  close(): Promise<void>;
}

function xmlError(res: ServerResponse, status: number, code: string, message: string): void {
  res.writeHead(status, { 'content-type': 'application/xml' });
  res.end(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`,
  );
}

/** Whether the request carries a signature this server would have made. */
function signatureValid(req: IncomingMessage): boolean {
  const authorization = req.headers.authorization;
  if (authorization === undefined) return false;
  const match = /Credential=([^/]+)\/\d{8}\/([^/]+)\/s3\/aws4_request,SignedHeaders=([^,]+),/.exec(
    authorization,
  );
  if (match === null) return false;
  const [, accessKeyId, region, signedHeaders] = match;
  if (accessKeyId !== FAKE_S3_CREDENTIALS.accessKeyId) return false;
  const date = String(req.headers['x-amz-date'] ?? '');
  const parsed = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(date);
  if (parsed === null) return false;
  const now = new Date(
    Date.UTC(+parsed[1]!, +parsed[2]! - 1, +parsed[3]!, +parsed[4]!, +parsed[5]!, +parsed[6]!),
  );
  const headers: Record<string, string> = {};
  for (const name of signedHeaders!.split(';')) {
    if (name === 'host') continue;
    headers[name] = String(req.headers[name] ?? '');
  }
  const expected = signV4(
    {
      method: req.method ?? 'GET',
      url: new URL(req.url ?? '/', `http://${req.headers.host}`),
      headers,
      payloadHash: String(req.headers['x-amz-content-sha256'] ?? ''),
      region: region!,
      now,
    },
    FAKE_S3_CREDENTIALS,
  );
  return expected === authorization;
}

/** XML text: the five characters XML reserves, escaped as S3 escapes them. */
function xmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * One ListObjectsV2 page: the keys under `prefix`, after `after` (the previous
 * page's token, which here is its last key), folded at `delimiter` into
 * common prefixes, at most `maxKeys` entries.
 */
function listXml(
  bucket: string,
  allKeys: readonly string[],
  facts: (key: string) => { readonly size: number; readonly modified: Date },
  query: { prefix: string; delimiter: string; after: string; maxKeys: number },
): string {
  // `at` is the last key an entry covers: the key itself, or a folder's last key.
  const entries: { key?: string; folder?: string; at: string }[] = [];
  const folders = new Map<string, { folder: string; at: string }>();
  for (const key of allKeys) {
    if (!key.startsWith(query.prefix) || key <= query.after) continue;
    const rest = key.slice(query.prefix.length);
    const cut = query.delimiter === '' ? -1 : rest.indexOf(query.delimiter);
    if (cut === -1) {
      entries.push({ key, at: key });
      continue;
    }
    const folder = query.prefix + rest.slice(0, cut + query.delimiter.length);
    const seen = folders.get(folder);
    if (seen !== undefined) {
      seen.at = key;
      continue;
    }
    const entry = { folder, at: key };
    folders.set(folder, entry);
    entries.push(entry);
  }
  const shown = entries.slice(0, query.maxKeys);
  const truncated = entries.length > query.maxKeys;
  // The token is the last key the page covered, so a folded folder is never
  // listed again on the next page.
  const last = shown.length === 0 ? '' : shown[shown.length - 1]!.at;
  return (
    `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${xmlText(bucket)}</Name>` +
    `<Prefix>${xmlText(query.prefix)}</Prefix><KeyCount>${shown.length}</KeyCount><MaxKeys>${query.maxKeys}</MaxKeys>` +
    `<IsTruncated>${truncated}</IsTruncated>` +
    (truncated ? `<NextContinuationToken>${xmlText(last)}</NextContinuationToken>` : '') +
    shown
      .map((e) =>
        e.key !== undefined
          ? `<Contents><Key>${xmlText(e.key)}</Key>` +
            `<LastModified>${facts(e.key).modified.toISOString()}</LastModified>` +
            `<Size>${facts(e.key).size}</Size></Contents>`
          : `<CommonPrefixes><Prefix>${xmlText(e.folder!)}</Prefix></CommonPrefixes>`,
      )
      .join('') +
    `</ListBucketResult>`
  );
}

export async function startFakeS3(bucket = 'bench'): Promise<FakeS3> {
  const objects = new Map<string, Buffer>();
  const modified = new Map<string, Date>();
  const store = (key: string, body: Buffer, at = new Date()): void => {
    objects.set(key, body);
    // S3 keeps whole seconds.
    modified.set(key, new Date(Math.floor(at.getTime() / 1000) * 1000));
  };
  const facts = (key: string) => ({
    size: objects.get(key)?.length ?? 0,
    modified: modified.get(key) ?? new Date(0),
  });
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  let uploadSeq = 0;
  const requests: { method: string; path: string }[] = [];
  let failure: { status: number; code: string } | undefined;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake-s3');
    requests.push({ method: req.method ?? 'GET', path: url.pathname });
    if (failure !== undefined) {
      const { status, code } = failure;
      failure = undefined;
      xmlError(res, status, code, 'injected by the test');
      return;
    }
    if (!signatureValid(req)) {
      xmlError(
        res,
        403,
        'SignatureDoesNotMatch',
        'The request signature we calculated does not match',
      );
      return;
    }
    const [, bucketName = '', ...rest] = url.pathname.split('/');
    if (decodeURIComponent(bucketName) !== bucket) {
      xmlError(res, 404, 'NoSuchBucket', 'The specified bucket does not exist');
      return;
    }
    const key = rest.map(decodeURIComponent).join('/');
    if (req.method === 'GET' && key === '' && url.searchParams.get('list-type') === '2') {
      const keys = [...objects.keys()].sort();
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(
        listXml(bucket, keys, facts, {
          prefix: url.searchParams.get('prefix') ?? '',
          delimiter: url.searchParams.get('delimiter') ?? '',
          after: url.searchParams.get('continuation-token') ?? '',
          maxKeys: Number(url.searchParams.get('max-keys') ?? '1000'),
        }),
      );
      return;
    }
    if (req.method === 'GET' && key !== '') {
      const body = objects.get(key);
      if (body === undefined) {
        xmlError(res, 404, 'NoSuchKey', 'The specified key does not exist.');
        return;
      }
      res.writeHead(200, { 'content-length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'HEAD' && key !== '') {
      const body = objects.get(key);
      res.writeHead(body === undefined ? 404 : 200, {
        'content-length': body?.length ?? 0,
        ...(body === undefined ? {} : { 'last-modified': facts(key).modified.toUTCString() }),
      });
      res.end();
      return;
    }
    // S3 answers 204 whether or not the object was there.
    if (req.method === 'DELETE' && key !== '' && !url.searchParams.has('uploadId')) {
      objects.delete(key);
      modified.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    // A conditional write (`If-None-Match: *`) is refused when the key is taken.
    const taken = (): boolean => req.headers['if-none-match'] === '*' && objects.has(key);
    const uploadId = url.searchParams.get('uploadId');
    if (req.method === 'POST' && key !== '' && url.searchParams.has('uploads')) {
      const id = `upload-${++uploadSeq}`;
      uploads.set(id, { key, parts: new Map() });
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${xmlText(bucket)}</Bucket>` +
          `<Key>${xmlText(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
      return;
    }
    if (uploadId !== null) {
      const upload = uploads.get(uploadId);
      if (upload === undefined || upload.key !== key) {
        xmlError(res, 404, 'NoSuchUpload', 'The specified upload does not exist.');
        return;
      }
      if (req.method === 'DELETE') {
        uploads.delete(uploadId);
        res.writeHead(204);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (req.method === 'PUT') {
          const partNumber = Number(url.searchParams.get('partNumber'));
          upload.parts.set(partNumber, body);
          res.writeHead(200, { etag: `"etag-${uploadId}-${partNumber}"` });
          res.end();
          return;
        }
        if (req.method === 'POST') {
          if (taken()) {
            xmlError(res, 412, 'PreconditionFailed', 'At least one of the preconditions failed');
            return;
          }
          const named = [
            ...body
              .toString('utf8')
              .matchAll(/<PartNumber>(\d+)<\/PartNumber>\s*<ETag>([^<]*)<\/ETag>/g),
          ];
          const ordered: Buffer[] = [];
          for (const [, n, etag] of named) {
            const part = upload.parts.get(Number(n));
            if (part === undefined || etag !== `"etag-${uploadId}-${n}"`) {
              xmlError(
                res,
                400,
                'InvalidPart',
                'One or more of the specified parts could not be found.',
              );
              return;
            }
            ordered.push(part);
          }
          store(key, Buffer.concat(ordered));
          uploads.delete(uploadId);
          res.writeHead(200, { 'content-type': 'application/xml' });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Key>${xmlText(key)}</Key></CompleteMultipartUploadResult>`,
          );
          return;
        }
        xmlError(res, 405, 'MethodNotAllowed', 'Not a multipart request');
      });
      return;
    }
    if (req.method === 'PUT' && key !== '') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        if (taken()) {
          xmlError(res, 412, 'PreconditionFailed', 'At least one of the preconditions failed');
          return;
        }
        store(key, Buffer.concat(chunks));
        res.writeHead(200);
        res.end();
      });
      return;
    }
    xmlError(res, 405, 'MethodNotAllowed', 'The fake S3 does not serve this request');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // A suite that forgets `close()` must not hold its worker open.
  server.unref();
  const { port } = server.address() as AddressInfo;

  return {
    endpoint: `http://127.0.0.1:${port}`,
    bucket,
    put(key, body, at) {
      store(key, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'), at);
    },
    keys: (prefix = '') => [...objects.keys()].filter((k) => k.startsWith(prefix)).sort(),
    get: (key) => objects.get(key),
    pendingUploads: () => uploads.size,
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
