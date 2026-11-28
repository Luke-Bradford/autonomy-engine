/**
 * #1478 OR30 — the format options a delimited file's first lines suggest, so a
 * pasted path arrives with its delimiter, quote, escape and header row already
 * filled in. A SUGGESTION, never a reading: every field stays editable, and the
 * copy reads the file with whatever the author keeps.
 *
 * Pure and synchronous over a capped sample of DECODED text. Decoding, and so
 * the encoding, is the reader's (`delimited.ts` says why `shared` has no
 * `TextDecoder`): the server's `/sniff` decodes the first bytes and calls this.
 * It never throws: anything it cannot tell keeps the delimited dataset's own
 * default (comma, double quote).
 */
export interface DelimitedTextSniff {
  readonly delimiter: string;
  readonly quote: string;
  /** Absent: a doubled quote is the only escape (RFC 4180). */
  readonly escape?: string;
  readonly header: boolean;
}

/** The separators tried, in the order a tie is broken. */
const DELIMITERS = [',', ';', '\t', '|'] as const;
const QUOTES = ['"', "'"] as const;
/** Lines past the first this many are not looked at. */
const SAMPLE_LINES = 50;

/**
 * @param text the file's first characters, decoded.
 * @param complete whether `text` is the whole file. When it is not, the last
 *   line may be cut short, so it is left out.
 */
export function sniffDelimitedText(text: string, complete: boolean): DelimitedTextSniff {
  let lines = text.split(/\r\n|\n|\r/);
  if (!complete && lines.length > 1) lines = lines.slice(0, -1);
  lines = lines.filter((l) => l.trim() !== '').slice(0, SAMPLE_LINES);

  const quote = pickQuote(lines);
  const delimiter = pickDelimiter(lines, quote);
  const escape = usesBackslashEscape(lines, quote) ? '\\' : undefined;
  const rows = lines.map((l) => splitLine(l, delimiter, quote, escape));
  return {
    delimiter,
    quote,
    ...(escape === undefined ? {} : { escape }),
    header: looksLikeHeader(rows),
  };
}

/** The quote that opens the most fields; double quote when none does. */
function pickQuote(lines: readonly string[]): string {
  let best: string = '"';
  let bestCount = 0;
  for (const q of QUOTES) {
    let count = 0;
    for (const line of lines) {
      // A field opens with the quote at the line's start or after a separator.
      const opens = line.match(new RegExp(`(^|[,;\\t|])${escapeRegExp(q)}`, 'g'));
      count += opens?.length ?? 0;
    }
    if (count > bestCount) {
      best = q;
      bestCount = count;
    }
  }
  return best;
}

/**
 * The separator whose count outside quotes is the same, and above zero, on the
 * most lines. A comma when none appears: a one-column file reads the same with
 * any separator.
 */
function pickDelimiter(lines: readonly string[], quote: string): string {
  let best: string = ',';
  let bestScore = 0;
  for (const d of DELIMITERS) {
    const counts = lines.map((l) => splitLine(l, d, quote, undefined).length - 1);
    const tally = new Map<number, number>();
    for (const c of counts) if (c > 0) tally.set(c, (tally.get(c) ?? 0) + 1);
    const agreeing = Math.max(0, ...tally.values());
    if (agreeing > bestScore) {
      best = d;
      bestScore = agreeing;
    }
  }
  return best;
}

/** Whether a backslash sits before the quote inside a quoted field. */
function usesBackslashEscape(lines: readonly string[], quote: string): boolean {
  const q = escapeRegExp(quote);
  return lines.some((l) => new RegExp(`\\\\${q}.`).test(l));
}

/** One line's fields: separators inside quotes do not split, quotes are removed. */
function splitLine(
  line: string,
  delimiter: string,
  quote: string,
  escape: string | undefined,
): string[] {
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] as string;
    if (quoted) {
      if (escape !== undefined && ch === escape && i + 1 < line.length) {
        field += line[i + 1];
        i += 1;
      } else if (ch === quote && line[i + 1] === quote) {
        field += quote;
        i += 1;
      } else if (ch === quote) {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === quote && field === '') {
      quoted = true;
    } else if (ch === delimiter) {
      fields.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  fields.push(field);
  return fields;
}

/**
 * A header row is names: none blank, none repeated, none a number. A first
 * row of numbers is data, and so is one with a repeated value.
 */
function looksLikeHeader(rows: readonly string[][]): boolean {
  const first = rows[0];
  if (first === undefined) return true;
  const names = first.map((f) => f.trim());
  if (names.some((n) => n === '' || /^[-+]?\d*\.?\d+([eE][-+]?\d+)?$/.test(n))) return false;
  return new Set(names).size === names.length;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
