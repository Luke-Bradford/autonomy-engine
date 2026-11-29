import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { guideAnchorId, headingSlug, parseInline, type Block, type Inline } from './markdown';
import { resolveGuideLink } from './guidePages';

/**
 * #1414 OR23 S3 — a guide page's blocks as React elements. `file` is the page's
 * path in the guide, which its relative links resolve against. A heading's id
 * is `guideAnchorId` of its slug, so the help page can scroll to a `#anchor`.
 */
export function GuideMarkdown({ blocks, file }: { blocks: readonly Block[]; file: string }) {
  return <>{blocks.map((block, i) => renderBlock(block, file, i))}</>;
}

function renderBlock(block: Block, file: string, key: number): ReactNode {
  switch (block.kind) {
    case 'heading': {
      const Tag = `h${Math.min(Math.max(block.level, 2), 6)}` as 'h2';
      return (
        <Tag key={key} id={guideAnchorId(headingSlug(block.text))}>
          {inline(block.text, file)}
        </Tag>
      );
    }
    case 'paragraph':
      return <p key={key}>{inline(block.text, file)}</p>;
    case 'code':
      return (
        <pre key={key} className="guide__code">
          <code>{block.text}</code>
        </pre>
      );
    case 'table':
      return (
        <div key={key} className="guide__table">
          <table>
            <thead>
              <tr>
                {block.head.map((cell, c) => (
                  <th key={c} scope="col">
                    {inline(cell, file)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>{inline(cell, file)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'list': {
      const items = block.items.map((item, n) => (
        <li key={n}>
          {/* A tight item: its one paragraph without a `<p>` around it. */}
          {item.map((b, j) =>
            b.kind === 'paragraph' && j === 0 ? (
              <span key={j}>{inline(b.text, file)}</span>
            ) : (
              renderBlock(b, file, j)
            ),
          )}
        </li>
      ));
      return block.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>;
    }
  }
}

function inline(text: string, file: string): ReactNode {
  return renderInline(parseInline(text), file);
}

function renderInline(nodes: readonly Inline[], file: string): ReactNode {
  return nodes.map((node, i) => {
    switch (node.kind) {
      case 'text':
        return node.text;
      case 'code':
        return <code key={i}>{node.text}</code>;
      case 'strong':
        return <strong key={i}>{renderInline(node.children, file)}</strong>;
      case 'em':
        return <em key={i}>{renderInline(node.children, file)}</em>;
      case 'link': {
        const target = resolveGuideLink(file, node.href);
        const children = renderInline(node.children, file);
        if (target.kind === 'route') {
          return (
            <Link key={i} to={target.to}>
              {children}
            </Link>
          );
        }
        if (target.kind === 'external') {
          return (
            <a key={i} href={target.href} target="_blank" rel="noopener noreferrer">
              {children}
              <span className="visually-hidden"> (opens in a new tab)</span>
            </a>
          );
        }
        return <span key={i}>{children}</span>;
      }
    }
  });
}
