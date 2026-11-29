import {
  CONTAINER_KIND_LABELS,
  adfDocsUrl,
  ACTIVITY_CATEGORIES,
  ACTIVITY_CATEGORY_LABELS,
  catalog,
  type ActivityCatalogEntry,
  type ActivityCategory,
  type ContainerKind,
} from '@autonomy-studio/shared';
import {
  ArrowRepeatAllRegular,
  ArrowSyncRegular,
  GroupRegular,
  type FluentIcon,
} from '@fluentui/react-icons';

/*
 * The toolbox's pure grouping/filtering rules (U5).
 *
 * NAMED `activityGroups`, not `activityToolbox`, deliberately: this project is
 * developed on a case-INSENSITIVE filesystem, and Vite resolves a bare
 * `./activityToolbox` through `.ts` BEFORE `.tsx`. A pure `activityToolbox.ts`
 * next to the `ActivityToolbox.tsx` component therefore captured the component's
 * own import — every render resolved to this module, and `<ActivityToolbox/>`
 * was `undefined`. Two modules in one directory differing only in the case of
 * their first letter is the hazard; distinct names retire it.
 */

/** One rendered group of the activities toolbox (U5). */
export interface ToolboxGroup {
  category: ActivityCategory;
  /** The group heading, from the shared label SSOT. */
  label: string;
  /** Non-empty by construction — an empty group is omitted, not rendered blank. */
  entries: ActivityCatalogEntry[];
}

/**
 * #1449 — whether a palette entry answers a search: EVERY word of `query` is
 * found in one of `fields`, ignoring case. Words rather than the whole query,
 * because a search that reaches into a description is a phrase like "copy rows",
 * and its words sit in different fields (the title says Copy, the description
 * says rows). An empty query matches everything.
 */
function matchesQuery(query: string, fields: readonly string[]): boolean {
  const lowered = fields.map((f) => f.toLowerCase());
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== '')
    .every((word) => lowered.some((field) => field.includes(word)));
}

/**
 * The toolbox's rendered content for a search query — pure, so the grouping and
 * filtering rules are testable without a DOM.
 *
 * Three rules worth stating, because each is a decision rather than a default:
 *
 * 1. **Group order is `ACTIVITY_CATEGORIES`, not catalog order.** The catalog's
 *    Map order is registry DECLARATION order, which interleaves categories.
 * 2. **Entry order inside a group is alphabetical by title.** Declaration order
 *    tracks nothing a user can see, so a "searchable, categorized" palette that
 *    used it would be unscannable — the reason to search would be the ordering.
 * 3. **A group with no matches is OMITTED.** A heading over nothing is a false
 *    "this category has matches" signal, and dead height in a 180px column.
 *
 * The structural-call activity (`execute_pipeline`) USED to be excluded outright,
 * because its settings ride `node.call` rather than `node.config` and the generic
 * config form cannot author them (#4 A9). #425 gave it a dedicated editor
 * (`CallPanel`), so it is now offered like any other entry — the exclusion lives
 * nowhere in this file any more.
 */
export function toolboxGroups(query: string): ToolboxGroup[] {
  const groups: ToolboxGroup[] = [];

  for (const category of ACTIVITY_CATEGORIES) {
    const entries = [...catalog.values()]
      .filter((e) => e.category === category && e.inPalette !== false)
      // Title AND type: the title is what the toolbox shows, but the type is what
      // the docs, an export envelope and an error message all name, so an author
      // who knows `file_write` should not have to guess it is called "Write file".
      // And the description (#1449): an author searches for what they want done.
      .filter((e) => matchesQuery(query, [e.title, e.type, e.description]))
      .sort((a, b) => a.title.localeCompare(b.title));

    if (entries.length > 0) {
      groups.push({ category, label: ACTIVITY_CATEGORY_LABELS[category], entries });
    }
  }

  return groups;
}

/** One entry of the toolbox's Containers group (#1420). */
export interface ContainerPaletteEntry {
  kind: ContainerKind;
  /** The name an ADF author looks for — `loop` is ADF's Until. */
  title: string;
  /** What the box does, shown as the entry's tooltip. */
  description: string;
  /**
   * #1573 S4 — the Azure Data Factory page for the same box, linked from the
   * panel's `?`, as an activity's catalog `docsUrl`. `null`: ADF has none.
   */
  docsUrl: string | null;
  /** The entry's decorative icon. */
  icon: FluentIcon;
}

/** The Containers group's heading. */
export const CONTAINER_GROUP_LABEL = 'Containers';

/**
 * #1420 — ForEach, Until and Stage in the palette, beside If and Switch where an
 * ADF author looks for them; since #1597 they are where a new one is made.
 * Not catalog activities (a container is a box that holds nodes, not a node),
 * so they are listed here rather than in the shared catalog, in the order an
 * ADF author meets them.
 */
export const CONTAINER_PALETTE: readonly ContainerPaletteEntry[] = [
  {
    kind: 'foreach',
    title: CONTAINER_KIND_LABELS.foreach,
    docsUrl: adfDocsUrl('control-flow-for-each-activity'),
    description: 'Run the activities inside once for each item of an array.',
    icon: ArrowRepeatAllRegular,
  },
  {
    kind: 'loop',
    title: CONTAINER_KIND_LABELS.loop,
    docsUrl: adfDocsUrl('control-flow-until-activity'),
    description: 'Repeat the activities inside until a condition is true (a loop).',
    icon: ArrowSyncRegular,
  },
  {
    kind: 'stage',
    title: CONTAINER_KIND_LABELS.stage,
    docsUrl: null,
    description: 'Group activities into one step.',
    icon: GroupRegular,
  },
];

/**
 * The Containers entries a search query keeps — by title, kind or description, like
 * `toolboxGroups`, and all of them for a search naming the group itself.
 */
export function containerToolboxEntries(query: string): ContainerPaletteEntry[] {
  const needle = query.trim().toLowerCase();
  if (CONTAINER_GROUP_LABEL.toLowerCase().includes(needle)) return [...CONTAINER_PALETTE];
  return CONTAINER_PALETTE.filter((e) => matchesQuery(needle, [e.title, e.kind, e.description]));
}
