import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GCS_DEFAULT_TOKEN_URI,
  GCS_READ_ONLY_SCOPE,
  GCS_READ_WRITE_SCOPE,
  gcsObjectName,
  gcsTargetFrom,
  gcsUrl,
  parseServiceAccountKey,
  serviceAccountAssertion,
} from '../gcs-client.js';

/**
 * #1404 OR13 S5a — the GCS client's pure halves: the service account key
 * file, the signed sign-in assertion, the request URL and the name
 * confinement. The transport is covered against a fake GCS (`gcs.test.ts`).
 */

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const keyFile = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: 'service_account',
    project_id: 'example-project',
    private_key_id: 'abc123',
    private_key: PEM,
    client_email: 'loader@example-project.iam.gserviceaccount.com',
    client_id: '1234567890',
    token_uri: 'https://oauth2.googleapis.com/token',
    ...extra,
  });

const decode = (part: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;

describe('serviceAccountAssertion', () => {
  it("is an RS256 JWT with Google's claims, verified by the account's public key", () => {
    const key = parseServiceAccountKey(keyFile());
    const jwt = serviceAccountAssertion(key, GCS_READ_ONLY_SCOPE, 1_800_000_000);
    const [header, claims, signature] = jwt.split('.');
    expect(decode(header!)).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'abc123' });
    expect(decode(claims!)).toEqual({
      iss: 'loader@example-project.iam.gserviceaccount.com',
      scope: GCS_READ_ONLY_SCOPE,
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    });
    // Checked with the PUBLIC half, through `verify`, not the signer.
    expect(
      verify(
        'sha256',
        Buffer.from(`${header}.${claims}`),
        createPublicKey(publicKey.export({ type: 'spki', format: 'pem' })),
        Buffer.from(signature!, 'base64url'),
      ),
    ).toBe(true);
    expect(jwt).not.toMatch(/[+/=]/);
  });

  it("has no kid when the key file names no key id, and Google's token URI by default", () => {
    const file = JSON.parse(keyFile()) as Record<string, unknown>;
    delete file['private_key_id'];
    delete file['token_uri'];
    const key = parseServiceAccountKey(JSON.stringify(file));
    expect(key.tokenUri).toBe(GCS_DEFAULT_TOKEN_URI);
    const [header] = serviceAccountAssertion(key, GCS_READ_ONLY_SCOPE, 1).split('.');
    expect(decode(header!)).toEqual({ alg: 'RS256', typ: 'JWT' });
  });
});

describe('parseServiceAccountKey', () => {
  it('refuses what is not a service account key file, quoting none of it', () => {
    const bad = [
      'not json at all',
      '"a string"',
      '[]',
      keyFile({ type: 'authorized_user' }),
      keyFile({ client_email: undefined }),
      keyFile({ private_key: 'not a pem' }),
      keyFile({ token_uri: 'file:///etc/passwd' }),
    ];
    for (const secret of bad) {
      let caught: unknown;
      try {
        parseServiceAccountKey(secret);
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ kind: 'permanent' });
      const message = (caught as Error).message;
      expect(message).toContain("service account's JSON key file");
      expect(message).not.toContain('BEGIN');
      expect(message).not.toContain('not a pem');
      expect(message).not.toContain('/etc/passwd');
    }
  });

  it('refuses a key that is not RSA', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    expect(() => parseServiceAccountKey(keyFile({ private_key: ec }))).toThrow(/not an RSA key/);
  });
});

describe('gcsTargetFrom', () => {
  it('asks for a read-only token unless the connection allows writes', () => {
    expect(gcsTargetFrom({ bucket: 'landing' }, keyFile()).scope).toBe(GCS_READ_ONLY_SCOPE);
    expect(gcsTargetFrom({ bucket: 'landing', writable: true }, keyFile()).scope).toBe(
      GCS_READ_WRITE_SCOPE,
    );
  });
});

describe('gcsUrl', () => {
  it('encodes an object name as one path segment, and sorts the query', () => {
    expect(gcsUrl({ bucket: 'landing' }, 'team-a/in dir/a+b.csv', { alt: 'media' })).toBe(
      'https://storage.googleapis.com/storage/v1/b/landing/o/team-a%2Fin%20dir%2Fa%2Bb.csv?alt=media',
    );
    expect(
      gcsUrl({ bucket: 'landing', endpoint: 'http://127.0.0.1:4443/' }, undefined, {
        prefix: 'team-a/',
        delimiter: '/',
      }),
    ).toBe('http://127.0.0.1:4443/storage/v1/b/landing/o?delimiter=%2F&prefix=team-a%2F');
  });
});

describe('gcsObjectName', () => {
  it('confines a path under the prefix, and refuses one that climbs out', () => {
    expect(gcsObjectName('team-a/', 'in/a.csv')).toEqual({ ok: true, key: 'team-a/in/a.csv' });
    for (const path of ['../b/a.csv', '/abs.csv', 'a\\b.csv', 'a//b.csv', './a.csv']) {
      expect(gcsObjectName('team-a', path).ok).toBe(false);
    }
  });
});
