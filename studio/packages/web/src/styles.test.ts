import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP_STYLESHEET, appSheets } from './testing/cssSource';

/**
 * #1398 OR7 slice 2 — the app's stylesheet is split by feature. `index.css`
 * is only the list of feature sheets, in cascade order; the rules live in
 * `styles/`. The CSS source tests read every sheet through `appSheets()`, so a
 * rule in a sheet that `index.css` forgot to import would pass them and never
 * reach the browser. These cases close that gap, and keep any one sheet from
 * growing back into the 7,700-line file the split replaced.
 */
const src = import.meta.dirname;
const MAX_SHEET_LINES = 2000;

describe('the feature stylesheets', () => {
  const entry = readFileSync(join(src, APP_STYLESHEET), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .trim();
  const lines = entry.split('\n').filter((line) => line.trim() !== '');

  it('index.css holds nothing but imports of styles/ sheets', () => {
    expect(lines.filter((line) => !/^@import '\.\/styles\/[a-z-]+\.css';$/.test(line))).toEqual([]);
  });

  it('imports every sheet in styles/ exactly once', () => {
    const imported = appSheets().map(({ file }) => file);
    const onDisk = readdirSync(join(src, 'styles'))
      .filter((f) => f.endsWith('.css'))
      .map((f) => `styles/${f}`);
    expect(new Set(imported).size).toBe(imported.length);
    expect([...imported].sort()).toEqual(onDisk.sort());
  });

  it.each(appSheets().map(({ file }) => file))(
    `%s stays under ${MAX_SHEET_LINES} lines`,
    (file) => {
      expect(readFileSync(join(src, file), 'utf8').split('\n').length).toBeLessThan(
        MAX_SHEET_LINES,
      );
    },
  );
});
