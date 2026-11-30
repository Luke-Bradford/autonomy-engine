import {
  FlowchartFilled,
  FlowchartRegular,
  HomeFilled,
  HomeRegular,
  PulseFilled,
  PulseRegular,
  WrenchFilled,
  WrenchRegular,
  type FluentIcon,
} from '@fluentui/react-icons';

/**
 * The four hubs of the ADF-style shell, and the SINGLE source of truth for
 * them: the rail renders from this list, and `routes.tsx` builds its route tree
 * against the same `path`s. Adding a hub must not require editing two places
 * that can silently disagree — a rail entry pointing at a path with no route
 * renders a dead link, and a route with no rail entry is unreachable. The
 * `routes.test.tsx` case that walks this list and resolves every `path` against
 * the real route tree is what keeps the two honest.
 *
 * Icons are NAMED imports (the spec's bundle rule — never `import * as icons`).
 * Note the icon names in `@fluentui/react-icons` v2.0.334 carry NO size suffix:
 * it is `HomeRegular`, not `Home24Regular`; size comes from the rendered font
 * size, not the identifier.
 */
/**
 * The hub ids, as a union rather than a bare `string`: `HomePage` filters on
 * one of them, and a typo in a magic string would silently render the wrong
 * list (project standard — no magic strings for identifiers that have a typed
 * counterpart).
 */
export type HubId = 'home' | 'author' | 'monitor' | 'manage';

/**
 * One entry in a hub's secondary pane (U3).
 *
 * This is the hub's own navigation, one level below the rail. It is also the
 * SINGLE source of these labels: `routes.tsx` declares the matching crumb, and
 * `routes.test.tsx` pins the two equal, so a renamed section cannot leave a
 * stale breadcrumb behind.
 *
 * U4 did NOT replace this for the Author hub — the Factory resources tree hangs
 * BENEATH `sections[0]`, using it as the tree's group header, so `HUBS` remains
 * the single source of the pane's navigation rather than forking a second one
 * that could disagree. Author's section is therefore load-bearing, not
 * transitional.
 *
 * Caveat worth knowing before adding one: a hub with custom pane content
 * renders `sections[0]` only, so a second section would silently vanish from
 * that hub's pane. `hubs.test.ts` pins Author at exactly one so that adding a
 * section FAILS rather than disappears.
 */
export interface HubSection {
  /** Link text in the pane, and the breadcrumb label for the same route. */
  label: string;
  /** Absolute path — must resolve to a real route (pinned in `routes.test.tsx`). */
  path: string;
}

export interface Hub {
  /** Stable id — also the React key. */
  id: HubId;
  /** Accessible name for the icon-only rail button, and its tooltip text. */
  label: string;
  /** The hub's entry path. Its route redirects on to the default child. */
  path: string;
  /**
   * The secondary pane's title when it is not the hub's label. The Shell diagram
   * labels the Author pane "Factory resources": it is a resource tree, not a
   * section list, so it says what it holds.
   */
  paneTitle?: string;
  /**
   * The hub's pane entries, in display order. `sections[0]` is the hub's
   * landing page — the route tree's index redirect must agree with it, which
   * `routes.test.tsx` asserts rather than leaving to two literals in two files.
   *
   * EMPTY means the hub has no secondary pane at all (Home). The shell renders
   * no pane and gives its grid track no width, rather than insetting the
   * workspace behind an empty box.
   */
  sections: readonly HubSection[];
  /** Rendered when this hub is NOT active. */
  Icon: FluentIcon;
  /**
   * Rendered when this hub IS active. Fluent's convention is filled-when-
   * selected; it is a second, non-colour channel for "you are here" alongside
   * the rail's accent bar, which matters for the spec's a11y criterion that
   * status must never be colour-only.
   */
  IconActive: FluentIcon;
}

