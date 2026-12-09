import { render, screen, waitFor } from '@testing-library/react';
import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateProgress } from '@autonomy-studio/shared';
import { UPDATE_POLL_MS, UpdateBanner } from './UpdateBanner';
import * as api from '../api/version';

const build = (version: string) => ({
  version,
  commit: 'x',
  builtAt: '2026-07-30T00:00:00.000Z',
  arch: 'arm64',
});
const idle: UpdateProgress = {
  managed: false,
  phase: 'idle',
  request: null,
  result: null,
  rollbackAvailable: false,
};
beforeEach(() => {
  vi.spyOn(api, 'getUpdateProgress').mockResolvedValue(idle);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('UpdateBanner', () => {
  it('announces an available update and names the version', async () => {
    vi.spyOn(api, 'getUpdateStatus').mockResolvedValue({
      current: build('2026.07.29'),
      latest: build('2026.07.30'),
      updateAvailable: true,
      notes: null,
    });
    render(<UpdateBanner />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('2026.07.30'));
  });

  it('renders nothing when up to date', async () => {
    vi.spyOn(api, 'getUpdateStatus').mockResolvedValue({
      current: build('2026.07.30'),
      latest: build('2026.07.30'),
      updateAvailable: false,
      notes: null,
    });
    const { container } = render(<UpdateBanner />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  // latest=null means the check could not be made. It must look like silence,
  // NOT like "up to date" — the server already distinguishes them and the UI
  // must not collapse the distinction it was given.
  //
  // `updateAvailable: true` here (not `false`) is deliberate: the component's
  // guard is `!status?.updateAvailable || status.latest === null`, an OR of
  // two clauses. With `updateAvailable: false` the first clause alone already
  // satisfies the guard, so the test would pass whether or not the component
  // handles `latest === null` at all. Forcing `updateAvailable: true` makes
  // the null-latest clause the ONLY thing that can produce the empty render,
  // so removing that clause from the component fails this test.
  it('renders nothing when the check could not be made', async () => {
    vi.spyOn(api, 'getUpdateStatus').mockResolvedValue({
      current: build('2026.07.29'),
      latest: null,
      updateAvailable: true,
      notes: null,
    });
    const { container } = render(<UpdateBanner />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('renders the published notes', async () => {
    vi.spyOn(api, 'getUpdateStatus').mockResolvedValue({
      current: build('2026.07.29'),
      latest: build('2026.07.30'),
      updateAvailable: true,
      notes: '- fixed a thing',
    });
    render(<UpdateBanner />);
    expect(await screen.findByText('- fixed a thing')).toBeInTheDocument();
  });

  // The server restarts mid-update, so a poll can be refused. Giving up on the
  // first refusal would strand the page on "updating" after the update finished.
  it('keeps polling while an update is pending, through a refused poll, until it finishes', async () => {
    vi.spyOn(api, 'getUpdateStatus').mockResolvedValue({
      current: build('2026.07.29'),
      latest: build('2026.07.30'),
      updateAvailable: true,
      notes: null,
    });
    const pending: UpdateProgress = {
      ...idle,
      managed: true,
      phase: 'pending',
      request: {
        id: 'upd_1',
        action: 'apply',
        requestedBy: 'local',
        requestedAt: new Date().toISOString(),
        from: '2026.07.29',
        to: {
          ...build('2026.07.30'),
          sha256: 'a'.repeat(64),
          url: 'https://example.test/a.tar.gz',
          notes: '',
        },
      },
    };
    const done: UpdateProgress = {
      ...pending,
      phase: 'succeeded',
      request: pending.request,
      result: {
        id: 'upd_1',
        action: 'apply',
        outcome: 'succeeded',
        from: '2026.07.29',
        to: '2026.07.30',
        finishedAt: new Date().toISOString(),
        message: null,
        rolledBack: false,
      },
    };
    const progress = vi
      .spyOn(api, 'getUpdateProgress')
      .mockResolvedValueOnce(pending)
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValue(done);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<UpdateBanner />);
    await screen.findByText(/updating to 2026\.07\.30/i);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_POLL_MS);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_POLL_MS);
    });
    expect(await screen.findByText(/^Updated to/)).toBeInTheDocument();
    expect(progress.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});
