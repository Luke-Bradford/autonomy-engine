/**
 * #1414 OR23 S3 — the user guide's pages, as the help route addresses them.
 *
 * The pages are `studio/docs/guide/**.md`, the same files the server's docs
 * test checks, bundled by Vite as raw text and loaded on demand: each page is
 * its own chunk, so the guide adds nothing to the entry chunk but this index.
 *
 * A page's route is its path in the guide without `.md`, under `/help`:
 * `README.md` is `/help`, `activities/copy.md` is `/help/activities/copy`.
 */

const LOADERS = import.meta.glob<string>('../../../../../docs/guide/**/*.md', {
  query: '?raw',
  import: 'default',
});

const GUIDE_DIR = 'docs/guide/';

/** Each page's loader, keyed by its path in the guide (`activities/copy.md`). */
export const GUIDE_PAGES: Readonly<Record<string, () => Promise<string>>> = Object.fromEntries(
  Object.entries(LOADERS).map(([key, load]) => [
    key.slice(key.indexOf(GUIDE_DIR) + GUIDE_DIR.length),
    load,
  ]),
);

export const HELP_PATH = '/help';
const INDEX_PAGE = 'README.md';

/** The guide file a help route's splat names (`activities/copy` → `activities/copy.md`). */
export function guideFileFor(splat: string): string {
  const page = splat.replace(/^\/+|\/+$/g, '');
  return page === '' ? INDEX_PAGE : `${page}.md`;
}

/** The help route of a guide file. */
export function helpPathFor(file: string): string {
  return file === INDEX_PAGE ? HELP_PATH : `${HELP_PATH}/${file.replace(/\.md$/, '')}`;
}

/**
 * The help route of an activity type's guide page, or `undefined` when the
 * guide has none (a container kind, say).
 */
export function activityHelpPath(type: string): string | undefined {
  const file = `activities/${type}.md`;
  return file in GUIDE_PAGES ? helpPathFor(file) : undefined;
}

export type GuideLink =
  | { kind: 'route'; to: string }
  | { kind: 'external'; href: string }
  /** A relative link out of the guide (to a design doc): there is no page for it here. */
  | { kind: 'none' };

/**
 * Where a link in guide page `from` goes: another guide page becomes its help
 * route, with the `#anchor` kept; a same-page `#anchor` stays on this route; a
 * URL with a scheme opens as it is.
 */
export function resolveGuideLink(from: string, href: string): GuideLink {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return { kind: 'external', href };
  const hashAt = href.indexOf('#');
  const target = hashAt < 0 ? href : href.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : href.slice(hashAt);
  if (target === '') return { kind: 'route', to: `${helpPathFor(from)}${hash}` };
  const parts = from.split('/').slice(0, -1);
  for (const seg of target.split('/')) {
    if (seg === '..') {
      if (parts.length === 0) return { kind: 'none' };
      parts.pop();
    } else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  const file = parts.join('/');
  return file in GUIDE_PAGES
    ? { kind: 'route', to: `${helpPathFor(file)}${hash}` }
    : { kind: 'none' };
}
