import type { RefObject } from 'react';
import { Menu, MenuItem, MenuPopover, MenuTrigger } from '@fluentui/react-components';
import { ChevronDownRegular } from '@fluentui/react-icons';
import type { BindingSelection } from '../triggers/binding';
import { runTitle } from './runNowRules';
import { newTriggerTitle } from './triggerColumnRules';
import { MainMenuList } from '../../shell/MainMenuList';
import { MAIN_MENU_CLASS, useMainMenu } from '../../shell/mainPortal';

/**
 * #1476 OR28 — Trigger ▾, ADF's: Trigger now is #1395's Run (the latest saved
 * version, no trigger); View triggers lists this pipeline's. Always pressable —
 * an item that cannot run says why on its own second line, as the ⋯ menu's do.
 * Fluent's default body portal, as the ⋯ menu (U0: never inside the viewport).
 */
export function EditorTriggerMenu({
  buttonRef,
  runReason,
  headVersion,
  dirty,
  onTriggerNow,
  newReason,
  newBinding,
  gitConnected,
  onNewTrigger,
  onEditTriggers,
  onViewTriggers,
}: {
  /** The Triggers column hands focus back here when it closes. */
  buttonRef: RefObject<HTMLButtonElement | null>;
  runReason: string | null;
  /** The latest saved version's number; `null` before the first save. */
  headVersion: number | null;
  dirty: boolean;
  onTriggerNow: () => void;
  newReason: string | null;
  newBinding: BindingSelection | null;
  gitConnected: boolean | undefined;
  onNewTrigger: () => void;
  onEditTriggers: () => void;
  onViewTriggers: () => void;
}) {
  const mainMenu = useMainMenu();
  return (
    <Menu {...mainMenu}>
      <MenuTrigger disableButtonEnhancement>
        <button type="button" ref={buttonRef}>
          Trigger <ChevronDownRegular aria-hidden="true" />
        </button>
      </MenuTrigger>
      <MenuPopover className={MAIN_MENU_CLASS}>
        <MainMenuList>
          <MenuItem
            disabled={runReason !== null}
            subText={runReason ?? (headVersion !== null ? runTitle(headVersion, dirty) : undefined)}
            onClick={onTriggerNow}
          >
            Trigger now
          </MenuItem>
          {/* #1476 slice 3 — create and edit this pipeline's triggers in
              a column beside the canvas, without leaving the editor. */}
          <MenuItem
            disabled={newReason !== null || newBinding === null}
            subText={
              newReason ??
              (newBinding !== null && headVersion !== null
                ? newTriggerTitle(newBinding, headVersion, gitConnected, dirty)
                : undefined)
            }
            onClick={onNewTrigger}
          >
            New trigger…
          </MenuItem>
          <MenuItem onClick={onEditTriggers}>Edit triggers…</MenuItem>
          <MenuItem onClick={onViewTriggers}>View triggers</MenuItem>
        </MainMenuList>
      </MenuPopover>
    </Menu>
  );
}
