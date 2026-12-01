import { afterEach, describe, expect, it, vi } from 'vitest';
import * as pipelinesApi from '../../api/pipelines';
import * as connectionsApi from '../../api/connections';
import { PREFETCH_MAX_AGE_MS, prefetchCanvasReads, takeCanvasReads } from './canvasPrefetch';

vi.mock('../../api/pipelines', () => ({ listPipelineVersions: vi.fn(async () => []) }));
vi.mock('../../api/connections', () => ({ listConnections: vi.fn(async () => []) }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  takeCanvasReads('p1');
});

describe('canvasPrefetch', () => {
  it('hands the started reads over once, and starts them once per id', async () => {
    prefetchCanvasReads('p1');
    prefetchCanvasReads('p1');
    expect(pipelinesApi.listPipelineVersions).toHaveBeenCalledTimes(1);
    expect(connectionsApi.listConnections).toHaveBeenCalledTimes(1);
    const taken = takeCanvasReads('p1');
    expect(await taken?.versions).toEqual([]);
    expect(takeCanvasReads('p1')).toBeNull();
  });

  it('refuses stale reads', () => {
    vi.useFakeTimers();
    prefetchCanvasReads('p1');
    vi.advanceTimersByTime(PREFETCH_MAX_AGE_MS + 1);
    expect(takeCanvasReads('p1')).toBeNull();
  });
});
