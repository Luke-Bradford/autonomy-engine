import { describe, expect, it } from 'vitest';
import { delimitedDatasetConfigSchema } from '../catalog/dataset-config.js';
import { sniffDelimitedText } from './delimited-sniff.js';

/** #1478 OR30 — the format a pasted file's first lines suggest. */
describe('sniffDelimitedText (#1478)', () => {
  it('reads a plain CSV: comma, double quote, a header row', () => {
    expect(sniffDelimitedText('id,item,total\n1,apple,2.5\n2,pear,3\n', true)).toEqual({
      delimiter: ',',
      quote: '"',
      header: true,
    });
  });

  it('picks the separator every line agrees on, not one quoted inside a field', () => {
    const text = 'name;city\n"Smith, J";Leeds\n"Doe, A";York\n';
    expect(sniffDelimitedText(text, true).delimiter).toBe(';');
  });

  it('reads tabs and pipes', () => {
    expect(sniffDelimitedText('a\tb\n1\t2\n', true).delimiter).toBe('\t');
    expect(sniffDelimitedText('a|b|c\n1|2|3\n', true).delimiter).toBe('|');
  });

  it('says there is no header when the first row is data', () => {
    expect(sniffDelimitedText('1,2,3\n4,5,6\n', true).header).toBe(false);
    // A repeated name cannot be a column heading either.
    expect(sniffDelimitedText('x,x\ny,z\n', true).header).toBe(false);
  });

  it('finds single-quote quoting and a backslash escape', () => {
    expect(sniffDelimitedText("a,b\n'x, y',1\n'z',2\n", true).quote).toBe("'");
    const escaped = sniffDelimitedText('a,b\n"say \\"hi\\"",1\n', true);
    expect(escaped).toMatchObject({ quote: '"', escape: '\\' });
    // A doubled quote is RFC 4180's own escape, so no escape is declared.
    expect(sniffDelimitedText('a,b\n"say ""hi""",1\n', true).escape).toBeUndefined();
  });

  it('ignores a line the sample cut short', () => {
    const cut = 'a;b;c\n1;2;3\n4;5;6\n"7, 8, 9, 10, 11';
    expect(sniffDelimitedText(cut, false).delimiter).toBe(';');
  });

  it('answers options the delimited dataset schema accepts, with a comma for one column', () => {
    const sniffed = sniffDelimitedText('only\n1\n2\n', true);
    expect(sniffed.delimiter).toBe(',');
    expect(
      delimitedDatasetConfigSchema.safeParse({ path: '/data/in/orders.csv', ...sniffed }).success,
    ).toBe(true);
  });
});
