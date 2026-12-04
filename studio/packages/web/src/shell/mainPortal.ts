import type { PositioningProps } from '@fluentui/react-components';
import { createContext, useContext, useMemo } from 'react';

/**
 * #1594 OR40 S5b — an element at the end of `<main>` that a popup can be
 * portalled into, so it stays inside the page's `main` landmark.
 *
 * Fluent portals a popup to the end of `<body>` by default, which is outside
 * every landmark: axe's `region` rule flags it, and a screen reader that moves
 * by landmark cannot reach the open list. Mounting it here keeps it in `main`
 * while keeping what the portal is for — the popup is still OUTSIDE the dock,
 * whose scroll container would clip it. (`inlinePopup` cannot do that: the dock
 * tab is a size container, and containment makes it the containing block even
 * for a `fixed` popup.)
 *
 * `main` (`.content`) scrolls and clips too, so a popup mounted here must use
 * `strategy: 'fixed'`, which places it against the viewport. Nothing between
 * here and the viewport is a containing block for it.
 *
 * `null` until the shell has mounted the element, and outside the shell (a unit
 * test rendering a panel on its own), where Fluent's default applies.
 */
export const MainPortalContext = createContext<HTMLElement | null>(null);

export function useMainPortal(): HTMLElement | null {
  return useContext(MainPortalContext);
}

/**
 * #1636 — the props that keep a Fluent `Menu`'s popup inside `main`. Spread
 * onto `<Menu>` and give its `<MenuPopover>` `className={MAIN_MENU_CLASS}`.
 * `fixed` so `main`, which scrolls and clips, does not cut the popup off; the
 * class lifts it over in-page layers (a given mount node skips Fluent's own
 * on-top layer). `positioning` merges over the fixed strategy.
 */
const NO_PLACEMENT: PositioningProps = {};

export function useMainMenu(positioning: PositioningProps = NO_PLACEMENT): {
  mountNode: HTMLElement | undefined;
  positioning: PositioningProps;
} {
  const mountNode = useMainPortal() ?? undefined;
  const placed = useMemo(
    (): PositioningProps => ({ ...positioning, strategy: 'fixed' }),
    [positioning],
  );
  return { mountNode, positioning: placed };
}

export const MAIN_MENU_CLASS = 'main-menu-popover';
