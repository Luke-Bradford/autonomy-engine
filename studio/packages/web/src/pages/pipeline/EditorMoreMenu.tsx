import { Menu, MenuDivider, MenuItem, MenuPopover, MenuTrigger } from '@fluentui/react-components';
import { MoreHorizontalRegular } from '@fluentui/react-icons';
import { partText, type BadgePart } from './editorState';
import { MainMenuList } from '../../shell/MainMenuList';
import { MAIN_MENU_CLASS, useMainMenu } from '../../shell/mainPortal';

/**
 * #1397 — everything the editor's header does less often, in one ⋯ menu.
 * Fluent's default body portal, like the Factory resources row menu: the U0
 * spike forbids reparenting a surface into the React Flow viewport. A disabled
 * item says WHY on its own second line, because a `title` is only ever seen by
 * a mouse.
 */
export function EditorMoreMenu({
  id,
  validateFolded,
  onValidate,
  validateReason,
  gitFolded,
  gitBadge,
  onOpenGit,
  onArrange,
  arrangeReason,
  historyDisabled,
  historyReason,
  historyOpen,
  onToggleHistory,
  dirty,
  onExport,
  onArchive,
  archiveReason,
}: {
  /** The canvas focuses the button by id when a column it opened closes. */
  id: string;
  /** #1476 OR28 — Validate is here, not in the row, while the row is too narrow. */
  validateFolded: boolean;
  onValidate: () => void;
  validateReason: string | null;
  /** #1476 — the badge's git part is here, not in the badge, while the row is too narrow. */
  gitFolded: boolean;
  gitBadge: BadgePart | null;
  onOpenGit: () => void;
  onArrange: () => void;
  arrangeReason: string | null;
  historyDisabled: boolean;
  historyReason: string | null;
  historyOpen: boolean;
  onToggleHistory: () => void;
  dirty: boolean;
  onExport: () => void;
  onArchive: () => void;
  archiveReason: string | null;
}) {
  const foldedPrLink = gitBadge?.link;
  const foldedGitAlert =
    gitFolded && gitBadge !== null && gitBadge.tone !== 'neutral' ? gitBadge : null;
  const label =
    foldedGitAlert === null
      ? 'More pipeline actions'
      : `More pipeline actions (git: ${foldedGitAlert.label})`;
  const mainMenu = useMainMenu();
  return (
    <Menu {...mainMenu}>
      <MenuTrigger disableButtonEnhancement>
        <button
          id={id}
          type="button"
          className="icon-button editor-header__icon-button"
          // #1476 — a git state that needs attention, folded in here,
          // must not vanish with its pill: the button takes its colour
          // and says it in words.
          data-tone={foldedGitAlert?.tone}
          aria-label={label}
          title={label}
        >
          <MoreHorizontalRegular aria-hidden="true" />
        </button>
      </MenuTrigger>
      <MenuPopover className={MAIN_MENU_CLASS}>
        <MainMenuList>
          {validateFolded && (
            <MenuItem
              onClick={onValidate}
              disabled={validateReason !== null}
              subText={validateReason ?? undefined}
            >
              Validate
            </MenuItem>
          )}
          {/* The git part, folded: its label is the item, its sentence
              the second line, and opening it goes where the repo is
              managed. */}
          {gitFolded && gitBadge !== null && (
            <MenuItem
              data-part="git"
              data-tone={gitBadge.tone}
              onClick={onOpenGit}
              subText={gitBadge.detail}
            >
              Git: {partText(gitBadge)}
            </MenuItem>
          )}
          {/* `partText` leaves the link out, so the folded PR is its own
              item; it opens the host's page in a new tab. */}
          {gitFolded && foldedPrLink !== undefined && (
            <MenuItem
              onClick={() => window.open(foldedPrLink.href, '_blank', 'noopener,noreferrer')}
            >
              Open {foldedPrLink.label}
            </MenuItem>
          )}
          {/* U9 — Arrange moves the DOCUMENT, not the view, so it is not
              in React Flow's `<Controls>` (the camera). Undoable with the
              Undo button beside this menu. */}
          <MenuItem
            onClick={onArrange}
            disabled={arrangeReason !== null}
            subText={arrangeReason ?? undefined}
          >
            Arrange
          </MenuItem>
          <MenuItem
            disabled={historyDisabled}
            subText={historyReason ?? undefined}
            onClick={onToggleHistory}
          >
            {historyOpen ? 'Hide version history' : 'Show version history'}
          </MenuItem>
          <MenuItem
            onClick={onExport}
            subText={
              dirty ? 'The last saved version — unsaved changes are not included.' : undefined
            }
          >
            Export
          </MenuItem>
          <MenuDivider />
          <MenuItem
            onClick={onArchive}
            disabled={archiveReason !== null}
            subText={archiveReason ?? undefined}
          >
            Archive
          </MenuItem>
        </MainMenuList>
      </MenuPopover>
    </Menu>
  );
}
