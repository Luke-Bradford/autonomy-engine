import {
  Children,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ElementType,
  type ReactNode,
} from 'react';

/**
 * #1249 — the app's ONE polite live region.
 *
 * Several simultaneous `role="status"` regions have no defined announcement
 * order and make `getByRole('status')` throw whenever a page shows two. So the
 * shell mounts a single region (`<Announcer>`), and every other status surface
 * is plain text that mirrors what it says into it (`<Status>`).
 */
interface AnnouncerApi {
  /** Set (or, with an empty string, clear) what the surface `id` says. */
  set: (id: string, text: string) => void;
}

/** How long a message stays in the live region before it is removed. */
export const ANNOUNCE_HOLD_MS = 1000;

const AnnouncerContext = createContext<AnnouncerApi | null>(null);

const MessagesContext = createContext<ReadonlyMap<string, string>>(new Map());

/** The shell's provider; `<AnnouncerRegion>` renders what it collects. */
export function AnnouncerProvider({ children }: { children: ReactNode }) {
  const [messages, setMessages] = useState<ReadonlyMap<string, string>>(() => new Map());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const set = useCallback((id: string, text: string) => {
    const pending = timers.current.get(id);
    if (pending !== undefined) clearTimeout(pending);
    timers.current.delete(id);
    // A message is held just long enough to be read out, then removed. That is
    // what lets the same words be announced again, and it keeps a hidden copy
    // of every visible message from sitting in the page.
    if (text !== '') {
      timers.current.set(
        id,
        setTimeout(() => {
          timers.current.delete(id);
          setMessages((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Map(prev);
            next.delete(id);
            return next;
          });
        }, ANNOUNCE_HOLD_MS),
      );
    }
    setMessages((prev) => {
      if ((prev.get(id) ?? '') === text && text === '') return prev;
      const next = new Map(prev);
      // Delete first so a changed message moves to the end: newest last.
      next.delete(id);
      if (text !== '') next.set(id, text);
      return next;
    });
  }, []);
  const api = useMemo<AnnouncerApi>(() => ({ set }), [set]);
  return (
    <AnnouncerContext.Provider value={api}>
      <MessagesContext.Provider value={messages}>{children}</MessagesContext.Provider>
    </AnnouncerContext.Provider>
  );
}

/**
 * The app's one live region. Mount it once, inside a landmark. Always mounted,
 * so a message arriving is announced. Not atomic: a screen reader says what was
 * ADDED, not the whole list again.
 */
export function AnnouncerRegion() {
  const messages = useContext(MessagesContext);
  return (
    <div
      className="visually-hidden announcer"
      role="status"
      aria-live="polite"
      aria-atomic="false"
      data-testid="announcer"
    >
      {[...messages.entries()].map(([id, text]) => (
        <p key={id}>{text}</p>
      ))}
    </div>
  );
}

type StatusProps<T extends ElementType> = {
  as?: T;
  /** Outside a shell, carry the role only while there is text (default: always, so the region exists before its news). */
  quietWhenEmpty?: boolean;
} & Omit<ComponentPropsWithoutRef<T>, 'as'>;

/**
 * A visible status message. Inside the shell it carries no role and its text is
 * announced by the shell's region; outside a shell (a component rendered on its
 * own) it is its own `role="status"`, so it still announces.
 */
export function Status<T extends ElementType = 'p'>({
  as,
  quietWhenEmpty = false,
  children,
  ...rest
}: StatusProps<T>) {
  const announcer = useContext(AnnouncerContext);
  const id = useId();
  const ref = useRef<HTMLElement | null>(null);
  const last = useRef('');
  // No dependency list: the text can change without this component's props
  // changing; only a CHANGE is announced.
  useEffect(() => {
    const text = (ref.current?.textContent ?? '').trim();
    if (announcer === null || text === last.current) return;
    last.current = text;
    announcer.set(id, text);
  });
  useEffect(() => () => announcer?.set(id, ''), [announcer, id]);
  const Tag: ElementType = as ?? 'p';
  // Outside a shell the element is its own region.
  const roleProps =
    announcer !== null
      ? quietWhenEmpty && Children.toArray(children).length === 0
        ? {}
        : { 'data-status': '' }
      : !quietWhenEmpty || Children.toArray(children).length > 0
        ? { role: 'status' }
        : {};
  return (
    <Tag {...rest} {...roleProps} ref={ref}>
      {children}
    </Tag>
  );
}
