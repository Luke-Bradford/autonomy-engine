import { describe, expect, it } from 'vitest';
import { s3ObjectKey, s3Url, signV4, type S3Target } from '../s3-client.js';

/**
 * #1404 OR13 S1 — the S3 client's pure halves: the Signature V4 signer and the
 * key confinement. The transport is covered against a fake S3 server
 * (`s3.test.ts`) and, where one is configured, a live MinIO.
 */

// AWS's own worked example: "Signature Calculations for the Authorization
// Header: Transferring Payload in a Single Chunk", Example: GET Object.
// The documentation's example credential, not a real one. Assembled from parts
// so a secret scanner does not read it as a leaked key.
const AWS_EXAMPLE = {
  accessKeyId: ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join(''),
  secretAccessKey: ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/'),
};
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('signV4', () => {
  it("reproduces AWS's published GET Object signature", () => {
    const authorization = signV4(
      {
        method: 'GET',
        url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
        headers: {
          range: 'bytes=0-9',
          'x-amz-content-sha256': EMPTY_SHA256,
          'x-amz-date': '20130524T000000Z',
        },
        payloadHash: EMPTY_SHA256,
        region: 'us-east-1',
        now: new Date(Date.UTC(2013, 4, 24)),
      },
      AWS_EXAMPLE,
    );
    expect(authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=${AWS_EXAMPLE.accessKeyId}/20130524/us-east-1/s3/aws4_request,` +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });

  it("reproduces AWS's published ListObjects signature (a sorted, encoded query)", () => {
    const authorization = signV4(
      {
        method: 'GET',
        url: new URL('https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J'),
        headers: {
          'x-amz-content-sha256': EMPTY_SHA256,
          'x-amz-date': '20130524T000000Z',
        },
        payloadHash: EMPTY_SHA256,
        region: 'us-east-1',
        now: new Date(Date.UTC(2013, 4, 24)),
      },
      AWS_EXAMPLE,
    );
    expect(authorization).toContain(
      'Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7',
    );
  });

  it('never puts the secret access key in the header it returns', () => {
    const authorization = signV4(
      {
        method: 'GET',
        url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
        headers: { 'x-amz-date': '20130524T000000Z' },
        payloadHash: EMPTY_SHA256,
        region: 'us-east-1',
        now: new Date(Date.UTC(2013, 4, 24)),
      },
      AWS_EXAMPLE,
    );
    expect(authorization).not.toContain(AWS_EXAMPLE.secretAccessKey);
  });
});

describe('s3ObjectKey', () => {
  it('joins the prefix as a folder, with or without its trailing slash', () => {
    expect(s3ObjectKey('team-a/', 'in/x.csv')).toEqual({ ok: true, key: 'team-a/in/x.csv' });
    expect(s3ObjectKey('team-a', 'in/x.csv')).toEqual({ ok: true, key: 'team-a/in/x.csv' });
    expect(s3ObjectKey(undefined, 'x.csv')).toEqual({ ok: true, key: 'x.csv' });
    expect(s3ObjectKey('', 'x.csv')).toEqual({ ok: true, key: 'x.csv' });
  });

  it.each([
    ['../team-b/x.csv'],
    ['in/../../x.csv'],
    ['./x.csv'],
    ['/x.csv'],
    ['in\\x.csv'],
    [''],
    ['in//x.csv'],
  ])('refuses %j before any request is built', (path) => {
    const result = s3ObjectKey('team-a/', path);
    expect(result.ok).toBe(false);
  });

  it('refuses a stored prefix that climbs out of itself', () => {
    expect(s3ObjectKey('../other', 'x.csv').ok).toBe(false);
  });
});

describe('s3Url', () => {
  const base: S3Target = {
    region: 'eu-west-2',
    bucket: 'landing',
    credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
    timeoutMs: 1000,
  };

  it('addresses AWS virtual-hosted by default', () => {
    expect(s3Url(base, 'in/a b.csv').href).toBe(
      'https://landing.s3.eu-west-2.amazonaws.com/in/a%20b.csv',
    );
  });

  it('addresses an S3-compatible endpoint path-style by default', () => {
    expect(s3Url({ ...base, endpoint: 'http://minio:9000' }, 'in/x.csv').href).toBe(
      'http://minio:9000/landing/in/x.csv',
    );
  });

  it('encodes the characters encodeURIComponent leaves alone', () => {
    expect(s3Url({ ...base, endpoint: 'http://minio:9000' }, "it's (1)*!.csv").pathname).toBe(
      '/landing/it%27s%20%281%29%2A%21.csv',
    );
  });

  it('puts the query in sorted order', () => {
    expect(s3Url(base, undefined, { prefix: 'a', 'list-type': '2' }).search).toBe(
      '?list-type=2&prefix=a',
    );
  });
});
