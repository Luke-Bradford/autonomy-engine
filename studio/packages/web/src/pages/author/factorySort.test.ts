import { describe, expect, it } from 'vitest';
import type { Pipeline } from '@autonomy-studio/shared';
import {
  FACTORY_SORT_STORAGE_KEY,
  readFactorySort,
  sortPipelines,
  writeFactorySort,
} from './factorySort';

const p = (name: string, updatedAt: number) => ({ id: name, name, updatedAt }) as Pipeline;
const names = (list: Pipeline[]) => list.map((x) => x.name);
const A = p('Alpha', 1);
const B = p('beta', 3);
const C = p('Gamma', 2);

describe('sortPipelines', () => {
  it('orders by name both ways, ignoring case', () => {
    expect(names(sortPipelines([C, B, A], 'name-asc'))).toEqual(['Alpha', 'beta', 'Gamma']);
    expect(names(sortPipelines([A, B, C], 'name-desc'))).toEqual(['Gamma', 'beta', 'Alpha']);
  });
  it('orders last modified newest first', () => {
    expect(names(sortPipelines([A, B, C], 'modified'))).toEqual(['beta', 'Gamma', 'Alpha']);
  });
});

describe('stored sort', () => {
  const memory = () => {
    const data = new Map<string, string>();
    return {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    };
  };
  it('round-trips and falls back on garbage', () => {
    const s = memory();
    expect(readFactorySort(s)).toBe('name-asc');
    writeFactorySort('modified', s);
    expect(readFactorySort(s)).toBe('modified');
    s.setItem(FACTORY_SORT_STORAGE_KEY, 'nonsense');
    expect(readFactorySort(s)).toBe('name-asc');
  });
});
