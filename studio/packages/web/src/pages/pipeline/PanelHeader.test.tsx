import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { adfDocsUrl } from '@autonomy-studio/shared';
import { PanelHeader } from './PanelHeader';

/**
 * #1573 S4 — the `?` beside an activity's name says what it does and, where
 * Azure Data Factory has the same activity, links to ADF's Microsoft Learn page.
 */
describe('PanelHeader ADF reference (#1573 S4)', () => {
  afterEach(cleanup);

  const about = { title: 'Wait', noteId: 'n1-about', body: 'Pause the run for a while.' };

  it('links the ADF page from the `?`, in a new tab', () => {
    const url = adfDocsUrl('control-flow-wait-activity');
    render(<PanelHeader name="Wait 1" type="wait" about={{ ...about, docsUrl: url }} />);
    const note = document.getElementById('n1-about')!;
    expect(note.textContent).toContain('Pause the run for a while.');
    const link = screen.getByRole('link', { name: /Azure Data Factory docs/ });
    expect(note.contains(link)).toBe(true);
    expect(link.getAttribute('href')).toBe(url);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.textContent).toContain('opens in a new tab');
  });

  it('draws no link for a studio-only activity', () => {
    render(<PanelHeader name="LLM 1" type="llm_call" about={{ ...about, docsUrl: null }} />);
    expect(document.getElementById('n1-about')!.textContent).toContain('Pause the run');
    expect(screen.queryByRole('link')).toBeNull();
  });
});
