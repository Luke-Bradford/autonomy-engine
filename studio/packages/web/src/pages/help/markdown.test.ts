import { describe, expect, it } from 'vitest';
import { headingSlug, parseBlocks, parseInline } from './markdown';

// #1414 OR23 S3 — the guide's markdown, parsed into blocks the help page draws
// as React elements. Only what the guide uses: headings, paragraphs, lists,
// fenced code, tables, and inline code, links and emphasis.
describe('parseBlocks (#1414)', () => {
  it('reads headings, paragraphs and skips html comments', () => {
    const blocks = parseBlocks('# Title\n\n<!-- generated:start -->\nOne line\nand the next.\n');
    expect(blocks).toEqual([
      { kind: 'heading', level: 1, text: 'Title' },
      { kind: 'paragraph', text: 'One line and the next.' },
    ]);
  });

  it('keeps a fenced block as it is, with its language', () => {
    const blocks = parseBlocks('```sh\npnpm dev\n  # indented\n```\n');
    expect(blocks).toEqual([{ kind: 'code', lang: 'sh', text: 'pnpm dev\n  # indented' }]);
  });

  it('reads a table, splitting on unescaped bars only', () => {
    const blocks = parseBlocks(
      '| Setting | Key |\n| --- | --- |\n| A `a\\|b` | `k` |\n| Empty |  |\n',
    );
    expect(blocks).toEqual([
      {
        kind: 'table',
        head: ['Setting', 'Key'],
        rows: [
          ['A `a|b`', '`k`'],
          ['Empty', ''],
        ],
      },
    ]);
  });

  it('reads ordered and bullet lists, with continuation lines and a nested list', () => {
    const blocks = parseBlocks(
      [
        '1. Drop a Lookup',
        '   with id `pending`.',
        '2. Inside it:',
        '   - **System prompt**: one',
        '   - **User prompt**: two',
        '     wrapped.',
        '',
        '- after',
      ].join('\n'),
    );
    expect(blocks).toEqual([
      {
        kind: 'list',
        ordered: true,
        items: [
          [{ kind: 'paragraph', text: 'Drop a Lookup with id `pending`.' }],
          [
            { kind: 'paragraph', text: 'Inside it:' },
            {
              kind: 'list',
              ordered: false,
              items: [
                [{ kind: 'paragraph', text: '**System prompt**: one' }],
                [{ kind: 'paragraph', text: '**User prompt**: two wrapped.' }],
              ],
            },
          ],
        ],
      },
      { kind: 'list', ordered: false, items: [[{ kind: 'paragraph', text: 'after' }]] },
    ]);
  });
});

describe('parseInline (#1414)', () => {
  it('reads code, links, autolinks and emphasis', () => {
    expect(
      parseInline('See [the `copy` page](copy.md), <https://x.test/a> and **bold** *it*.'),
    ).toEqual([
      { kind: 'text', text: 'See ' },
      {
        kind: 'link',
        href: 'copy.md',
        children: [
          { kind: 'text', text: 'the ' },
          { kind: 'code', text: 'copy' },
          { kind: 'text', text: ' page' },
        ],
      },
      { kind: 'text', text: ', ' },
      {
        kind: 'link',
        href: 'https://x.test/a',
        children: [{ kind: 'text', text: 'https://x.test/a' }],
      },
      { kind: 'text', text: ' and ' },
      { kind: 'strong', children: [{ kind: 'text', text: 'bold' }] },
      { kind: 'text', text: ' ' },
      { kind: 'em', children: [{ kind: 'text', text: 'it' }] },
      { kind: 'text', text: '.' },
    ]);
  });

  it('leaves markup inside code alone', () => {
    expect(parseInline('`${nodes.<id>.output}` and `*.csv`')).toEqual([
      { kind: 'code', text: '${nodes.<id>.output}' },
      { kind: 'text', text: ' and ' },
      { kind: 'code', text: '*.csv' },
    ]);
  });
});

describe('headingSlug (#1414)', () => {
  it('matches the anchors the guide links to', () => {
    expect(headingSlug('Connections and datasets')).toBe('connections-and-datasets');
    expect(headingSlug('Parameters, variables and globals')).toBe(
      'parameters-variables-and-globals',
    );
    expect(headingSlug('The `${}` syntax')).toBe('the--syntax');
  });
});
