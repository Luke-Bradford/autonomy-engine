import { MenuList, type MenuListProps } from '@fluentui/react-components';
import type { KeyboardEvent } from 'react';

const ITEMS = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';

/**
 * #1636 — a `MenuList` without Tabster's arrow-navigation mover, whose
 * focusable `aria-hidden` dummies fail axe's `aria-hidden-focus` (the same fault
 * `PanelTabs` removes from tab strips). Fluent spreads a prop over its own focus
 * attributes, so `data-tabster={undefined}` drops the mover and its dummies; the
 * arrows, Home and End then move focus here, wrapping at the ends as Fluent's
 * circular mover did. Submenu keys (→ and ←) stay with `MenuItem`.
 */
export function MainMenuList({ onKeyDown, ...rest }: MenuListProps) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    const key = event.key;
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
    // Only this list's own items; a submenu's list is portalled elsewhere.
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(ITEMS)];
    if (items.length === 0) return;
    const from = items.indexOf(document.activeElement as HTMLElement);
    const to =
      key === 'Home'
        ? 0
        : key === 'End'
          ? items.length - 1
          : key === 'ArrowDown'
            ? (from + 1) % items.length
            : (from <= 0 ? items.length : from) - 1;
    event.preventDefault();
    items[to]?.focus();
  };
  return <MenuList {...rest} data-tabster={undefined} onKeyDown={move} />;
}