export const HUBS: readonly Hub[] = [
  {
    id: 'home',
    label: 'Home',
    path: '/',
    // No pane: Home IS the overview, so a sibling list of one entry pointing at
    // the page you are already on would be furniture. U15 slice 1 (#1085) built
    // that overview — recent runs above the hub signposts; slice 2 adds Settings.
    sections: [],
    Icon: HomeRegular,
    IconActive: HomeFilled,
  },
  {
    id: 'author',
    label: 'Author',
    path: '/author',
    paneTitle: 'Factory resources',
    sections: [{ label: 'Pipelines', path: '/author/pipelines' }],
    Icon: FlowchartRegular,
    IconActive: FlowchartFilled,
  },
  {
    id: 'monitor',
    label: 'Monitor',
    path: '/monitor',
    sections: [
      { label: 'Runs', path: '/monitor/runs' },
      // #917 — the cross-cutting AI/LLM view. The per-run cost lives on a run's
      // own page; this section is the only place that answers "across
      // EVERYTHING, what are my connected AIs doing and what is left of my
      // quota", which is what the old prototype dashboard was still kept for.
      { label: 'AI activity', path: '/monitor/ai' },
      // #1075 — the workspace's own history (#3 G6a's audit log). Under Monitor
      // rather than Manage, per the overview's T13 "monitor surfaces" line: the
      // hubs split by act, and an audit log is only ever READ. Its events are
      // Manage-resource mutations, which is what makes the placement worth
      // stating rather than leaving to the reader to infer.
      { label: 'Audit', path: '/monitor/audit' },
      // #1402 OR11 — the alert delivery log: each alert sent and whether it got through.
      { label: 'Alerts', path: '/monitor/alerts' },
    ],
    Icon: PulseRegular,
    IconActive: PulseFilled,
  },
  {
    id: 'manage',
    label: 'Manage',
    path: '/manage',
    // Triggers was UNREACHABLE by clicking between U2 and U3: the rail reaches
    // Manage, Manage redirects to Connections, and no page linked on. The pane
    // is where a hub's second section becomes navigable at all.
    sections: [
      { label: 'Connections', path: '/manage/connections' },
      // #1115 — beside Connections, which is where the data-movement spec
      // (§13) puts it in as many words: "a Datasets list + detail beside
      // Connections. No new hub, no parallel authoring idiom." A dataset is an
      // ADDRESS in a store, so it is meaningless without the connection above
      // it, and an operator hunting for one will look at the other.
      { label: 'Datasets', path: '/manage/datasets' },
      // #1060 — beside Connections, because they are the two places credentials
      // enter the product and an operator looking for one will look at the
      // other. Different provenance though: a connection's secret is bound to
      // that connection and addressed by an opaque ref, while these are
      // standalone and addressed by NAME, which is what `{"$secret":"<name>"}`
      // resolves at dispatch.
      { label: 'Secrets', path: '/manage/secrets' },
      // #844 GL2 — beside Secrets, because the two are the answer to one
      // question ("where does a value every pipeline shares live?") and the
      // Global parameters page sends a credential to Secrets by name.
      { label: 'Global parameters', path: '/manage/global-params' },
      { label: 'Triggers', path: '/manage/triggers' },
      { label: 'Git', path: '/manage/git' },
    ],
    Icon: WrenchRegular,
    IconActive: WrenchFilled,
  },
];

/** Lookup by id — the shell resolves a route handle's `hub` through this. */
export function hubById(id: HubId | undefined): Hub | undefined {
  return HUBS.find((hub) => hub.id === id);
}

/**
 * The label of the section at `path`, for a route that wants it as its
 * breadcrumb crumb.
 *
 * This exists so a section's name is written ONCE. `routes.tsx` used to repeat
 * each label as a string literal in its `handle`, pinned equal to this list by
 * a test — but the shell already resolves HUB crumb labels out of `HUBS` rather
 * than out of the handle, and doing the same one level down removes the second
 * copy, the drift, and the test that policed it.
 *
 * THROWS on an unknown path, at module-evaluation time, because `routes.tsx`
 * calls it while building `ROUTES`. A section route whose path is not in `HUBS`
 * is a route the pane cannot reach — the exact dead-end the rail-vs-routes test
 * exists to catch — so it should be a loud boot failure, not a missing crumb.
 */
export function sectionLabel(path: string): string {
  const section = HUBS.flatMap((hub) => hub.sections).find((s) => s.path === path);
  if (!section) throw new Error(`no hub section declares the path ${path}`);
  return section.label;
}

/*
 * There is deliberately NO `hubIdForPath(pathname)` helper here. An earlier cut
 * of U2 had one, and a mutation check showed it was inert: `NavLink` already
 * computes the same answer and already sets `aria-current` from it, so the
 * helper was a second opinion that could only ever drift from the first. The
 * rail drives all three of its active-state channels off `NavLink`'s
 * `isActive`; `HubRail.test.tsx` pins the matching rules that behaviour
 * depends on.
 */
