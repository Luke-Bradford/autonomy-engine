import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  FluentProvider,
  Menu,
  MenuItem,
  MenuPopover,
  MenuTrigger,
  webLightTheme,
} from '@fluentui/react-components';
import { MainMenuList } from './MainMenuList';

/**
 * #1636 — an open menu carries no Tabster dummies (focusable `aria-hidden`
 * elements, axe `aria-hidden-focus`), and the arrows, Home and End still move
 * focus along its items, wrapping at the ends.
 */
afterEach(cleanup);

async function openMenu() {
  const user = userEvent.setup();
  render(
    <FluentProvider theme={webLightTheme}>
      <Menu>
        <MenuTrigger disableButtonEnhancement>
          <button type="button">Open</button>
        </MenuTrigger>
        <MenuPopover>
          <MainMenuList>
            <MenuItem>One</MenuItem>
            <MenuItem>Two</MenuItem>
            <MenuItem>Three</MenuItem>
          </MainMenuList>
        </MenuPopover>
      </Menu>
    </FluentProvider>,
  );
  await user.click(screen.getByRole('button', { name: 'Open' }));
  await screen.findByRole('menu');
  return user;
}

describe('MainMenuList', () => {
  it('has no Tabster dummies', async () => {
    await openMenu();
    expect(document.querySelectorAll('[data-tabster-dummy]')).toHaveLength(0);
  });

  it('moves focus with the arrows, Home and End, wrapping at the ends', async () => {
    const user = await openMenu();
    const item = (name: string) => screen.getByRole('menuitem', { name });
    item('One').focus();
    await user.keyboard('{ArrowDown}');
    expect(item('Two')).toHaveFocus();
    await user.keyboard('{End}');
    expect(item('Three')).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(item('One')).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(item('Three')).toHaveFocus();
    await user.keyboard('{Home}');
    expect(item('One')).toHaveFocus();
  });
});
