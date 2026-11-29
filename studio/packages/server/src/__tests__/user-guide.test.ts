import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  catalog,
  GUIDE_GENERATED_END,
  GUIDE_GENERATED_START,
  renderActivityIndex,
  renderActivityReference,
  renderFunctionReference,
  replaceGeneratedBlock,
  RUN_FIELDS,
  TRIGGER_FIELDS,
} from '@autonomy-studio/shared';

/**
 * #1414 OR23 — the docs check for the user guide (`studio/docs/guide/`).
 *
 * Every catalog type has a how-to page, and each page's generated reference
 * block is what `renderActivityReference` gives today, so a field, output or
 * function cannot change without its page changing too. After changing the
 * catalog or the function docs, refresh the blocks with:
 *
 *   UPDATE_GUIDE=1 pnpm --filter @autonomy-studio/server exec vitest run src/__tests__/user-guide.test.ts
 *
 * That rewrites only the text between the markers; the prose around it is
 * hand-written and never touched.
 */
const GUIDE = fileURLToPath(new URL('../../../../docs/guide/', import.meta.url));
const ACTIVITIES = join(GUIDE, 'activities');
const FUNCTIONS_PAGE = join(GUIDE, 'expression-functions.md');
const SYNTAX_PAGE = join(GUIDE, 'expressions.md');
const INDEX_PAGE = join(GUIDE, 'README.md');
const UPDATE = process.env.UPDATE_GUIDE === '1';

const read = (path: string) => readFileSync(path, 'utf8');

/** Check a page's generated block against `block`, or rewrite it under UPDATE_GUIDE. */
function expectBlock(path: string, block: string): void {
  const page = read(path);
  const fresh = replaceGeneratedBlock(page, block);
  expect(fresh, `${relative(GUIDE, path)} lacks the generated markers`).toBeDefined();
  if (UPDATE && fresh !== page) writeFileSync(path, fresh as string);
  else expect(page, `${relative(GUIDE, path)} is out of date: run with UPDATE_GUIDE=1`).toBe(fresh);
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return name.endsWith('.md') ? [path] : [];
  });
}

/** The relative link targets in a page, without any `#anchor`. */
function relativeLinks(page: string): string[] {
  const links = [...page.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1] as string);
  return links
    .filter((l) => !/^[a-z]+:/i.test(l) && !l.startsWith('#'))
    .map((l) => l.split('#')[0] as string);
}

const types = [...catalog.keys()];

describe('user guide: activity pages (#1414)', () => {
  it('has a page for every catalog type, and none for a type the catalog lacks', () => {
    const pages = readdirSync(ACTIVITIES)
      .filter((n) => n.endsWith('.md'))
      .map((n) => n.slice(0, -3));
    expect(pages.sort()).toEqual([...types].sort());
  });

  it.each(types)('%s: prose above the generated block', (type) => {
    const page = read(join(ACTIVITIES, `${type}.md`));
    const start = page.indexOf(GUIDE_GENERATED_START);
    expect(start).toBeGreaterThan(0);
    const prose = page.slice(0, start).replace(/^#.*$/gm, '').trim();
    expect(prose.length, `${type}.md needs prose before the reference`).toBeGreaterThan(80);
    expect(page.startsWith(`# ${catalog.get(type)!.title}\n`)).toBe(true);
  });

  it.each(types)('%s: generated block matches the catalog', (type) => {
    expectBlock(join(ACTIVITIES, `${type}.md`), renderActivityReference(catalog.get(type)!));
  });
});

describe('user guide: expressions (#1414)', () => {
  it('the function reference matches the function docs', () => {
    expectBlock(FUNCTIONS_PAGE, renderFunctionReference());
  });

  it('the syntax page names every run and trigger field', () => {
    const page = read(SYNTAX_PAGE);
    for (const f of RUN_FIELDS) expect(page).toContain(`\${run.${f}}`);
    for (const f of TRIGGER_FIELDS) expect(page).toContain(`\${trigger.${f}}`);
  });
});

/**
 * The hand-written pages the ticket names, each by its file and its `# ` title,
 * and the sections each must hold. The index test below makes sure they are
 * linked; this makes sure they are there at all.
 */
const HAND_WRITTEN: readonly { file: string; title: string; sections: readonly string[] }[] = [
  {
    file: 'getting-started.md',
    title: 'Getting started',
    sections: [
      '1. Install and open Studio',
      '2. Add a connection',
      '3. Build a pipeline',
      '4. Run it',
      '5. Schedule it',
    ],
  },
  {
    file: 'concepts.md',
    title: 'Concepts',
    sections: [
      'Connections and datasets',
      'Pipelines and versions',
      'Parameters, variables and globals',
      'Triggers',
      'Runs',
      'Git and publish',
    ],
  },
  {
    file: 'monitoring.md',
    title: 'Monitoring and troubleshooting',
    sections: ['Read a run', 'Run it again', 'Common problems'],
  },
  {
    file: 'recipes.md',
    title: 'Recipes',
    sections: [
      'Nightly CSV to PostgreSQL',
      'API to a table, page by page',
      'Enrich rows with an LLM',
      'Process files as they arrive',
    ],
  },
];

describe('user guide: hand-written pages (#1414)', () => {
  it.each(HAND_WRITTEN.map((p) => [p.file, p] as const))('%s: title and sections', (_f, p) => {
    const path = join(GUIDE, p.file);
    expect(existsSync(path), `${p.file} is missing`).toBe(true);
    const page = read(path);
    expect(page.startsWith(`# ${p.title}\n`)).toBe(true);
    const headings = [...page.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    for (const s of p.sections) expect(headings, `${p.file} lacks "## ${s}"`).toContain(s);
  });
});

describe('user guide: links (#1414)', () => {
  const all = markdownFiles(GUIDE);

  it.each(all.map((p) => [relative(GUIDE, p), p]))('%s: every relative link resolves', (_n, p) => {
    for (const link of relativeLinks(read(p))) {
      expect(existsSync(resolve(dirname(p), link)), `${link} in ${relative(GUIDE, p)}`).toBe(true);
    }
  });

  it('the index activity list matches the catalog', () => {
    expectBlock(INDEX_PAGE, renderActivityIndex(catalog.values()));
  });

  it('the index links every page', () => {
    const linked = new Set(relativeLinks(read(INDEX_PAGE)).map((l) => resolve(GUIDE, l)));
    const missing = all.filter((p) => p !== INDEX_PAGE && !linked.has(p));
    expect(missing.map((p) => relative(GUIDE, p))).toEqual([]);
  });

  it('every generated block is closed', () => {
    for (const p of all) {
      const page = read(p);
      expect(page.includes(GUIDE_GENERATED_START)).toBe(page.includes(GUIDE_GENERATED_END));
    }
  });
});
