import { describe, expect, it } from 'vitest';
import { sniffDelimitedBytes } from '../sniff.js';

/** #1478 OR30 — a file's first bytes as a delimited format, encoding included. */
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('sniffDelimitedBytes (#1478)', () => {
  it('reads UTF-8 with no mark as UTF-8, and its text for the rest', () => {
    expect(sniffDelimitedBytes(utf8('id,item\n1,apple\n'), true)).toEqual({
      delimiter: ',',
      quote: '"',
      header: true,
      encoding: 'utf-8',
    });
  });

  it('reads the encoding from a byte-order mark', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('a;b\n1;2\n')]);
    expect(sniffDelimitedBytes(bom, true)).toMatchObject({ encoding: 'utf-8', delimiter: ';' });

    const body = 'a\tb\n1\t2\n';
    const le = new Uint8Array(2 + body.length * 2);
    const be = new Uint8Array(2 + body.length * 2);
    le.set([0xff, 0xfe]);
    be.set([0xfe, 0xff]);
    for (let i = 0; i < body.length; i += 1) {
      le[2 + i * 2] = body.charCodeAt(i);
      be[3 + i * 2] = body.charCodeAt(i);
    }
    expect(sniffDelimitedBytes(le, true)).toMatchObject({ encoding: 'utf-16le', delimiter: '\t' });
    expect(sniffDelimitedBytes(be, true)).toMatchObject({ encoding: 'utf-16be', delimiter: '\t' });
  });

  it('falls back to Windows-1252 for bytes that are not UTF-8', () => {
    // 0xE9 alone is not UTF-8: Windows-1252's é.
    const latin = new Uint8Array([...utf8('name,city\nRen'), 0xe9, ...utf8(',Paris\n')]);
    expect(sniffDelimitedBytes(latin, true)).toMatchObject({
      encoding: 'windows-1252',
      header: true,
    });
  });

  it('keeps UTF-8 when the sample cuts a character in two', () => {
    const euro = utf8('a,b\n1,€');
    expect(sniffDelimitedBytes(euro.slice(0, euro.length - 1), false).encoding).toBe('utf-8');
  });
});
