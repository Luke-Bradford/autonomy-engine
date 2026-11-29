import { describe, expect, it } from 'vitest';
import {
  azureBlobName,
  azureBlobUrl,
  sasQuery,
  sharedKeyAuthorization,
  sharedKeyStringToSign,
} from '../azure-blob-client.js';

/**
 * #1404 OR13 S4a — the Azure Blob client's pure halves: the Shared Key
 * signer, the request URL and the name confinement. The transport is covered
 * against a fake Blob service (`azure-blob.test.ts`) and, where one is
 * configured, a live Azurite.
 */

// Azurite's published development key (the emulator's well-known account key),
// assembled from parts so a secret scanner does not read it as a leaked key.
const AZURITE_KEY = [
  'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq',
  'K1SZFPTOtr',
  'KBHBeksoGMGw==',
].join('/');

const DOC_HEADERS = {
  'x-ms-date': 'Sun, 11 Oct 2009 21:49:13 GMT',
  'x-ms-version': '2009-09-19',
};

describe('sharedKeyStringToSign', () => {
  it("matches Microsoft's documented string-to-sign for an emulator request", () => {
    // "Authorize with Shared Key": the emulator's path repeats the account,
    // and every query parameter is a lower-case `name:value` line, sorted.
    expect(
      sharedKeyStringToSign({
        method: 'GET',
        url: new URL(
          'http://127.0.0.1:10000/myaccount/mycontainer?restype=container&comp=metadata&timeout=20',
        ),
        headers: DOC_HEADERS,
        account: 'myaccount',
      }),
    ).toBe(
      'GET\n\n\n\n\n\n\n\n\n\n\n\n' +
        'x-ms-date:Sun, 11 Oct 2009 21:49:13 GMT\nx-ms-version:2009-09-19\n' +
        '/myaccount/myaccount/mycontainer\ncomp:metadata\nrestype:container\ntimeout:20',
    );
  });

  it('signs the encoded path, the content length of a body, and only x-ms- headers', () => {
    expect(
      sharedKeyStringToSign({
        method: 'PUT',
        url: new URL('https://myaccount.blob.core.windows.net/mycontainer/dir%20a/file.csv'),
        headers: {
          ...DOC_HEADERS,
          'content-length': '12',
          'content-type': 'text/csv',
          accept: 'ignored',
        },
        account: 'myaccount',
      }),
    ).toBe(
      'PUT\n\n\n12\n\ntext/csv\n\n\n\n\n\n\n' +
        'x-ms-date:Sun, 11 Oct 2009 21:49:13 GMT\nx-ms-version:2009-09-19\n' +
        '/myaccount/mycontainer/dir%20a/file.csv',
    );
  });

  it('leaves a zero content length empty, as version 2015-02-21 and later require', () => {
    const toSign = sharedKeyStringToSign({
      method: 'GET',
      url: new URL('https://myaccount.blob.core.windows.net/mycontainer/a.csv'),
      headers: { ...DOC_HEADERS, 'content-length': '0' },
      account: 'myaccount',
    });
    expect(toSign.startsWith('GET\n\n\n\n')).toBe(true);
  });
});

describe('sharedKeyAuthorization', () => {
  // The signatures below were computed outside this code: Python's `hmac`
  // over the same string-to-sign with the base64-decoded Azurite key.
  it('signs the documented emulator request as an independent HMAC does', () => {
    expect(
      sharedKeyAuthorization(
        {
          method: 'GET',
          url: new URL(
            'http://127.0.0.1:10000/myaccount/mycontainer?restype=container&comp=metadata&timeout=20',
          ),
          headers: DOC_HEADERS,
          account: 'myaccount',
        },
        AZURITE_KEY,
      ),
    ).toBe('SharedKey myaccount:Su5rvibNeMxB7A4I87rOtEgCDtdICsL8v5H+yJs0W+M=');
  });

  it('signs a blob GET with an encoded name as an independent HMAC does', () => {
    expect(
      sharedKeyAuthorization(
        {
          method: 'GET',
          url: new URL('https://myaccount.blob.core.windows.net/mycontainer/dir%20a/file.csv'),
          headers: DOC_HEADERS,
          account: 'myaccount',
        },
        AZURITE_KEY,
      ),
    ).toBe('SharedKey myaccount:2wkM285hzNfvULdNY4eRLwK0V/TLESfE8/vuaCeqcv4=');
  });
});

describe('azureBlobUrl', () => {
  it("addresses Azure's own host when there is no endpoint", () => {
    expect(azureBlobUrl({ account: 'acct', container: 'landing' }, 'in/a b.csv').href).toBe(
      'https://acct.blob.core.windows.net/landing/in/a%20b.csv',
    );
  });

  it('addresses an endpoint path-style, account included, with the query sorted', () => {
    expect(
      azureBlobUrl(
        {
          account: 'devstoreaccount1',
          container: 'landing',
          endpoint: 'http://127.0.0.1:10000/devstoreaccount1/',
        },
        undefined,
        { restype: 'container', comp: 'list', prefix: 'team a/' },
      ).href,
    ).toBe(
      'http://127.0.0.1:10000/devstoreaccount1/landing?comp=list&prefix=team%20a%2F&restype=container',
    );
  });
});

describe('sasQuery', () => {
  it('takes a token with or without its leading ?', () => {
    expect(sasQuery('?sv=2021&sig=a%2Bb')).toEqual([
      ['sv', '2021'],
      ['sig', 'a+b'],
    ]);
    expect(sasQuery('sv=2021&sig=abc')).toEqual([
      ['sv', '2021'],
      ['sig', 'abc'],
    ]);
  });

  it('refuses a token with no signature, naming none of it', () => {
    expect(() => sasQuery('sv=2021&se=tomorrow')).toThrow(/SAS token has no sig/);
    try {
      sasQuery('sv=2021&se=tomorrow');
    } catch (err) {
      expect(String(err)).not.toContain('tomorrow');
    }
  });
});

describe('azureBlobName', () => {
  it('joins the path under the prefix', () => {
    expect(azureBlobName('team-a/', 'in/2026/x.csv')).toEqual({
      ok: true,
      key: 'team-a/in/2026/x.csv',
    });
    expect(azureBlobName(undefined, 'x.csv')).toEqual({ ok: true, key: 'x.csv' });
  });

  it('refuses a path that could leave the prefix', () => {
    for (const path of ['../x.csv', '/abs.csv', 'a\\b.csv', 'a//b.csv', 'a/./b.csv']) {
      expect(azureBlobName('team-a', path).ok).toBe(false);
    }
  });
});
