import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UpdateProgress, UpdateStatus } from '@autonomy-studio/shared';
import { UpdatePanel } from './UpdatePanel';
import * as api from '../api/version';

const build = (version: string) => ({
  version,
  commit: 'x',
  builtAt: '2026-12-01T00:00:00.000Z',
  arch: 'arm64',
});
const available: UpdateStatus = {
  current: build('2026.12.01'),
  latest: build('2026.12.06'),
  updateAvailable: true,
  notes: '### Fixed\n- an edge naming a missing id is refused',
};
const idle: UpdateProgress = {
  managed: true,
  phase: 'idle',
  request: null,
  result: null,
  rollbackAvailable: false,
};
const result = (over: Partial<NonNullable<UpdateProgress['result']>>) => ({
  id: 'upd_1',
  action: 'apply' as const,
  outcome: 'failed' as const,
  from: '2026.12.01',
  to: '2026.12.06',
  finishedAt: new Date().toISOString(),
  message: 'the new build did not answer /health',
  rolledBack: false,
  ...over,
});

afterEach(() => vi.restoreAllMocks());

describe('UpdatePanel — an update is available', () => {
  it('renders the patch notes', () => {
    render(<UpdatePanel status={available} progress={idle} onChanged={vi.fn()} />);
    expect(screen.getByText(/an edge naming a missing id is refused/)).toBeInTheDocument();
  });

  it('offers Update now on a managed install and applies the latest version', async () => {
    const apply = vi.spyOn(api, 'applyUpdate').mockResolvedValue();
    const onChanged = vi.fn();
    render(<UpdatePanel status={available} progress={idle} onChanged={onChanged} />);
    await userEvent.click(screen.getByRole('button', { name: /update now/i }));
    expect(apply).toHaveBeenCalledWith('2026.12.06');
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('on an unmanaged install offers no button, only the release link', () => {
    render(
      <UpdatePanel status={available} progress={{ ...idle, managed: false }} onChanged={vi.fn()} />,
    );
    expect(screen.queryByRole('button', { name: /update now/i })).toBeNull();
    expect(screen.getByRole('link', { name: /release notes/i })).toBeInTheDocument();
  });

  it('shows why an apply was refused instead of swallowing it', async () => {
    vi.spyOn(api, 'applyUpdate').mockRejectedValue(new Error('an update is already in progress'));
    render(<UpdatePanel status={available} progress={idle} onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /update now/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already in progress');
  });
});

describe('UpdatePanel — an update is running', () => {
  it('says the app is updating and offers no second apply', () => {
    render(
      <UpdatePanel
        status={available}
        progress={{
          ...idle,
          phase: 'pending',
          request: {
            id: 'upd_1',
            action: 'apply',
            requestedBy: 'local',
            requestedAt: new Date().toISOString(),
            from: '2026.12.01',
            to: {
              ...build('2026.12.06'),
              sha256: 'a'.repeat(64),
              url: 'https://example.test/a.tar.gz',
              notes: '',
            },
          },
        }}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(/updating to 2026\.12\.06/i);
    expect(screen.queryByRole('button', { name: /update now/i })).toBeNull();
  });
});

describe('UpdatePanel — it failed', () => {
  it('shows the failure message and offers a rollback when one is still needed', async () => {
    const rollback = vi.spyOn(api, 'rollbackUpdate').mockResolvedValue();
    render(
      <UpdatePanel
        status={available}
        progress={{ ...idle, phase: 'failed', result: result({}), rollbackAvailable: true }}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('did not answer /health');
    await userEvent.click(screen.getByRole('button', { name: /roll back/i }));
    expect(rollback).toHaveBeenCalled();
  });

  it('does not offer a rollback the agent already performed', () => {
    render(
      <UpdatePanel
        status={available}
        progress={{
          ...idle,
          phase: 'failed',
          result: result({ rolledBack: true }),
          rollbackAvailable: true,
        }}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /roll back/i })).toBeNull();
  });
});

describe('UpdatePanel — it worked', () => {
  it('confirms a recent success, offers a reload and keeps rollback in reach', () => {
    render(
      <UpdatePanel
        status={{ ...available, current: build('2026.12.06'), updateAvailable: false }}
        progress={{
          ...idle,
          phase: 'succeeded',
          result: result({ outcome: 'succeeded', message: null }),
          rollbackAvailable: true,
        }}
        onChanged={vi.fn()}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(/updated to 2026\.12\.06/i);
    expect(screen.getByRole('button', { name: /roll back/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reload/i })).toBeInTheDocument();
  });

  it('says nothing about a success from long ago', () => {
    const { container } = render(
      <UpdatePanel
        status={{ ...available, current: build('2026.12.06'), updateAvailable: false }}
        progress={{
          ...idle,
          phase: 'succeeded',
          result: result({
            outcome: 'succeeded',
            message: null,
            finishedAt: '2026-01-01T00:00:00.000Z',
          }),
          rollbackAvailable: true,
        }}
        onChanged={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('UpdatePanel — nothing to say', () => {
  it('renders nothing when up to date and idle', () => {
    const { container } = render(
      <UpdatePanel
        status={{ ...available, updateAvailable: false }}
        progress={idle}
        onChanged={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
