/**
 * #1414 OR23 S3 — the user guide's markdown (`studio/docs/guide/`), parsed into
 * blocks the help page draws as React elements. Only the markdown the guide
 * writes: ATX headings, paragraphs, bullet and ordered lists (nested by
 * indent), fenced code, pipe tables, single-line HTML comments (the generated
 * block's markers, skipped), and inline code, links, autolinks and emphasis.
 *
 * Nothing becomes raw HTML: the page renders every node as a React element, so
 * a `<name>` in the text stays text. A construct this does not know reads as a
 * paragraph, not as an error: the guide is checked by the server's docs test,
 * and the help page should still show what it cannot style.
 */

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; children: Inline[] }
  | { kind: 'em'; children: Inline[] }
  | { kind: 'link'; href: string; children: Inline[] };

export type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'table'; head: string[]; rows: string[][] }
  | { kind: 'list'; ordered: boolean; items: Block[][] };

const HEADING = /^(#{1,6})\s+(.*)$/;
const FENCE = /^```(.*)$/;
const COMMENT = /^<!--.*-->\s*$/;
const LIST_ITEM = /^([-*]|\d+\.)\s+(.*)$/;
const TABLE_RULE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** A table row's cells: split on `|` not escaped as `\|`, then unescaped. */
function cells(line: string): string[] {
  const inner = line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '');
  return inner.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function startsBlock(line: string, next: string | undefined): boolean {
  return (
    HEADING.test(line) ||
    FENCE.test(line) ||
    COMMENT.test(line) ||
    LIST_ITEM.test(line) ||
    (line.startsWith('|') && next !== undefined && TABLE_RULE.test(next))
  );
}

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  // Every read is inside `i < lines.length`; `?? ''` only satisfies the type.
  const at = (n: number): string => lines[n] ?? '';
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = at(i);
    if (line.trim() === '' || COMMENT.test(line)) {
      i++;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({
        kind: 'heading',
        level: (heading[1] ?? '').length,
        text: (heading[2] ?? '').trim(),
      });
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !at(i).startsWith('```')) body.push(at(i++));
      i++; // the closing fence
      blocks.push({ kind: 'code', lang: (fence[1] ?? '').trim(), text: body.join('\n') });
      continue;
    }
    if (line.startsWith('|') && i + 1 < lines.length && TABLE_RULE.test(at(i + 1))) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && at(i).startsWith('|')) rows.push(cells(at(i++)));
      blocks.push({ kind: 'table', head, rows });
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      const ordered = item[1] !== '-' && item[1] !== '*';
      const items: Block[][] = [];
      while (i < lines.length) {
        const m = LIST_ITEM.exec(at(i));
        if (!m || (m[1] !== '-' && m[1] !== '*') === !ordered) break;
        // An item's own lines: the first after its marker, then every line
        // indented under it (dedented by the marker's width), across blank
        // lines that an indented line follows.
        const width = (m[1] ?? '').length + 1;
        const own = [m[2] ?? ''];
        i++;
        while (i < lines.length) {
          const l = at(i);
          if (l.trim() === '') {
            const after = lines[i + 1];
            if (after !== undefined && after.trim() !== '' && indentOf(after) > 0) {
              own.push('');
              i++;
              continue;
            }
            break;
          }
          if (indentOf(l) === 0) break;
          own.push(l.slice(Math.min(indentOf(l), width)));
          i++;
        }
        items.push(parseBlocks(own.join('\n')));
        if (i < lines.length && at(i).trim() === '') break;
      }
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }
    const para: string[] = [line.trim()];
    i++;
    while (i < lines.length && at(i).trim() !== '' && !startsBlock(at(i), lines[i + 1])) {
      para.push(at(i++).trim());
    }
    blocks.push({ kind: 'paragraph', text: para.join(' ') });
  }
  return blocks;
}

// One alternation, leftmost match wins: a code span first, so markup inside
// one stays text.
const INLINE =
  /`([^`]+)`|\[((?:[^\]`]|`[^`]*`)+)\]\(([^)\s]+)\)|<(https?:\/\/[^>\s]+)>|\*\*(.+?)\*\*|\*([^*\s](?:[^*]*[^*\s])?)\*/;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let rest = text;
  while (rest !== '') {
    const m = INLINE.exec(rest);
    if (!m) {
      out.push({ kind: 'text', text: rest });
      break;
    }
    if (m.index > 0) out.push({ kind: 'text', text: rest.slice(0, m.index) });
    if (m[1] !== undefined) out.push({ kind: 'code', text: m[1] });
    else if (m[2] !== undefined)
      out.push({ kind: 'link', href: m[3] ?? '', children: parseInline(m[2]) });
    else if (m[4] !== undefined)
      out.push({ kind: 'link', href: m[4], children: [{ kind: 'text', text: m[4] }] });
    else if (m[5] !== undefined) out.push({ kind: 'strong', children: parseInline(m[5]) });
    else out.push({ kind: 'em', children: parseInline(m[6] ?? '') });
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

/** A heading's anchor, as GitHub writes it, so the guide's `#…` links work in both. */
export function headingSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** The element id of the heading a guide `#anchor` names, apart from the app's own ids. */
export function guideAnchorId(slug: string): string {
  return `guide-${slug}`;
}
