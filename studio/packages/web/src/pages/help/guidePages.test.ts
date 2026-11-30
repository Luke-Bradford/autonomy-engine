import { describe, expect, it } from 'vitest';
import { catalog } from '@autonomy-studio/shared';
import {
  activityHelpPath,
  GUIDE_PAGES,
  guideFileFor,
  helpPathFor,
  resolveGuideLink,
} from './guidePages';

// #1414 OR23 S3 — the help route reads the guide the server's docs test checks.
describe('GUIDE_PAGES (#1414)', () => {
  it('bundles the guide index, its hand-written pages and an activity page', () => {
    for (const file of [
      'README.md',
      'getting-started.md',
      'concepts.md',
      'monitoring.md',
      'recipes.md',
      'expressions.md',
      'expression-functions.md',
      'activities/copy.md',
    ]) {
      expect(GUIDE_PAGES, file).toHaveProperty([file]);
    }
  });

  it('loads a page as its markdown', async () => {
    expect(await GUIDE_PAGES['activities/copy.md']!()).toMatch(/^# Copy data\n/);
  });

  it('links every catalog type to its page', () => {
    for (const type of catalog.keys()) {
      expect(activityHelpPath(type), type).toBe(`/help/activities/${type}`);
    }
    expect(activityHelpPath('for_each')).toBeUndefined();
  });
});

describe('help routes (#1414)', () => {
  it('maps a route to its file and back', () => {
    expect(guideFileFor('')).toBe('README.md');
    expect(guideFileFor('activities/copy')).toBe('activities/copy.md');
    expect(helpPathFor('README.md')).toBe('/help');
    expect(helpPathFor('activities/copy.md')).toBe('/help/activities/copy');
  });

  it('resolves the guide links', () => {
    expect(resolveGuideLink('README.md', 'activities/copy.md')).toEqual({
      kind: 'route',
      to: '/help/activities/copy',
    });
    expect(resolveGuideLink('activities/copy.md', '../expression-functions.md')).toEqual({
      kind: 'route',
      to: '/help/expression-functions',
    });
    expect(resolveGuideLink('recipes.md', 'concepts.md#connections-and-datasets')).toEqual({
      kind: 'route',
      to: '/help/concepts#connections-and-datasets',
    });
    expect(resolveGuideLink('activities/copy.md', 'README.md#activities')).toEqual({
      kind: 'none',
    });
    expect(resolveGuideLink('concepts.md', 'README.md#activities')).toEqual({
      kind: 'route',
      to: '/help#activities',
    });
    expect(resolveGuideLink('concepts.md', '#runs')).toEqual({
      kind: 'route',
      to: '/help/concepts#runs',
    });
    expect(resolveGuideLink('getting-started.md', '../../README.md')).toEqual({ kind: 'none' });
    expect(resolveGuideLink('copy.md', 'https://learn.microsoft.com/x')).toEqual({
      kind: 'external',
      href: 'https://learn.microsoft.com/x',
    });
  });
});
