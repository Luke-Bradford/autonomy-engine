import type { Pipeline } from '@autonomy-studio/shared';
import { ambientStorage, type PreferenceStorage } from '../../stores/uiStore';

/**
 * #732 — how the Factory Resources pane orders its pipelines. A `<select>` over
 * these three, so it is operable from the keyboard alone; there is no drag
 * reordering (FLIGHT's decision on the ticket).
 */
export const FACTORY_SORTS = [
  { id: 'name-asc', label: 'Name A to Z' },
  { id: 'name-desc', label: 'Name Z to A' },
  { id: 'modified', label: 'Last modified' },
] as const;
export type FactorySort = (typeof FACTORY_SORTS)[number]['id'];
export const DEFAULT_FACTORY_SORT: FactorySort = 'name-asc';

/**
 * One key: a studio server is one workspace and the browser scopes storage to
 * its origin, so the choice is already per workspace.
 */
export const FACTORY_SORT_STORAGE_KEY = 'studio.factoryResources.sort';

function isFactorySort(raw: unknown): raw is FactorySort {
  return FACTORY_SORTS.some((s) => s.id === raw);
}

/** The stored choice, or the default for anything absent or unrecognised. */
export function readFactorySort(storage: PreferenceStorage | undefined = ambientStorage()) {
  try {
    const raw = storage?.getItem(FACTORY_SORT_STORAGE_KEY);
    return isFactorySort(raw) ? raw : DEFAULT_FACTORY_SORT;
  } catch {
    return DEFAULT_FACTORY_SORT;
  }
}

/** Best-effort: a blocked or full store leaves the in-memory choice in charge. */
export function writeFactorySort(
  sort: FactorySort,
  storage: PreferenceStorage | undefined = ambientStorage(),
): void {
  try {
    storage?.setItem(FACTORY_SORT_STORAGE_KEY, sort);
  } catch {
    // Safari private browsing / quota.
  }
}

/** A sorted copy. Ties fall back to name, so the order is always stable. */
export function sortPipelines(pipelines: readonly Pipeline[], sort: FactorySort): Pipeline[] {
  const byName = (a: Pipeline, b: Pipeline) => a.name.localeCompare(b.name, 'en');
  const out = [...pipelines];
  if (sort === 'name-asc') return out.sort(byName);
  if (sort === 'name-desc') return out.sort((a, b) => byName(b, a));
  return out.sort((a, b) => b.updatedAt - a.updatedAt || byName(a, b));
}
