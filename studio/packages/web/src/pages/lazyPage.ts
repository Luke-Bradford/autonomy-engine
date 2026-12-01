import { createElement, lazy, type ComponentType } from 'react';

/** A routed page whose code loads on first render, or earlier on `preload()`. */
export type LazyPage<P extends object> = ComponentType<P> & {
  /** Fetch the page's chunk now. Resolves once it is loaded; loads only once. */
  preload: () => Promise<unknown>;
};

/**
 * #1411 OR20 — `React.lazy` with a `preload()` and no second suspend.
 *
 * `React.lazy` alone suspends on the FIRST render of each component even when
 * its module is already in the cache, because the factory's promise cannot
 * resolve synchronously. This wrapper remembers the loaded component, so once
 * `preload()` has settled (a hover, an idle prefetch, a test's warm-up) the
 * page paints in the same pass with no skeleton flash.
 *
 * `React.lazy` rather than react-router's own `lazy` route property, for the
 * reasons #698 recorded: `routes.test.tsx` reads `createMemoryRouter(ROUTES)`'s
 * matches WITHOUT rendering, which a native `lazy` route leaves uninitialised;
 * and a native `lazy` route blocks the NAVIGATION, where the `<Suspense>` in
 * `AppShell` swaps only the workspace and leaves the chrome painted.
 *
 * `.ts`, not `.tsx`, and `createElement` rather than JSX: eslint's
 * `react-refresh/only-export-components` fires on a component file that also
 * exports a non-component.
 */
export function lazyPage<P extends object>(load: () => Promise<ComponentType<P>>): LazyPage<P> {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  const preload = () =>
    (pending ??= load().then((component) => {
      loaded = component;
      return component;
    }));
  const Lazy = lazy(() => preload().then((component) => ({ default: component })));
  function Page(props: P) {
    return createElement((loaded ?? Lazy) as ComponentType<P>, props);
  }
  return Object.assign(Page, { preload });
}
