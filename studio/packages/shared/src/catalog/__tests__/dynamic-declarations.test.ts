import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { presented, undeclaredDynamicFields } from '../../schemas/field-presentation.js';
import { catalog, isStructuralCallActivity } from '../registry.js';

/**
 * #1573 S3 — ADF's "Add dynamic content". Which config fields may hold a `${}`
 * is declared once, on each field's `presented()` label, and the node form's ƒx
 * toggle and the save gate both read it. These pin that no field is left to a
 * default: a new field with no declaration fails here.
 */

// Every activity the generic config form renders, as `activity-labels.test.ts`.
const FORM_ACTIVITIES = [...catalog.values()].filter((e) => !isStructuralCallActivity(e.type));

const shapeOf = (schema: unknown): Record<string, z.ZodType> =>
  (schema as { shape: Record<string, z.ZodType> }).shape;

describe('dynamic-content declarations (#1573 S3)', () => {
  it.each(FORM_ACTIVITIES.map((e) => [e.type, e] as const))(
    'every %s config field declares dynamic or literal-only',
    (_type, entry) => {
      expect(undeclaredDynamicFields(shapeOf(entry.configSchema))).toEqual([]);
    },
  );

  it('fails a new field that declares neither', () => {
    const shape = {
      declared: presented(z.number().optional(), { title: 'Declared', dynamic: true }),
      literal: presented(z.string(), { title: 'Literal', dynamic: { literalOnly: 'a name' } }),
      added: presented(z.boolean().optional(), { title: 'Added' }),
      blank: presented(z.string(), { title: 'Blank', dynamic: { literalOnly: ' ' } }),
    };
    expect(undeclaredDynamicFields(shape)).toEqual(['added', 'blank']);
  });

  it('reads a declaration through an optional or default wrapper', () => {
    const inner = presented(z.number(), { title: 'Inner', dynamic: true });
    expect(undeclaredDynamicFields({ a: inner.optional(), b: inner.default(1) })).toEqual([]);
  });
});
