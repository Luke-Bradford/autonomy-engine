import { act, renderHook, waitFor } from '@testing-library/react';
import type { ActivityRunsResponse } from '@autonomy-studio/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as runsApi from '../../api/runs';
import { useActivityRuns } from './useActivityRuns';

vi.mock('../../api/runs', async (importActual) => ({
  ...(await importActual<typeof import('../../api/runs')>()),
  getRunActivityRuns: vi.fn(),
}));

const getActivityRuns = vi.mocked(runsApi.getRunActivityRuns);

const TRUNCATED: ActivityRunsResponse = {
  runId: 'run_1',
  basis: 'version',
  rows: [],
  groups: [],
  truncated: {
    total: 10_000,
    shown: 2_000,
    omitted: [{ containerId: 'foreach_1', indexes: [500] }],
  },
};

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('useActivityRuns (#1540)', () => {
  it('asks for an iteration after the operator loads its rows', async () => {
    getActivityRuns.mockResolvedValue(TRUNCATED);
    const { result } = renderHook(() => useActivityRuns('run_1', 1, true));

    await waitFor(() => expect(getActivityRuns).toHaveBeenCalledTimes(1));
    expect(getActivityRuns).toHaveBeenLastCalledWith('run_1', expect.any(AbortSignal), []);

    act(() => result.current.loadIteration('foreach_1', 500));
    await waitFor(() => expect(getActivityRuns).toHaveBeenCalledTimes(2));
    expect(getActivityRuns).toHaveBeenLastCalledWith('run_1', expect.any(AbortSignal), [
      'foreach_1:500',
    ]);
  });
});
