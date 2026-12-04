import { useMemo } from 'react';
import { Menu, MenuDivider, MenuItem, MenuPopover, MenuTrigger } from '@fluentui/react-components';
import { CONTAINER_KIND_LABELS, type ContainerKind } from '@autonomy-studio/shared';
import type { CanvasCommand } from './canvasCommands';
import { MainMenuList } from '../../shell/MainMenuList';
import { MAIN_MENU_CLASS, useMainMenu } from '../../shell/mainPortal';

/**
 * Where a context menu was asked for, in viewport pixels, and on what: the
 * empty canvas (`pane`) or the activity selection (`selection`). A container
 * box is `pane` — its body lets clicks through to the canvas, so a right-click
 * inside one already lands there, and its ⚙/✕/ports say the same rather than
 * offering a cut its ✕ refuses.
 */
export interface CanvasMenuRequest {
  readonly x: number;
  readonly y: number;
  readonly target: 'pane' | 'selection';
}

/**
 * #1597 — where the selection can go: every container but the one already
 * holding all of it (`into`), and the name of the one it can leave
 * (`removeFrom`: a container's name, "their containers" when the selection
 * spans several, `null` when none of it is in one).
 */
export interface CanvasMenuMoves {
  readonly into: readonly { id: string; label: string }[];
  readonly removeFrom: string | null;
}

/** Shown under a greyed Move into when there is nowhere to move to. */
export const NO_CONTAINER_TO_MOVE_INTO =
  'No other container on this canvas. Add one from the Activities palette.';

/**
 * A press inside a submenu is "outside" the root menu: Fluent finds a portalled
 * popup's parent through a virtual parent set on its mount node, and every menu
 * here shares one (`main`), so the link is overwritten and the root menu closed
 * (and unmounted) before the submenu item's click landed (#1636).
 */
function isInsideMainMenu(data: { type: string; event: Event | { target: EventTarget | null } }) {
  if (data.type !== 'clickOutside') return false;
  const target = data.event.target;
  return target instanceof Element && target.closest(`.${MAIN_MENU_CLASS}`) !== null;
}

/** #1613 — the boxes Wrap in ▸ offers, in the palette's order. */
const WRAP_KINDS: readonly ContainerKind[] = ['foreach', 'loop', 'stage'];

const SELECTION_ITEMS: readonly { cmd: CanvasCommand; label: string; keys: string }[] = [
  { cmd: 'copy', label: 'Copy', keys: '⌘C' },
  { cmd: 'cut', label: 'Cut', keys: '⌘X' },
  { cmd: 'duplicate', label: 'Duplicate', keys: '⌘D' },
  { cmd: 'paste', label: 'Paste', keys: '⌘V' },
];

/**
 * #1477 OR29 — the canvas's right-click menu: Paste on the empty canvas, and
 * the clipboard acts plus Delete on an activity. Every item runs the command
 * its shortcut runs (`runCanvasCommand`), so the menu is a way to find the keys
 * rather than a second set of rules.
 *
 * A Fluent menu with no trigger, anchored to the pointer through a zero-size
 * virtual element, in Fluent's default body portal (U0: never reparented into
 * the React Flow viewport). Closing hands focus back to what had it before,
 * which is Fluent's own restore. `closeOnScroll`, so a wheel-pan does not leave it
 * floating over a canvas that has moved. Delete goes last, after a divider, in
 * the danger colour, as in every `⋯` menu (#1397).
 *
 * While the canvas cannot be edited (a save or restore in flight) every item is
 * greyed and says why on its second line, as the editor's other menus do.
 *
 * #1597 — an activity's container is set here too: Move into ▸ (a submenu of
 * the canvas's containers; ArrowRight opens it from the keyboard) and Remove
 * from, the keyboard route to what dragging into a box does (WCAG 2.5.7). It
 * replaced the Container section every activity's properties used to carry.
 *
 * #1613 — Wrap in ▸ ForEach / Until / Stage puts the selection in a new box,
 * the box's panel opening on the field it still needs.
 *
 * #1694 OR42 — Deactivate (ADF's right-click act), or Activate when every
 * selected activity is already off, in its own group before Delete. It is where
 * an activity is switched off: the General tab no longer carries the state.
 */
