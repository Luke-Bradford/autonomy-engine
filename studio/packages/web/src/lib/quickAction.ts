import { useEffect, type RefObject } from 'react';
import { useLatestSearchParams } from './useLatestSearchParams';

/**
 * #1399 OR8 — a link that opens a page's own toolbar action: Home's quick
 * actions land on `?do=new` or `?do=import`. The page presses the button the
 * operator would have pressed, so its drawer opens through the same guard and
 * focus returns to that button when it closes, then drops the param so a
 * reload or Back does not open it again.
 */
export const QUICK_ACTION_PARAM = 'do';
export const QUICK_ACTIONS = ['new', 'import'] as const;
export type QuickAction = (typeof QUICK_ACTIONS)[number];

/** `path` with `?do=<action>`. */
export function quickActionPath(path: string, action: QuickAction): string {
  return `${path}?${new URLSearchParams({ [QUICK_ACTION_PARAM]: action }).toString()}`;
}

/** Press `buttons[action]` once when the URL asks for it, then drop the param. */
export function useQuickAction(
  buttons: Partial<Record<QuickAction, RefObject<HTMLButtonElement | null>>>,
): void {
  const [params, setParams] = useLatestSearchParams();
  const asked = params.get(QUICK_ACTION_PARAM);
  useEffect(() => {
    if (asked === null) return;
    const button = (QUICK_ACTIONS as readonly string[]).includes(asked)
      ? buttons[asked as QuickAction]?.current
      : undefined;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete(QUICK_ACTION_PARAM);
        return next;
      },
      { replace: true },
    );
    button?.click();
    // `buttons` is a fresh object each render; the param is what triggers this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked]);
}
