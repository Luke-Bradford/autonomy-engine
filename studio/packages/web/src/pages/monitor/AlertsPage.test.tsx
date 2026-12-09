import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { AlertDeliveryViewSchema, type AlertDeliveryView } from '@autonomy-studio/shared';
import { AlertsPage } from './AlertsPage';
import * as api from '../../api/alerts';
import { renderWithRouter } from '../../testing/renderWithRouter';

vi.mock('../../api/alerts', async (importActual) => ({
  ...(await importActual<typeof import('../../api/alerts')>()),
  fetchAlertDeliveriesPage: vi.fn(),
}));

const pageMock = vi.mocked(api.fetchAlertDeliveriesPage);

function delivery(overrides: Partial<AlertDeliveryView>): AlertDeliveryView {
  return AlertDeliveryViewSchema.parse({
    id: 'adl_1',
    ownerId: 'local',
    ruleId: 'arl_1',
    ruleName: 'Tell ops',
    channelId: 'ach_1',
    channelName: 'Ops hook',
    channelKind: 'webhook',
    runId: 'run_abcdefghijkl',
    event: 'failed',
    status: 'sent',
    attempts: 1,
    lastError: null,
    createdAt: 1_800_000_000_000,
    finishedAt: 1_800_000_001_000,
    pipelineId: 'pl_1',
    pipelineName: 'Nightly load',
    ...overrides,
  });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('AlertsPage (#1402)', () => {
  it('lists each send with its pipeline, rule, channel and status', async () => {
    pageMock.mockResolvedValue({
      items: [
        delivery({
          id: 'adl_2',
          status: 'failed',
          attempts: 3,
          lastError: 'the receiver answered HTTP 503',
        }),
        delivery({ id: 'adl_1', event: 'recovered', channelKind: 'slack', channelName: '#ops' }),
      ],
      nextCursor: null,
    });
    renderWithRouter(<AlertsPage />);

    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1) as HTMLTableRowElement[];
    expect(rows).toHaveLength(2);
    const [first, second] = rows;
    expect(first?.cells[1]?.textContent).toBe('Run failed');
    expect(first?.cells[2]?.textContent).toBe('Nightly load');
    expect(first?.cells[4]?.textContent).toBe('Tell ops');
    expect(first?.cells[5]?.textContent).toBe('Webhook: Ops hook');
    expect(first?.cells[6]?.textContent).toBe(
      'Not sent after 3 tries: the receiver answered HTTP 503',
    );
    expect(second?.cells[1]?.textContent).toBe('Recovered');
    expect(second?.cells[5]?.textContent).toBe('Slack: #ops');
    expect(second?.cells[6]?.textContent).toBe('Sent');
    expect(
      within(first as HTMLElement)
        .getByRole('link')
        .getAttribute('href'),
    ).toContain('/monitor/runs/run_abcdefghijkl');
  });

  it('says so when no alert has been sent', async () => {
    pageMock.mockResolvedValue({ items: [], nextCursor: null });
    renderWithRouter(<AlertsPage />);
    expect(await screen.findByText(/No alerts have been sent/)).toBeTruthy();
  });

  it('reports a load failure', async () => {
    pageMock.mockRejectedValue(new Error('server down'));
    renderWithRouter(<AlertsPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load alerts');
  });
});
