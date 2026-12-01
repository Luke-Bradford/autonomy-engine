import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { PipelineVersionSchema, type PipelineVersion } from '@autonomy-studio/shared';
import { getPipelineVersion } from '../../api/pipelines';
import { useVersionDocs } from './useVersionDocs';

vi.mock('../../api/pipelines', async (orig) => ({
  ...(await orig<typeof import('../../api/pipelines')>()),
  getPipelineVersion: vi.fn(),
}));
const getMock = vi.mocked(getPipelineVersion);

/**
 * #1410 OR19 — the editor's version list is summaries, so a version's doc is
 * read when the editor opens it, once, and kept: versions are immutable.
 */

function doc(version: number): PipelineVersion {
  return PipelineVersionSchema.parse({
    id: `plv_${String(version)}`,
    resourceId: `res_${String(version)}`,
    pipelineId: 'pl_1',
    version,
    params: [],
    outputs: [],
    nodes: [],
    edges: [],
    catalogVersion: 1,
    createdAt: 1,
  });
}

afterEach(() => {
  getMock.mockReset();
});

describe('useVersionDocs', () => {
  it('reads each wanted version once, even under StrictMode, and answers it ready', async () => {
    const get = getMock.mockImplementation((_id, v) => Promise.resolve(doc(v as number)));
    const { result, rerender } = renderHook(({ wanted }) => useVersionDocs('pl_1', wanted), {
      initialProps: { wanted: [2] },
      wrapper: StrictMode,
    });
    expect(result.current.docOf(2)).toEqual({ status: 'loading' });
    await waitFor(() => expect(result.current.docOf(2)).toEqual({ status: 'ready', doc: doc(2) }));

    rerender({ wanted: [2, 3] });
    await waitFor(() => expect(result.current.docOf(3)?.status).toBe('ready'));
    expect(get.mock.calls.map((c) => c[1])).toEqual([2, 3]);
    expect(result.current.docOf(null)).toBeNull();
  });

  it('keeps a doc it was handed, without reading it', () => {
    const get = getMock;
    const { result, rerender } = renderHook(({ wanted }) => useVersionDocs('pl_1', wanted), {
      initialProps: { wanted: [] as number[] },
    });
    act(() => result.current.put(doc(4)));
    rerender({ wanted: [4] });
    expect(result.current.docOf(4)).toEqual({ status: 'ready', doc: doc(4) });
    expect(get).not.toHaveBeenCalled();
  });

  it('answers a failed read as an error, and reads again on retry', async () => {
    const get = getMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(doc(5));
    const { result } = renderHook(() => useVersionDocs('pl_1', [5]));
    await waitFor(() =>
      expect(result.current.docOf(5)).toEqual({ status: 'error', message: 'offline' }),
    );
    act(() => result.current.retry(5));
    await waitFor(() => expect(result.current.docOf(5)?.status).toBe('ready'));
    expect(get).toHaveBeenCalledTimes(2);
  });
});