export function CanvasContextMenu({
  request,
  onClose,
  onCommand,
  disabledReason,
  moves,
  onMove,
  onWrap,
  allInactive = false,
}: {
  request: CanvasMenuRequest | null;
  onClose: () => void;
  onCommand: (cmd: CanvasCommand) => void;
  disabledReason: string | null;
  moves: CanvasMenuMoves | null;
  onMove: (target: string | null) => void;
  /** #1613 — put the selection in a NEW box of this kind. */
  onWrap: (kind: ContainerKind) => void;
  /** #1694 OR42 — every selected activity is already switched off, so the act offered is Activate. */
  allInactive?: boolean;
}) {
  const x = request?.x ?? 0;
  const y = request?.y ?? 0;
  // Memoised: Fluent re-creates its position manager whenever the target's
  // identity changes, and the canvas re-renders often while the menu is open.
  const at = useMemo(
    () => ({
      getBoundingClientRect: () => ({
        x,
        y,
        top: y,
        left: x,
        bottom: y,
        right: x,
        width: 0,
        height: 0,
      }),
    }),
    [x, y],
  );
  const placement = useMemo(
    () => ({ target: at, position: 'below', align: 'start' }) as const,
    [at],
  );
  const mainMenu = useMainMenu(placement);
  const subMenu = useMainMenu();
  if (request === null) return null;
  const disabled = disabledReason !== null;
  const subText = disabledReason ?? undefined;
  const items =
    request.target === 'pane' ? SELECTION_ITEMS.filter((i) => i.cmd === 'paste') : SELECTION_ITEMS;
  return (
    <Menu
      {...mainMenu}
      open
      onOpenChange={(_, data) => {
        if (!data.open && !isInsideMainMenu(data)) onClose();
      }}
      closeOnScroll
    >
      <MenuPopover className={MAIN_MENU_CLASS}>
        <MainMenuList aria-label={request.target === 'pane' ? 'Canvas' : 'Selection'}>
          {items.map((item) => (
            <MenuItem
              key={item.cmd}
              disabled={disabled}
              subText={subText}
              secondaryContent={item.keys}
              onClick={() => onCommand(item.cmd)}
            >
              {item.label}
            </MenuItem>
          ))}
          {request.target === 'selection' && moves !== null && (
            <>
              <MenuDivider />
              <Menu {...subMenu}>
                <MenuTrigger disableButtonEnhancement>
                  <MenuItem
                    disabled={disabled || moves.into.length === 0}
                    subText={
                      subText ?? (moves.into.length === 0 ? NO_CONTAINER_TO_MOVE_INTO : undefined)
                    }
                  >
                    Move into
                  </MenuItem>
                </MenuTrigger>
                <MenuPopover className={MAIN_MENU_CLASS}>
                  <MainMenuList aria-label="Move into">
                    {moves.into.map((c) => (
                      <MenuItem key={c.id} disabled={disabled} onClick={() => onMove(c.id)}>
                        {c.label}
                      </MenuItem>
                    ))}
                  </MainMenuList>
                </MenuPopover>
              </Menu>
              <Menu {...subMenu}>
                <MenuTrigger disableButtonEnhancement>
                  <MenuItem disabled={disabled} subText={subText}>
                    Wrap in
                  </MenuItem>
                </MenuTrigger>
                <MenuPopover className={MAIN_MENU_CLASS}>
                  <MainMenuList aria-label="Wrap in">
                    {WRAP_KINDS.map((kind) => (
                      <MenuItem key={kind} disabled={disabled} onClick={() => onWrap(kind)}>
                        {CONTAINER_KIND_LABELS[kind]}
                      </MenuItem>
                    ))}
                  </MainMenuList>
                </MenuPopover>
              </Menu>
              {moves.removeFrom !== null && (
                <MenuItem disabled={disabled} subText={subText} onClick={() => onMove(null)}>
                  Remove from {moves.removeFrom}
                </MenuItem>
              )}
            </>
          )}
          {request.target === 'selection' && (
            <>
              <MenuDivider />
              <MenuItem
                disabled={disabled}
                subText={subText}
                onClick={() => onCommand(allInactive ? 'activate' : 'deactivate')}
              >
                {allInactive ? 'Activate' : 'Deactivate'}
              </MenuItem>
              <MenuDivider />
              <MenuItem
                className="row-menu__danger"
                disabled={disabled}
                subText={subText}
                secondaryContent="⌫"
                onClick={() => onCommand('delete')}
              >
                Delete
              </MenuItem>
            </>
          )}
        </MainMenuList>
      </MenuPopover>
    </Menu>
  );
}
