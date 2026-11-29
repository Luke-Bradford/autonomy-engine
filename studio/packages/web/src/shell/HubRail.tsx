import { Tooltip } from '@fluentui/react-components';
import {
  QuestionCircleFilled,
  QuestionCircleRegular,
  SettingsFilled,
  SettingsRegular,
} from '@fluentui/react-icons';
import { NavLink } from 'react-router';
import { HUBS } from './hubs';
import { ThemeToggle } from '../theme/ThemeToggle';
import { VersionBadge } from './VersionBadge';
import type { UiStore } from '../stores/uiStore';

interface HubRailProps {
  /** Forwarded to the theme toggle; injectable for tests. */
  store?: UiStore;
}

/**
 * The 48px hub rail — the shell's primary navigation (spec: Home / Author /
 * Monitor / Manage, active highlight, theme at the foot).
 *
 * The foot also carries `VersionBadge` (the running build, from Task 2 of the
 * packaging phase 1 plan): purely informational chrome that renders nothing on
 * failure, so it sits beside the theme switch without a seam of its own.
 *
 * Active state is signalled on THREE independent channels, because the spec's
 * accessibility criteria forbid a colour-only status:
 * - `aria-current="page"` for assistive tech;
 * - the FILLED icon variant, a shape change visible without colour;
 * - a left accent bar (`.hub-rail__link--active::before`), likewise a shape.
 * Colour is the fourth, not the only.
 *
 * All three are driven by ONE source — `NavLink`'s own `isActive` — rather than
 * a parallel path-matching helper. `NavLink` sets `aria-current` itself, so a
 * hand-rolled matcher deciding the other two would be a second opinion that can
 * disagree with the first. Its semantics were checked against this version and
 * are exactly what the rail needs: `/` matches only itself (not every route
 * beneath it), `/monitor/runs/run_42` keeps Monitor lit, and matching is on a
 * segment boundary so a future `/authoring` could not light up `/author`.
 *
 * Icon-only buttons are named twice over: an `aria-label` on the link (so the
 * accessible name is not "" from an `aria-hidden` glyph) and a Fluent `Tooltip`
 * with `relationship="label"` for sighted pointer/keyboard users. The tooltip
 * uses Fluent's DEFAULT portal (to `document.body`) — the U0 spike is explicit
 * that a surface must never be reparented into the React Flow viewport, which
 * would double-apply the canvas transform.
 */
export function HubRail({ store }: HubRailProps) {
  return (
    <nav className="hub-rail" aria-label="Primary">
      {/* The wordmark, not a heading: #1594 OR40 S5 made each page's title its
          one h1 (`PageHeader`). The wordmark is only wide enough for a monogram,
          so the real name is the accessible text and the glyph is decorative. */}
      <div className="hub-rail__brand">
        <span aria-hidden="true">as</span>
        <span className="visually-hidden">Autonomy studio</span>
      </div>
      <ul className="hub-rail__list">
        {HUBS.map((hub) => (
          <li key={hub.id}>
            <Tooltip content={hub.label} relationship="label" positioning="after">
              <NavLink
                to={hub.path}
                aria-label={hub.label}
                className={({ isActive }) =>
                  `hub-rail__link${isActive ? ' hub-rail__link--active' : ''}`
                }
              >
                {({ isActive }) => {
                  const Glyph = isActive ? hub.IconActive : hub.Icon;
                  // The glyph is decorative: the link already carries the name,
                  // and a titled SVG would make a screen reader say it twice.
                  return <Glyph aria-hidden="true" />;
                }}
              </NavLink>
            </Tooltip>
          </li>
        ))}
      </ul>
      <div className="hub-rail__foot">
        {/* Settings (U15 slice 2, #1094) — in the FOOT, not in `HUBS`. It is
            not a hub: it has no secondary pane and no sections, and adding it
            to that list would give it both. Fluent's own shells put settings at
            the rail's foot for the same reason, beside the other app-wide
            controls. Named twice over like the hub links above, and filled
            when active so "you are here" is not colour-only. */}
        <Tooltip content="Settings" relationship="label" positioning="after">
          <NavLink
            to="/settings"
            aria-label="Settings"
            className={({ isActive }) =>
              `hub-rail__link${isActive ? ' hub-rail__link--active' : ''}`
            }
          >
            {({ isActive }) => {
              const Glyph = isActive ? SettingsFilled : SettingsRegular;
              return <Glyph aria-hidden="true" />;
            }}
          </NavLink>
        </Tooltip>
        {/* #1414 OR23 S3 — the user guide, at the foot beside Settings for the
            same reason: it is about the whole product, not one hub. Lit on
            every page of the guide, since `NavLink` matches `/help/...` too. */}
        <Tooltip content="Help" relationship="label" positioning="after">
          <NavLink
            to="/help"
            aria-label="Help"
            className={({ isActive }) =>
              `hub-rail__link${isActive ? ' hub-rail__link--active' : ''}`
            }
          >
            {({ isActive }) => {
              const Glyph = isActive ? QuestionCircleFilled : QuestionCircleRegular;
              return <Glyph aria-hidden="true" />;
            }}
          </NavLink>
        </Tooltip>
        <VersionBadge />
        <ThemeToggle store={store} />
      </div>
    </nav>
  );
}
