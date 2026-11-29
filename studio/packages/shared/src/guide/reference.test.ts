import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { catalog, getActivity } from '../catalog/registry.js';
import type { ActivityCatalogEntry } from '../catalog/types.js';
import { FUNCTIONS } from '../engine/functions.js';
import { presented } from '../schemas/field-presentation.js';
import {
  GUIDE_GENERATED_END,
  GUIDE_GENERATED_START,
  renderActivityIndex,
  renderActivityReference,
  renderFunctionReference,
  replaceGeneratedBlock,
} from './reference.js';

// #1414 OR23 — the user guide's reference parts are generated from the catalog,
// so a page cannot describe a field or a function the code no longer has.

const fixture = (overrides: Partial<ActivityCatalogEntry> = {}): ActivityCatalogEntry => ({
  type: 'demo',
  title: 'Demo',
  description: 'Do the demo thing.',
  docsUrl: null,
  kind: 'execution',
  category: 'general',
  idempotent: false,
  connectionKinds: ['postgres'],
  outputs: [{ name: 'rows', type: 'json' }],
  configSchema: z
    .object({
      table: presented(z.string(), {
        title: 'Table name',
        description: 'The table to read | or write.',
      }),
      limit: presented(z.number().optional(), { title: 'Limit', unit: 'rows' }),
      mode: presented(z.enum(['a', 'b']).default('a'), {
        title: 'Mode',
        options: { a: 'Append', b: 'Bulk' },
      }),
      bare: z.string().optional(),
    })
    .strict(),
  ...overrides,
});

describe('renderActivityReference (#1414)', () => {
  it('names the type, what it does and the connection it needs', () => {
    const md = renderActivityReference(fixture());
    expect(md).toContain('Type: `demo`');
    expect(md).toContain('Do the demo thing.');
    expect(md).toContain('PostgreSQL');
  });

  it('lists every config field with its title, description, unit and choices', () => {
    const md = renderActivityReference(fixture());
    expect(md).toContain('| Table name | `table` | The table to read \\| or write. |');
    expect(md).toMatch(/\| Limit \(rows\) \| `limit` \| Optional\. \|/);
    expect(md).toContain('Choices: Append (`a`), Bulk (`b`). Default: `a`.');
    // A field with no label still appears, named by its key.
    expect(md).toContain('| `bare` | `bare` |');
  });

  it('lists the outputs with their types', () => {
    expect(renderActivityReference(fixture())).toContain('| `rows` | JSON |');
  });

  it('says a connection-less activity needs no connection', () => {
    expect(renderActivityReference(fixture({ connectionKinds: [] }))).toContain(
      'Needs no connection.',
    );
  });

  it('says when a type is not in the toolbox, and what a retired type opens as', () => {
    const md = renderActivityReference(getActivity('file_copy')!);
    expect(md).toContain('Not in the toolbox');
    expect(md).toContain('[Copy data](copy_files.md)');
  });

  it('renders every catalog entry without throwing', () => {
    for (const entry of catalog.values()) {
      expect(renderActivityReference(entry).length).toBeGreaterThan(0);
    }
  });
});

describe('renderActivityIndex (#1414)', () => {
  it('links every catalog type under its group, toolbox types first', () => {
    const md = renderActivityIndex(catalog.values());
    for (const type of catalog.keys()) expect(md).toContain(`(activities/${type}.md)`);
    expect(md).toContain('### Control flow');
    const general = md.slice(md.indexOf('### General'), md.indexOf('### AI'));
    expect(general.indexOf('(activities/copy.md)')).toBeLessThan(
      general.indexOf('(activities/file_copy.md)'),
    );
    expect(md).toContain('[Copy file](activities/file_copy.md) (not in the toolbox)');
  });
});

describe('renderFunctionReference (#1414)', () => {
  it('has a section for every catalog function, with its signature', () => {
    const md = renderFunctionReference();
    for (const name of Object.keys(FUNCTIONS)) {
      expect(md).toContain(`### \`${name}\``);
    }
    expect(md).toContain('substring(text: string, start: number, length?: number) → string');
  });

  it('shows examples as call and result', () => {
    expect(renderFunctionReference()).toContain("`${equals(1, '1')}` → `false`");
  });
});

describe('replaceGeneratedBlock (#1414)', () => {
  it('replaces only what sits between the markers', () => {
    const page = `# Title\n\nProse.\n\n${GUIDE_GENERATED_START}\nold\n${GUIDE_GENERATED_END}\n\nAfter.\n`;
    expect(replaceGeneratedBlock(page, 'new')).toBe(
      `# Title\n\nProse.\n\n${GUIDE_GENERATED_START}\nnew\n${GUIDE_GENERATED_END}\n\nAfter.\n`,
    );
  });

  it('returns undefined when the markers are missing', () => {
    expect(replaceGeneratedBlock('# Title\n', 'new')).toBeUndefined();
  });
});
