import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { PageHeader } from '../../lib/PageHeader';
import { useShellLabel } from '../../shell/shellLabel';
import { GuideMarkdown } from './GuideMarkdown';
import { guideAnchorId, parseBlocks } from './markdown';
import { GUIDE_PAGES, guideFileFor, HELP_PATH } from './guidePages';

const HEADING_ID = 'help-heading';

type Loaded = { file: string; text: string | null };

/**
 * #1414 OR23 S3 — the user guide in the app, at `#/help` and `#/help/<page>`.
 * The page's `# title` becomes the page header and its breadcrumb; the rest is
 * drawn by `GuideMarkdown`. A `#anchor` after the route scrolls to that
 * heading once the page has loaded.
 */
export function HelpPage() {
  const file = guideFileFor(useParams()['*'] ?? '');
  const { hash } = useLocation();
  const [loaded, setLoaded] = useState<Loaded | undefined>(undefined);

  useEffect(() => {
    const load = GUIDE_PAGES[file];
    if (load === undefined) return;
    let live = true;
    void load().then(
      (text) => live && setLoaded({ file, text }),
      () => live && setLoaded({ file, text: null }),
    );
    return () => {
      live = false;
    };
  }, [file]);

  // The page's text: `undefined` while it loads, `null` when the guide has no
  // such page (known at once for a file the guide lacks; no load starts).
  const text: string | null | undefined = !(file in GUIDE_PAGES)
    ? null
    : loaded?.file === file
      ? loaded.text
      : undefined;
  const page = useMemo(() => {
    if (text == null) return undefined;
    const blocks = parseBlocks(text);
    const first = blocks[0];
    return first?.kind === 'heading' && first.level === 1
      ? { title: first.text, blocks: blocks.slice(1) }
      : { title: 'User guide', blocks };
  }, [text]);
  useShellLabel(page?.title);

  useEffect(() => {
    if (page === undefined || hash.length < 2) return;
    document.getElementById(guideAnchorId(decodeURIComponent(hash.slice(1))))?.scrollIntoView();
  }, [page, hash]);

  if (text === undefined) {
    return (
      <section aria-labelledby={HEADING_ID} aria-busy="true">
        <PageHeader title="User guide" headingId={HEADING_ID} />
        <p className="page-hint">Loading…</p>
      </section>
    );
  }
  if (page === undefined) {
    return (
      <section aria-labelledby={HEADING_ID}>
        <PageHeader title="Guide page not found" headingId={HEADING_ID} />
        <p>
          The user guide has no page <code>{file}</code>.
        </p>
        <p>
          <Link to={HELP_PATH}>Go to the guide’s contents</Link>
        </p>
      </section>
    );
  }
  return (
    <section aria-labelledby={HEADING_ID} className="guide">
      <PageHeader title={page.title} headingId={HEADING_ID} />
      <GuideMarkdown blocks={page.blocks} file={file} />
    </section>
  );
}
