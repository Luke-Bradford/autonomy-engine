import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  IntegrationConcernView,
  IntegrationOptionView,
  IntegrationsResponse,
} from '@autonomy-studio/shared';
import { IntegrationsPage } from './IntegrationsPage';
import { getIntegrations, putIntegrations } from '../api/integrations';

vi.mock('../api/integrations', () => ({
  getIntegrations: vi.fn(),
  putIntegrations: vi.fn(),
  getIntegrationChoices: vi.fn(),
}));

const getMock = vi.mocked(getIntegrations);
const putMock = vi.mocked(putIntegrations);

afterEach(() => {
  vi.clearAllMocks();
});

function option(
  id: string,
  label: string,
  rest: Partial<IntegrationOptionView> = {},
): IntegrationOptionView {
  return {
    id,
    label,
    enabled: true,
    canDisable: false,
    installed: null,
    supportedRange: null,
    latest: null,
    status: 'unknown',
    changelogUrl: null,
    ...rest,
  };
}

function concern(
  view: Pick<IntegrationConcernView, 'concern' | 'label' | 'defaultOption' | 'options'> &
    Partial<IntegrationConcernView>,
): IntegrationConcernView {
  return {
    override: null,
    effective: view.defaultOption,
    scopes: ['workspace'],
    byo: null,
    ...view,
  };
}

/** The shape the server answers with: a stubbed latest source reports git as behind. */
const RESPONSE: IntegrationsResponse = {
  stored: false,
  latestSource: { configured: true, checkedAt: Date.UTC(2026, 10, 30, 9, 0) },
  concerns: [
    concern({
      concern: 'connection_kinds',
      label: 'Connection kinds',
      defaultOption: null,
      effective: null,
      options: [
        option('fs', 'File system', { canDisable: true }),
        option('gcs', 'Google Cloud Storage', { canDisable: true }),
      ],
    }),
    concern({
      concern: 'dataset_formats',
      label: 'Dataset formats',
      defaultOption: 'delimited',
      options: [option('delimited', 'Delimited text'), option('json', 'JSON')],
    }),
    concern({
      concern: 'host_tools',
      label: 'Host tools',
      defaultOption: null,
      effective: null,
      options: [
        option('git', 'Git', {
          installed: '2.39.5',
          supportedRange: '>=2.30',
          latest: '2.47.0',
          status: 'update_available',
          changelogUrl: 'https://example.test/git-notes',
        }),
        option('python', 'Python', {
          installed: '3.9.6',
          supportedRange: '>=3.10',
          status: 'unsupported',
        }),
        option('uv', 'uv', { status: 'not_installed' }),
        option('node', 'Node.js', { installed: '22.11.0', status: 'ok' }),
      ],
    }),
  ],
};

function section(name: string) {
  return screen.getByRole('region', { name });
}

function row(sectionName: string, optionName: RegExp) {
  return within(section(sectionName)).getByRole('row', { name: optionName });
}

describe('#1418 IntegrationsPage', () => {
  it('lists every concern with its default, an override picker and a status per option', async () => {
    getMock.mockResolvedValue(RESPONSE);
    render(<IntegrationsPage />);
    for (const c of RESPONSE.concerns) {
      expect(await screen.findByRole('region', { name: c.label })).toBeInTheDocument();
      for (const o of c.options) {
        expect(
          within(section(c.label)).getByRole('row', { name: new RegExp(o.label) }),
        ).toBeInTheDocument();
      }
    }
    const picker = within(section('Dataset formats')).getByRole('combobox', { name: 'Default' });
    expect(picker).toHaveDisplayValue('Delimited text (shipped default)');
    expect(within(row('Host tools', /Python/)).getByText('Unsupported')).toBeInTheDocument();
    expect(within(row('Host tools', /uv/)).getByText('Not installed')).toBeInTheDocument();
    expect(within(row('Host tools', /Node/)).getByText('OK')).toBeInTheDocument();
  });

  it('renders update available, with the changelog, from a stubbed version source', async () => {
    getMock.mockResolvedValue(RESPONSE);
    render(<IntegrationsPage />);
    await screen.findByRole('region', { name: 'Host tools' });
    const git = row('Host tools', /Git/);
    expect(within(git).getByText('Update available')).toBeInTheDocument();
    expect(within(git).getByText('2.47.0')).toBeInTheDocument();
    expect(within(git).getByRole('link', { name: 'Changelog' })).toHaveAttribute(
      'href',
      'https://example.test/git-notes',
    );
  });

  it('says when no latest-version source is set', async () => {
    getMock.mockResolvedValue({
      ...RESPONSE,
      latestSource: { configured: false, checkedAt: null },
    });
    render(<IntegrationsPage />);
    expect(await screen.findByText(/Latest versions are not checked/)).toBeInTheDocument();
  });

  it('saves an override and a turned-off option as the whole document', async () => {
    getMock.mockResolvedValue(RESPONSE);
    putMock.mockImplementation(async (body) => ({
      ...RESPONSE,
      stored: true,
      concerns: RESPONSE.concerns.map((c) =>
        c.concern === 'dataset_formats' && body.overrides.dataset_formats !== undefined
          ? {
              ...c,
              override: body.overrides.dataset_formats,
              effective: body.overrides.dataset_formats,
            }
          : c,
      ),
    }));
    const user = userEvent.setup();
    render(<IntegrationsPage />);
    const picker = await within(
      await screen.findByRole('region', { name: 'Dataset formats' }),
    ).findByRole('combobox', { name: 'Default' });
    await user.selectOptions(picker, 'json');
    expect(putMock).toHaveBeenLastCalledWith({
      overrides: { dataset_formats: 'json' },
      disabled: {},
    });
    await user.click(
      within(section('Connection kinds')).getByRole('checkbox', {
        name: 'Google Cloud Storage enabled',
      }),
    );
    expect(putMock).toHaveBeenLastCalledWith({
      overrides: { dataset_formats: 'json' },
      disabled: { connection_kinds: ['gcs'] },
    });
  });

  it('shows the error when the load fails', async () => {
    getMock.mockRejectedValue(new Error('server down'));
    render(<IntegrationsPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('server down');
  });
});
