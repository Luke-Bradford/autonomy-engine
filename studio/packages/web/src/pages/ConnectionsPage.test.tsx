import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MAX_ANNOTATIONS, type ConnectionPublic, type Dataset } from '@autonomy-studio/shared';
import { ConnectionsPage } from './ConnectionsPage';
import * as api from '../api/connections';
import * as datasetsApi from '../api/datasets';
import * as downloadApi from '../api/download';
import * as portabilityApi from '../api/portability';
import * as integrationsApi from '../api/integrations';
import { renderWithDataRouter as renderWithRouter } from '../testing/renderWithRouter';
import { ROW_EDIT, chooseRowAction, closeRowMenu } from '../testing/rowActions';
import { answerConfirm, setConfirmName } from '../testing/confirmDialog';
import { TYPED_NAME_SUFFIX, typedNameLabel } from '../lib/confirm/typedName';
import { ApiError } from '../api/client';
import { QUICK_ACTION_PARAM } from '../lib/quickAction';

/**
 * #1477 — "New connection" opens the kind gallery first; the form opens for
 * the kind picked there. Anthropic API was the form's default kind before the
 * gallery, so the cases written against that default pick it.
 */
async function openNewConnection(user: ReturnType<typeof userEvent.setup>, kind = 'Anthropic API') {
  await user.click(await screen.findByRole('button', { name: 'New connection' }));
  await user.click(screen.getByRole('button', { name: kind }));
}

// Mock only the network calls; keep ConnectionWriteSchema real so the form's
// client-side validation is exercised exactly as it ships.
vi.mock('../api/connections', async (importActual) => {
  const actual = await importActual<typeof import('../api/connections')>();
  return {
    ...actual,
    listConnections: vi.fn(),
    createConnection: vi.fn(),
    updateConnection: vi.fn(),
    deleteConnection: vi.fn(),
    testDraftConnection: vi.fn(),
    testSavedConnection: vi.fn(),
    // #1211 — mocked to the EMPTY response for exactly the reason the datasets
    // mock below gives: unmocked it reaches the real `fetch` under jsdom, and
    // every unrelated test would render "could not check" instead of the state
    // it means to assert. An empty response is a page that MADE the check and
    // earned its silence.
    listConnectionDependents: vi.fn(),
  };
});

// #1174 — the page reads the dataset list to say what an edit would strand.
// Mocked to the EMPTY list rather than left to reject: an unmocked module here
// reaches the real `fetch` under jsdom, and the page would then correctly render
// "could not check" in every unrelated test (#1206). An empty list is a page
// that MADE the check and found nothing, which is the state the rest of this
// file means to assert against.
vi.mock('../api/datasets', async (importActual) => ({
  ...(await importActual<typeof import('../api/datasets')>()),
  listDatasets: vi.fn(),
}));

// #1418 — the page reads the workspace's turned-off connection kinds on mount.
vi.mock('../api/integrations', async () =>
  (await import('../testing/apiModuleMocks')).integrationsModuleMock(),
);

// The real `downloadTextFile` clicks an anchor, which jsdom follows on the NEXT
// TICK and then reports as an unimplemented-navigation error attributed to
// whichever test happens to be running by then. Its own behaviour is covered in
// `api/download.test.ts`; here only the fact that the page calls it, with what.
vi.mock('../api/download', async (importActual) => ({
  ...(await importActual<typeof import('../api/download')>()),
  downloadTextFile: vi.fn(),
}));
// Only the two network calls are mocked. `parseEnvelopeText`,
// `describeImported` and `describeAttention` stay REAL, so the import case
// below asserts the sentence the operator actually reads.
vi.mock('../api/portability', async (importActual) => ({
  ...(await importActual<typeof import('../api/portability')>()),
  exportConnection: vi.fn(),
  importEnvelope: vi.fn(),
}));

/** A promise this test resolves by hand, so a load can be held open across
 *  other interactions and answered out of order. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const listMock = vi.mocked(api.listConnections);
const createMock = vi.mocked(api.createConnection);
const updateMock = vi.mocked(api.updateConnection);
const deleteMock = vi.mocked(api.deleteConnection);
const testDraftMock = vi.mocked(api.testDraftConnection);
const testSavedMock = vi.mocked(api.testSavedConnection);
const dependentsMock = vi.mocked(api.listConnectionDependents);
/** #1252 — the node buckets, empty, for the tests about the trigger buckets. */
const NO_NODES = { nodes: [], dynamicNodes: [] };
const listDatasetsMock = vi.mocked(datasetsApi.listDatasets);
const downloadMock = vi.mocked(downloadApi.downloadTextFile);
const exportMock = vi.mocked(portabilityApi.exportConnection);
const importMock = vi.mocked(portabilityApi.importEnvelope);

function conn(overrides: Partial<ConnectionPublic> = {}): ConnectionPublic {
  return {
    id: 'conn_1',
    resourceId: 'res_conn1',
    ownerId: 'local',
    name: 'Claude',
    kind: 'anthropic_api',
    config: { model: 'claude-opus-4-8' },
    parameters: [],
    description: '',
    annotations: [],
    secretStatus: 'ready',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

beforeEach(() => {
  listMock.mockResolvedValue([]);
  createMock.mockResolvedValue(conn());
  updateMock.mockResolvedValue(conn());
  deleteMock.mockResolvedValue(undefined);
  exportMock.mockResolvedValue('{"kind":"connection"}');
  listDatasetsMock.mockResolvedValue([]);
  dependentsMock.mockResolvedValue({ ...NO_NODES, triggers: [], dynamic: [] });
  vi.mocked(integrationsApi.getIntegrationChoices).mockResolvedValue({
    overrides: {},
    disabled: {},
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ConnectionsPage', () => {
  it('shows the empty state after loading', async () => {
    renderWithRouter(<ConnectionsPage />);
    expect(await screen.findByText(/No connections yet/i)).toBeInTheDocument();
  });

  // #1398 OR7 — the list pages hold their rows' place with a skeleton.
  it('shows a skeleton while the list loads', async () => {
    listMock.mockReturnValue(new Promise(() => {}));
    renderWithRouter(<ConnectionsPage />);
    expect(await screen.findByRole('status', { name: 'Loading connections…' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
  });

  it('renders a connection row with its kind', async () => {
    listMock.mockResolvedValue([conn({ name: 'My Claude', kind: 'anthropic_api' })]);
    renderWithRouter(<ConnectionsPage />);
    expect(await screen.findByText('My Claude')).toBeInTheDocument();
    expect(screen.getByText('Anthropic API')).toBeInTheDocument();
    // #1396 — with its kind's icon, hidden from the accessibility tree.
    const glyph = screen.getByText('Anthropic API').querySelector('.kind-icon');
    expect(glyph?.getAttribute('data-kind')).toBe('anthropic_api');
    expect(glyph?.getAttribute('aria-hidden')).toBe('true');
  });

  /* #1253 — Edit names its row, as Export and Delete already did, so a
     screen-reader user walking the button list hears which connection each
     Edit opens rather than "Edit, Edit, Edit". */
  it('names the row on every row action, Edit included', async () => {
    listMock.mockResolvedValue([
      conn({ id: 'conn_a', name: 'Staging' }),
      conn({ id: 'conn_b', name: 'Prod' }),
    ]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Staging');
    for (const name of ['Staging', 'Prod']) {
      // #1397 — Export and Delete are in the row's menu, whose button names it.
      for (const act of ['Edit', 'Actions for']) {
        expect(screen.getByRole('button', { name: `${act} ${name}` })).toBeInTheDocument();
      }
    }
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  });

  it('surfaces a load error', async () => {
    listMock.mockRejectedValue(new Error('boom'));
    renderWithRouter(<ConnectionsPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
  });

  it('creates a connection from the form', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText(/No connections yet/i);

    await openNewConnection(user);
    await user.type(screen.getByLabelText('Name'), 'Prod key');
    await user.selectOptions(screen.getByLabelText('Kind'), 'openai_api');
    // #1087 — the kind's OWN field, not a JSON blob the author had to know.
    await user.type(screen.getByLabelText('Default model'), 'gpt-4o');
    await user.type(screen.getByLabelText('Secret'), 'sk-secret');

    // After a successful create, the list refetches and includes the new row.
    listMock.mockResolvedValue([conn({ name: 'Prod key', kind: 'openai_api' })]);
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    await waitFor(() =>
      expect(createMock).toHaveBeenCalledWith({
        name: 'Prod key',
        kind: 'openai_api',
        config: { model: 'gpt-4o' },
        secret: 'sk-secret',
      }),
    );
    expect(await screen.findByText('Prod key')).toBeInTheDocument();
  });

  it('does not let the MOUNT load overwrite the list a create just refreshed', async () => {
    // #1062 — the New connection button is not gated behind the list having
    // arrived, so a create can complete while the initial load is still in
    // flight. Without a latest-wins guard the mount load lands second and
    // writes a list taken BEFORE the connection existed: the new row appears
    // and then silently vanishes.
    const user = userEvent.setup();
    const mountLoad = deferred<ConnectionPublic[]>();
    listMock.mockReturnValueOnce(mountLoad.promise);
    createMock.mockResolvedValue(conn({ name: 'Prod key' }));
    renderWithRouter(<ConnectionsPage />);

    // The mount load is held open; the form is reachable regardless.
    await openNewConnection(user);
    await user.type(screen.getByLabelText('Name'), 'Prod key');
    await user.type(screen.getByLabelText('Secret'), 'sk-secret');

    // The post-create refresh resolves FIRST, with the connection present.
    listMock.mockResolvedValue([conn({ name: 'Prod key' })]);
    await user.click(screen.getByRole('button', { name: 'Create connection' }));
    expect(await screen.findByText('Prod key')).toBeInTheDocument();

    // ...and only now does the stale mount load answer, with the empty list it
    // was always going to return.
    mountLoad.resolve([]);
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));

    expect(screen.getByText('Prod key')).toBeInTheDocument();
    expect(screen.queryByText(/No connections yet/i)).not.toBeInTheDocument();
  });

  it('rejects invalid config JSON without calling the API', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText(/No connections yet/i);

    await openNewConnection(user);
    await user.type(screen.getByLabelText('Name'), 'Broken');
    // #1087 — the JSON editor is now the escape hatch behind a toggle, so this
    // reaches it the way an operator does. The rule it guards is unchanged.
    await user.click(screen.getByRole('button', { name: 'Edit as JSON' }));
    const config = screen.getByLabelText('Config (JSON)');
    await user.clear(config);
    await user.type(config, 'not json');
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Invalid config JSON/i);
    expect(createMock).not.toHaveBeenCalled();
  });

  it("renders the SELECTED kind's fields, and swaps them when the kind changes", async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText(/No connections yet/i);

    await openNewConnection(user);
    // `anthropic_api` (the first kind) declares the LLM trio plus its own
    // version header; `fs` declares none of them and requires `roots`.
    expect(screen.getByLabelText('API version')).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Allowed folders/)).not.toBeInTheDocument();
    // #1396 — the picker shows the chosen kind's icon beside it, and swaps it.
    const kindIcon = () =>
      screen
        .getByLabelText('Kind')
        .parentElement?.querySelector('.kind-icon')
        ?.getAttribute('data-kind');
    expect(kindIcon()).toBe('anthropic_api');
    // #1413 — and says what the chosen kind is, as the picker's description.
    expect(screen.getByLabelText('Kind')).toHaveAccessibleDescription(
      "Calls Anthropic's Claude models over the API, authenticated with an API key.",
    );

    await user.selectOptions(screen.getByLabelText('Kind'), 'fs');
    expect(kindIcon()).toBe('fs');
    expect(screen.getByLabelText('Kind')).toHaveAccessibleDescription(
      'Reads and writes files inside the folders you allow.',
    );
    // The one-per-line control labels itself `roots — one per line`.
    expect(screen.getByLabelText(/^Allowed folders/)).toBeInTheDocument();
    expect(screen.queryByLabelText('API version')).not.toBeInTheDocument();
  });

  it('keeps what was typed when the kind changes', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText(/No connections yet/i);

    await openNewConnection(user);
    // `model` is declared by anthropic_api AND ollama, so it survives the switch
    // as the same field — a re-seed would blank it.
    await user.type(screen.getByLabelText('Default model'), 'claude-opus-5');
    await user.selectOptions(screen.getByLabelText('Kind'), 'ollama');

    expect(screen.getByLabelText('Default model')).toHaveValue('claude-opus-5');
  });

  it('carries a field the fields draft holds across the JSON toggle', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText(/No connections yet/i);

    await openNewConnection(user);
    await user.type(screen.getByLabelText('Default model'), 'claude-opus-5');
    // The JSON editor must open on what SAVE would write, not on the config the
    // form mounted with — otherwise the toggle silently discards the edit.
    await user.click(screen.getByRole('button', { name: 'Edit as JSON' }));

    expect(screen.getByLabelText('Config (JSON)')).toHaveValue(
      JSON.stringify({ model: 'claude-opus-5' }, null, 2),
    );
  });

  it("authors an http connection's headers as rows, and keeps stored ones on edit (#852)", async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([
      conn({
        name: 'Api',
        kind: 'http',
        config: { baseUrl: 'https://a.test', headers: { 'X-A': '1' } },
      }),
    ]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Api');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    // A row group, not a JSON blob — derived from the same schema the server reads.
    expect(within(form).getByRole('group', { name: 'Default headers' })).toBeInTheDocument();
    expect(within(form).getByLabelText('Default headers row 1 key')).toHaveValue('X-A');
    await user.click(within(form).getByRole('button', { name: 'Add default headers row' }));
    await user.type(within(form).getByLabelText('Default headers row 2 key'), 'X-B');
    await user.type(within(form).getByLabelText('Default headers row 2 value'), '2');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const [, body] = updateMock.mock.calls[0]!;
    expect(body.config).toEqual({ baseUrl: 'https://a.test', headers: { 'X-A': '1', 'X-B': '2' } });
  });

  it('keeps a config key no kind declares through a field-mode save', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([
      conn({ name: 'Legacy', config: { model: 'claude-opus-4-8', somethingOld: 'keep me' } }),
    ]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Legacy');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.clear(within(form).getByLabelText('Default model'));
    await user.type(within(form).getByLabelText('Default model'), 'claude-opus-5');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const [, body] = updateMock.mock.calls[0]!;
    // A key the form cannot see must never be deleted by an edit to another one.
    expect(body.config).toEqual({ model: 'claude-opus-5', somethingOld: 'keep me' });
  });

  it('renders a key another kind owns as a CARRIED field, so it can be dropped', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([
      conn({ name: 'Switched', kind: 'fs', config: { roots: ['/tmp'], model: 'left over' } }),
    ]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Switched');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    // #1436 — the kind by its display name, not `fs`.
    expect(within(form).getByText(/Carried from another kind \(model\)/)).toHaveTextContent(
      '— File system does not use these',
    );

    // Blanking the carried control is the repair — it OMITS the key.
    await user.clear(within(form).getByLabelText('Default model'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const [, body] = updateMock.mock.calls[0]!;
    expect(body.config).toEqual({ roots: ['/tmp'] });
  });

  it('falls back to JSON for a stored value no control can represent', async () => {
    listMock.mockResolvedValue([conn({ name: 'Odd', config: { model: 42 } })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Odd');

    await userEvent.setup().click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    expect(within(form).getByText(/Saved settings this form cannot show \(model\)/)).toBeVisible();
    expect(within(form).getByLabelText('Config (JSON)')).toBeInTheDocument();
    expect(within(form).queryByLabelText('Default model')).not.toBeInTheDocument();
  });

  it('says what a kind does with a secret, and never demands one', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText(/No connections yet/i);

    await openNewConnection(user);
    const form = screen.getByRole('form', { name: 'Connection form' });
    // anthropic_api REQUIRES one (SECRET_REQUIRING_CONNECTION_KINDS)...
    expect(within(form).getByText(/cannot dispatch without a secret/)).toBeInTheDocument();
    // ...but the input is never `required`: a secretless row is one the server
    // accepts, and on edit blank means "keep the stored secret".
    expect(within(form).getByLabelText('Secret')).not.toBeRequired();

    // `fs` needs none at all, and says so rather than saying "optional".
    await user.selectOptions(within(form).getByLabelText('Kind'), 'fs');
    expect(within(form).getByText(/credential-less/)).toBeInTheDocument();
    expect(within(form).queryByText(/cannot dispatch without a secret/)).not.toBeInTheDocument();
  });

  it('says a config is incomplete without refusing to save it', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText(/No connections yet/i);

    await openNewConnection(user);
    await user.type(screen.getByLabelText('Name'), 'Empty agent');
    await user.selectOptions(screen.getByLabelText('Kind'), 'agent_cli');
    // `command` is REQUIRED by the adapter and absent here.
    expect(
      await screen.findByText(/This Agent CLI \(subscription\) config is incomplete/),
    ).toBeInTheDocument();

    // Advisory, not a gate: the server stores this today, so the form must too.
    await user.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
  });

  it('still says a config is wrong for the kind when the JSON editor is open', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ name: 'Fs one', kind: 'fs', config: { roots: ['/tmp'] } })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Fs one');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.click(within(form).getByRole('button', { name: 'Edit as JSON' }));

    // The Kind select is reachable in JSON mode, and switching it does NOT
    // rewrite the operator's JSON — so without an advisory here, an fs-shaped
    // config saves as an agent_cli with nothing on screen to say so.
    await user.selectOptions(within(form).getByLabelText('Kind'), 'agent_cli');
    expect(
      within(form).getByText(/This Agent CLI \(subscription\) config is incomplete/),
    ).toBeInTheDocument();
    // Still not a gate — the server stores this today.
    expect(within(form).getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });

  it('a kind change over unparseable JSON keeps the editor open and names the parse failure (#1146)', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ name: 'Fs one', kind: 'fs', config: { roots: ['/tmp'] } })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Fs one');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.click(within(form).getByRole('button', { name: 'Edit as JSON' }));
    const textarea = within(form).getByLabelText('Config (JSON)');
    await user.clear(textarea);
    await user.paste('{oops');

    // The shared `changeConfigKind` rule, which this form did not have before
    // #1146: a draft that does not parse has nothing to carry, so the operator
    // is told now rather than at Save, and their text stays on screen.
    await user.selectOptions(within(form).getByLabelText('Kind'), 'sqlite');
    expect(await screen.findByRole('alert')).toHaveTextContent(/Invalid config JSON/);
    expect(within(form).getByLabelText('Config (JSON)')).toHaveValue('{oops');
  });

  it('clears a secret typed for one kind when the Kind changes, and says so (#1605)', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([]);
    createMock.mockResolvedValue(conn({ name: 'Api', kind: 'http' }));
    renderWithRouter(<ConnectionsPage />);

    await openNewConnection(user, 'PostgreSQL');
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.type(within(form).getByLabelText('Name'), 'Api');
    await user.type(within(form).getByLabelText('Secret'), 'pg-password');

    // HTTP sends its secret as a Bearer header to the Base URL, so a password
    // typed for PostgreSQL must not ride along to it.
    await user.selectOptions(within(form).getByLabelText('Kind'), 'http');
    expect(within(form).getByLabelText('Secret')).toHaveValue('');
    expect(
      within(form).getByText('Typed secret cleared: it was for PostgreSQL'),
    ).toBeInTheDocument();

    // Typing a secret for the new kind retires the note.
    await user.type(within(form).getByLabelText('Secret'), 'token');
    expect(within(form).queryByText(/secret cleared/i)).not.toBeInTheDocument();

    await user.type(within(form).getByLabelText('Base URL'), 'https://api.example.com');
    await user.click(within(form).getByRole('button', { name: 'Create connection' }));
    await waitFor(() =>
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'http', secret: 'token' }),
      ),
    );
  });

  it('a switch back to the kind the secret was typed for drops the cleared note (#1605)', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([]);
    renderWithRouter(<ConnectionsPage />);

    await openNewConnection(user, 'PostgreSQL');
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.type(within(form).getByLabelText('Secret'), 'pg-password');
    await user.selectOptions(within(form).getByLabelText('Kind'), 'http');
    await user.selectOptions(within(form).getByLabelText('Kind'), 'postgres');
    expect(within(form).getByLabelText('Secret')).toHaveValue('');
    expect(within(form).queryByText(/secret cleared/i)).not.toBeInTheDocument();
  });

  it('on edit, a secret typed before a Kind change is cleared too (#1605)', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([
      conn({ name: 'Warehouse', kind: 'postgres', secretStatus: 'not_required' }),
    ]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Warehouse');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.type(within(form).getByLabelText('Secret'), 'pg-password');
    await user.selectOptions(within(form).getByLabelText('Kind'), 'http');
    expect(within(form).getByLabelText('Secret')).toHaveValue('');
    expect(
      within(form).getByText('Typed secret cleared: it was for PostgreSQL'),
    ).toBeInTheDocument();
  });

  it('on edit, a Kind change says the STORED secret is kept for the new kind (#1605)', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([
      conn({ name: 'Warehouse', kind: 'postgres', secretStatus: 'ready' }),
    ]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Warehouse');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    expect(within(form).queryByText(/stored secret was set/)).not.toBeInTheDocument();
    // The server never clears `secretRef` on a kind change, so a blank box
    // would send PostgreSQL's password as HTTP's Bearer token.
    await user.selectOptions(within(form).getByLabelText('Kind'), 'http');
    const note = 'The stored secret was set for PostgreSQL and is kept: type one for HTTP';
    expect(within(form).getByText(note)).toBeInTheDocument();
    await user.type(within(form).getByLabelText('Secret'), 'token');
    expect(within(form).queryByText(note)).not.toBeInTheDocument();
  });

  it('a Kind change with no secret typed shows no cleared note (#1605)', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([]);
    renderWithRouter(<ConnectionsPage />);

    await openNewConnection(user, 'PostgreSQL');
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.selectOptions(within(form).getByLabelText('Kind'), 'http');
    expect(within(form).queryByText(/secret cleared/i)).not.toBeInTheDocument();
  });

  it('warns about a RELATIVE fs root, which the shared schema does not refuse', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([
      conn({ name: 'Fs rel', kind: 'fs', config: { roots: ['relative/path'] } }),
    ]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Fs rel');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    // The absolute-root check is the SERVER's (`node:path`), so a schema-only
    // advisory would say nothing about the one path-safety key in the catalog.
    expect(
      within(form).getByText(/every File system root must be an absolute path/),
    ).toBeInTheDocument();
    // Still advisory: the server stores this row today.
    expect(within(form).getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });

  it('edits a connection and leaves the secret blank by default', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ name: 'Editable' })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Editable');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    expect(within(form).getByLabelText('Name')).toHaveValue('Editable');
    // Secret is never prefilled — it is write-only.
    expect(within(form).getByLabelText('Secret')).toHaveValue('');

    await user.clear(within(form).getByLabelText('Name'));
    await user.type(within(form).getByLabelText('Name'), 'Renamed');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const [id, body] = updateMock.mock.calls[0]!;
    expect(id).toBe('conn_1');
    expect(body.name).toBe('Renamed');
    expect(body).not.toHaveProperty('secret'); // blank secret is omitted, not sent as ''
  });

  it('#1477 — edits a connection’s Description and Annotations, prefilled as stored', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([
      conn({ name: 'Editable', description: 'Old feed', annotations: ['prod'] }),
    ]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Editable');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    expect(within(form).getByLabelText('Description')).toHaveValue('Old feed');
    expect(within(form).getByLabelText('Annotation 1')).toHaveValue('prod');

    await user.clear(within(form).getByLabelText('Description'));
    await user.type(within(form).getByLabelText('Description'), 'Nightly feed');
    await user.click(within(form).getByRole('button', { name: 'Add annotation' }));
    await user.type(within(form).getByLabelText('Annotation 2'), 'finance');
    await user.click(within(form).getByRole('button', { name: 'Remove annotation 1' }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const [, body] = updateMock.mock.calls[0]!;
    expect(body).toMatchObject({ description: 'Nightly feed', annotations: ['finance'] });
  });

  it('#1477 — refuses a blank or duplicate annotation beside its row, without calling the API', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ name: 'Editable', annotations: ['prod'] })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Editable');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.click(within(form).getByRole('button', { name: 'Add annotation' }));
    await user.click(within(form).getByRole('button', { name: 'Add annotation' }));
    await user.type(within(form).getByLabelText('Annotation 3'), 'Prod');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    const blank = within(form).getByLabelText('Annotation 2');
    const duplicate = within(form).getByLabelText('Annotation 3');
    expect(blank).toHaveAttribute('aria-invalid', 'true');
    expect(duplicate).toHaveAttribute('aria-invalid', 'true');
    expect(within(form).getByText(/An annotation cannot be empty/)).toBeInTheDocument();
    expect(within(form).getByText(/Duplicate annotation 'Prod'/)).toBeInTheDocument();
    expect(updateMock).not.toHaveBeenCalled();

    // Fixing a row clears its error before any second Save.
    await user.type(blank, 'finance');
    expect(blank).toHaveAttribute('aria-invalid', 'false');
    expect(within(form).queryByText(/An annotation cannot be empty/)).not.toBeInTheDocument();
  });

  it('#1477 — a rename sends neither field, and is not judged on them', async () => {
    const user = userEvent.setup();
    // A case-duplicate the write rules would refuse: a save that leaves the
    // list alone neither sends it nor checks it.
    listMock.mockResolvedValue([conn({ name: 'Editable', annotations: ['prod', 'Prod'] })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Editable');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.clear(within(form).getByLabelText('Name'));
    await user.type(within(form).getByLabelText('Name'), 'Renamed');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const [, body] = updateMock.mock.calls[0]!;
    expect(body).not.toHaveProperty('annotations');
    expect(body).not.toHaveProperty('description');
  });

  it('#1477 — Add annotation stops at the write limit', async () => {
    const user = userEvent.setup();
    const full = Array.from({ length: MAX_ANNOTATIONS }, (_, i) => `tag${i}`);
    listMock.mockResolvedValue([conn({ name: 'Editable', annotations: full })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Editable');
    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    expect(within(form).getByRole('button', { name: 'Add annotation' })).toBeDisabled();
    await user.click(within(form).getByRole('button', { name: 'Remove annotation 1' }));
    expect(within(form).getByRole('button', { name: 'Add annotation' })).toBeEnabled();
  });

  it('#1477 — a padded annotation is flagged when its row is left, before any Save', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText(/No connections yet/i);
    await openNewConnection(user);
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.click(within(form).getByRole('button', { name: 'Add annotation' }));
    await user.type(within(form).getByLabelText('Annotation 1'), ' prod');
    await user.tab();
    expect(within(form).getByLabelText('Annotation 1')).toHaveAttribute('aria-invalid', 'true');
    expect(within(form).getByText(/cannot start or end with a space/)).toBeInTheDocument();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('sends a rotated secret when one is typed on edit', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ name: 'Rotatable' })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Rotatable');

    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    await user.type(within(form).getByLabelText('Secret'), 'sk-new');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const [, body] = updateMock.mock.calls[0]!;
    expect(body.secret).toBe('sk-new');
  });

  it('threads an AbortSignal into EVERY load, the post-mutation refresh included', async () => {
    // Both load paths share the mount controller (#1062), so a refresh left in
    // flight when the operator navigates away is abortable too — it is not only
    // the initial load that is.
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ name: 'Doomed' })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Doomed');
    expect(listMock).toHaveBeenCalledWith(expect.any(AbortSignal));

    await chooseRowAction(user, 'Doomed', 'Delete');
    await answerConfirm(user, 'accept');
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    expect(listMock.mock.calls[1]![0]).toEqual(expect.any(AbortSignal));
  });

  it('deletes a connection after confirmation', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ name: 'Doomed' })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Doomed');

    await chooseRowAction(user, 'Doomed', 'Delete');
    await answerConfirm(user, 'accept');
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('conn_1'));
  });

  it('closes the drawer when the connection it is editing is deleted', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ name: 'Doomed' })]);
    renderWithRouter(<ConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: 'Edit Doomed' }));
    expect(screen.getByRole('form', { name: 'Connection form' })).toBeInTheDocument();
    listMock.mockResolvedValue([]);
    await chooseRowAction(user, 'Doomed', 'Delete');
    await answerConfirm(user, 'accept');
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Connection form' })).toBeNull());
    // #1438 item 4 (#1470) — the deleted row's opener and ⋯ are gone, so focus
    // goes to the page's create control rather than to <body>.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'New connection' })).toHaveFocus(),
    );
  });

  it('does not delete when confirmation is cancelled', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ name: 'Safe' })]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Safe');

    await chooseRowAction(user, 'Safe', 'Delete');
    await answerConfirm(user, 'cancel');
    expect(deleteMock).not.toHaveBeenCalled();
  });

  /**
   * #960 — the affordance, per row. The correctness half (two starts in one
   * tick) is proved once in `hooks/useBusyAction.test.ts`. Since #1397 Export
   * is an item in the row's ⋯ menu.
   */
  it('disables Export for THAT connection while its export is in flight', async () => {
    const user = userEvent.setup();
    const gate = deferred<string>();
    exportMock.mockReturnValue(gate.promise);
    listMock.mockResolvedValue([
      conn({ id: 'conn_9', name: 'My Claude' }),
      conn({ id: 'conn_10', name: 'Other key' }),
    ]);
    renderWithRouter(<ConnectionsPage />);

    await screen.findByText('My Claude');
    await chooseRowAction(user, 'My Claude', 'Export');
    expect(exportMock).toHaveBeenCalledTimes(1);

    // In flight it reads disabled, and choosing it anyway starts nothing. The
    // other row's is unaffected.
    const busy = await chooseRowAction(user, 'My Claude', 'Export');
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    await user.click(busy);
    await closeRowMenu(user);
    expect(exportMock).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Actions for Other key' }));
    expect(await screen.findByRole('menuitem', { name: 'Export' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await closeRowMenu(user);

    gate.resolve('{"kind":"connection"}');
    await user.click(screen.getByRole('button', { name: 'Actions for My Claude' }));
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: 'Export' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );
    await closeRowMenu(user);
  });

  // #959 — the export half. The server has carried
  // `GET /api/connections/:id/export` since P1c with no web caller.
  it('exports a connection as the server bytes, under a name carrying its id', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ id: 'conn_9', name: 'My Claude' })]);
    exportMock.mockResolvedValue('{"kind":"connection","canonical":true}');
    renderWithRouter(<ConnectionsPage />);

    await chooseRowAction(user, 'My Claude', 'Export');

    expect(exportMock).toHaveBeenCalledWith('conn_9');
    // The bytes go to disk UNCHANGED — an export body is canonical JSON, and
    // re-serializing it here would make this page a second authority on it.
    expect(downloadMock).toHaveBeenCalledWith(
      'connection-my-claude-conn_9.json',
      '{"kind":"connection","canonical":true}',
    );
  });

  it('reports a failed export instead of writing an error body to disk', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([conn({ name: 'My Claude' })]);
    exportMock.mockRejectedValue(new Error('connection not found'));
    renderWithRouter(<ConnectionsPage />);

    await chooseRowAction(user, 'My Claude', 'Export');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Could not export .*My Claude.*connection not found/,
    );
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('offers the import surface, and refreshes the list when one lands here', async () => {
    const user = userEvent.setup();
    listMock.mockResolvedValue([]);
    renderWithRouter(<ConnectionsPage />);

    const picker = await screen.findByLabelText('Export file');
    // A connection envelope arriving on the connections list must repopulate
    // it — an imported row that only appears after a manual reload reads as an
    // import that did nothing.
    listMock.mockResolvedValue([conn({ name: 'Imported Claude' })]);
    importMock.mockResolvedValue({
      kind: 'connection',
      connection: conn({ id: 'conn_new', name: 'Imported Claude' }),
      // The honesty surface: an export never carries a secret, so the operator
      // is told the connection cannot call anything yet.
      attention: [{ type: 'requiresSecret' }],
    });

    await user.upload(
      picker,
      new File(['{"kind":"connection"}'], 'connection.json', { type: 'application/json' }),
    );

    await waitFor(() => expect(importMock).toHaveBeenCalled());
    // The ROW, not the panel's own sentence — both name the connection, so this
    // asks for the one only a refreshed list can produce.
    expect(
      await screen.findByRole('button', { name: 'Actions for Imported Claude' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/needs its secret/);
  });

  /**
   * #1191 — "Test connection". The routing rule is the load-bearing part: an
   * unsaved form has no stored secret to fall back on, an edited one does, and
   * sending an edit down the draft path would report a confident credential
   * failure for every connection that keeps its secret blank.
   */
  describe('Test connection', () => {
    it('probes an UNSAVED form through the draft endpoint', async () => {
      const user = userEvent.setup();
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText(/No connections yet/i);

      await openNewConnection(user);
      await user.type(screen.getByLabelText('Name'), 'New fs');
      await user.selectOptions(screen.getByLabelText('Kind'), 'fs');
      await user.type(screen.getByLabelText(/^Allowed folders/), '/srv/data');

      testDraftMock.mockResolvedValue({ ok: true, probed: 'liveness' });
      await user.click(screen.getByRole('button', { name: 'Test connection' }));

      await waitFor(() =>
        expect(testDraftMock).toHaveBeenCalledWith({
          kind: 'fs',
          config: { roots: ['/srv/data'] },
        }),
      );
      expect(testSavedMock).not.toHaveBeenCalled();
      expect(await screen.findByRole('status')).toHaveTextContent('Connected.');
    });

    it('probes an EDITED connection through the saved endpoint, secret omitted', async () => {
      // The blank secret box means "keep the stored one", so the body must NOT
      // carry a secret — the server resolving the stored ciphertext is the
      // whole reason this path exists.
      const user = userEvent.setup();
      listMock.mockResolvedValue([conn({ name: 'Claude', kind: 'anthropic_api' })]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Claude');

      await user.click(screen.getByRole('button', { name: ROW_EDIT }));
      testSavedMock.mockResolvedValue({ ok: true, probed: 'liveness' });
      await user.click(screen.getByRole('button', { name: 'Test connection' }));

      await waitFor(() =>
        expect(testSavedMock).toHaveBeenCalledWith('conn_1', {
          config: { model: 'claude-opus-4-8' },
        }),
      );
      expect(testDraftMock).not.toHaveBeenCalled();
    });

    it('sends a TYPED secret with an edit, rather than the stored one', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([conn({ name: 'Claude', kind: 'anthropic_api' })]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Claude');

      await user.click(screen.getByRole('button', { name: ROW_EDIT }));
      await user.type(screen.getByLabelText('Secret'), 'sk-new');
      testSavedMock.mockResolvedValue({ ok: true, probed: 'liveness' });
      await user.click(screen.getByRole('button', { name: 'Test connection' }));

      await waitFor(() =>
        expect(testSavedMock).toHaveBeenCalledWith('conn_1', {
          config: { model: 'claude-opus-4-8' },
          secret: 'sk-new',
        }),
      );
    });

    it('says a config-only probe reached nothing, rather than claiming it works', async () => {
      const user = userEvent.setup();
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText(/No connections yet/i);

      await openNewConnection(user);
      await user.selectOptions(screen.getByLabelText('Kind'), 'agent_cli');

      testDraftMock.mockResolvedValue({ ok: true, probed: 'config' });
      await user.click(screen.getByRole('button', { name: 'Test connection' }));

      const status = await screen.findByRole('status');
      expect(status).toHaveTextContent(/not contacted until it runs/);
      expect(status).not.toHaveTextContent('Connected.');
    });

    it('shows the adapter’s refusal sentence', async () => {
      const user = userEvent.setup();
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText(/No connections yet/i);

      await openNewConnection(user);
      await user.selectOptions(screen.getByLabelText('Kind'), 'fs');
      await user.type(screen.getByLabelText(/^Allowed folders/), '/srv/data');

      testDraftMock.mockResolvedValue({ ok: false, error: 'root not accessible: /srv/data' });
      await user.click(screen.getByRole('button', { name: 'Test connection' }));

      expect(await screen.findByRole('status')).toHaveTextContent('root not accessible: /srv/data');
    });

    it('drops a verdict once the draft it was taken against has changed', async () => {
      // A green result about a host the operator has since edited is a lie with
      // a timestamp. It must stop rendering, not linger.
      const user = userEvent.setup();
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText(/No connections yet/i);

      await openNewConnection(user);
      await user.selectOptions(screen.getByLabelText('Kind'), 'fs');
      await user.type(screen.getByLabelText(/^Allowed folders/), '/srv/data');

      testDraftMock.mockResolvedValue({ ok: true, probed: 'liveness' });
      await user.click(screen.getByRole('button', { name: 'Test connection' }));
      expect(await screen.findByRole('status')).toHaveTextContent('Connected.');

      await user.type(screen.getByLabelText(/^Allowed folders/), '-elsewhere');
      await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    });

    it('does not carry a verdict across to a DIFFERENT connection', async () => {
      // The table stays interactive while the form is open, so "Edit" on
      // another row swaps the form in place. Two connections with identical
      // non-secret config (a staging/prod pair, or an export/import clone)
      // produce an identical draft, so a draft-only signature would happily
      // show the first one's "Connected." for a second that was never probed.
      const user = userEvent.setup();
      listMock.mockResolvedValue([
        conn({ id: 'conn_a', name: 'Staging', config: { model: 'claude-opus-4-8' } }),
        conn({ id: 'conn_b', name: 'Prod', config: { model: 'claude-opus-4-8' } }),
      ]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Staging');

      const rows = screen.getAllByRole('button', { name: ROW_EDIT });
      await user.click(rows[0]!);
      testSavedMock.mockResolvedValue({ ok: true, probed: 'liveness' });
      await user.click(screen.getByRole('button', { name: 'Test connection' }));
      expect(await screen.findByRole('status')).toHaveTextContent('Connected.');

      // Switch to the OTHER connection without closing the form.
      await user.click(screen.getAllByRole('button', { name: ROW_EDIT })[1]!);
      await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    });

    it('does not carry a verdict into a SECOND new-connection form', async () => {
      // "New connection" can be pressed with a new-connection form already
      // open. `form.id` is `null` both times and `blankForm(kind)` is
      // byte-identical, so the draft SIGNATURE matches: only a remount keeps the
      // first draft's "Connected." off a form nothing has tested. Since #1477 the
      // kind gallery sits between the two forms, which unmounts the first; the
      // open COUNTER key still covers Edit → Edit, tested separately. The draft
      // is left PRISTINE, the one case where the signature cannot tell.
      const user = userEvent.setup();
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText(/No connections yet/i);

      await openNewConnection(user);
      testDraftMock.mockResolvedValue({ ok: true, probed: 'liveness' });
      await user.click(screen.getByRole('button', { name: 'Test connection' }));
      expect(await screen.findByRole('status')).toHaveTextContent('Connected.');

      // Start over. The new form is blank and untested — it must say nothing.
      await openNewConnection(user);
      await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    });

    it('never SAVES when testing', async () => {
      const user = userEvent.setup();
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText(/No connections yet/i);

      await openNewConnection(user);
      await user.type(screen.getByLabelText('Name'), 'Prod');
      await user.selectOptions(screen.getByLabelText('Kind'), 'fs');
      await user.type(screen.getByLabelText(/^Allowed folders/), '/srv/data');

      testDraftMock.mockResolvedValue({ ok: true, probed: 'liveness' });
      await user.click(screen.getByRole('button', { name: 'Test connection' }));

      await waitFor(() => expect(testDraftMock).toHaveBeenCalled());
      expect(createMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
    });
  });
  describe('#1174 an edit says what it would strand', () => {
    const store = conn({ id: 'conn_store', name: 'Local store', kind: 'sqlite', config: {} });

    function ds(name: string, kind: Dataset['kind'], connectionId: string): Dataset {
      return {
        id: `ds_${name}`,
        resourceId: `res_${name}`,
        ownerId: 'local',
        name,
        kind,
        connectionId,
        config: {},
        columns: [],
        parameters: [],
        createdAt: 1,
        updatedAt: 1,
      };
    }

    async function openEdit() {
      const user = userEvent.setup();
      listMock.mockResolvedValue([store]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Local store');
      await user.click(screen.getByRole('button', { name: ROW_EDIT }));
      return { user, form: screen.getByRole('form', { name: 'Connection form' }) };
    }

    it('names the datasets a kind change would strand, before any save', async () => {
      listDatasetsMock.mockResolvedValue([
        ds('orders', 'table', 'conn_store'),
        ds('customers', 'table', 'conn_store'),
      ]);
      const { user, form } = await openEdit();
      await waitFor(() => expect(listDatasetsMock).toHaveBeenCalled());

      await user.selectOptions(within(form).getByLabelText('Kind'), 'http');

      const note = await within(form).findByText(/strands 2 datasets that read it/);
      expect(note).toHaveTextContent('orders, customers');
      // ADVISORY, never a gate — #1145/#1158's polarity, restated here so a
      // future change that disables Save has to delete this line to do it.
      expect(within(form).getByRole('button', { name: 'Save changes' })).toBeEnabled();
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('stays silent while the kind has not moved', async () => {
      listDatasetsMock.mockResolvedValue([ds('orders', 'table', 'conn_store')]);
      const { form } = await openEdit();
      await waitFor(() => expect(listDatasetsMock).toHaveBeenCalled());
      expect(within(form).queryByText(/strands/)).not.toBeInTheDocument();
    });

    it('says nothing about a dataset the change REPAIRS', async () => {
      // `delimited` lives on `fs`, so it disagrees with this sqlite store today
      // and AGREES after the change. Warning here would fire on the fix.
      listDatasetsMock.mockResolvedValue([ds('feed', 'delimited', 'conn_store')]);
      const { user, form } = await openEdit();
      await waitFor(() => expect(listDatasetsMock).toHaveBeenCalled());

      await user.selectOptions(within(form).getByLabelText('Kind'), 'fs');
      expect(within(form).queryByText(/strands/)).not.toBeInTheDocument();
    });

    it('admits it could not check, rather than claiming nothing is stranded', async () => {
      // The failure this whole three-state shape exists for: a page that renders
      // a clean bill of health off a fetch that never answered.
      listDatasetsMock.mockRejectedValue(new Error('datasets offline'));
      const { user, form } = await openEdit();

      await user.selectOptions(within(form).getByLabelText('Kind'), 'http');

      expect(await within(form).findByText(/Could not check/)).toHaveTextContent(
        'datasets offline',
      );
      // And the advisory's failure is LOCAL — the connections list is not an
      // error banner because a diagnostic could not be computed.
      expect(screen.getByText('Local store')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('names the stranded datasets in the delete confirmation', async () => {
      const user = userEvent.setup();
      listDatasetsMock.mockResolvedValue([
        ds('orders', 'table', 'conn_store'),
        // A dataset on ANOTHER connection must not be counted.
        ds('elsewhere', 'table', 'conn_other'),
      ]);
      listMock.mockResolvedValue([store]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Local store');

      await chooseRowAction(user, 'Local store', 'Delete');

      const said = await answerConfirm(user, 'cancel');
      expect(said).toContain('1 dataset reads it');
      expect(said).toContain('orders');
      expect(said).not.toContain('elsewhere');
      // Declined — and the row is still there, which is what makes the confirm
      // a real gate on the operator's decision rather than a notice.
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it('raises ONE confirm for a double-clicked delete', async () => {
      // #1174 put a real round trip (the dataset read) in FRONT of the confirm,
      // and the dialog (#1397) does not block the main thread the way
      // `window.confirm` did, so nothing but the re-entrancy guard serializes
      // this handler. Without it the second click raises a second dialog for a
      // connection the first has already deleted, and accepting it 404s into an
      // error banner over an operation that in fact succeeded.
      const user = userEvent.setup();
      const held = deferred<Dataset[]>();
      listDatasetsMock.mockReturnValue(held.promise);
      listMock.mockResolvedValue([store]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Local store');

      // Both choices land while the dataset read is still in flight — the
      // window the guard exists to close.
      await chooseRowAction(user, 'Local store', 'Delete');
      await chooseRowAction(user, 'Local store', 'Delete');
      held.resolve([]);

      // Exactly one dialog, and the second click never started a second read.
      expect(await screen.findAllByRole('alertdialog')).toHaveLength(1);
      expect(listDatasetsMock).toHaveBeenCalledTimes(1);
      expect(dependentsMock).toHaveBeenCalledTimes(1);

      await answerConfirm(user, 'accept');
      await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(1));
      expect(deleteMock).toHaveBeenCalledWith('conn_store');
      // Nothing queued behind the first dialog: no second one opened after it.
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });

    it("does not let one row's delete swallow ANOTHER row's click", async () => {
      // The guard is against a double-click on ONE connection; it must not
      // serialize the page. A page-wide flag makes a click on a second row
      // while the first row's dataset read is in flight a SILENT no-op — no
      // dialog, no error, nothing — which reads as a dead button.
      //
      // Under the dialog (#1397) the first row's own question then arrives
      // while the second row's is open, and `useConfirm` answers THAT one false
      // at once and leaves the open dialog in place — so the second row keeps
      // its question and the first row's delete is declined, never doubled.
      const user = userEvent.setup();
      const other = conn({ id: 'conn_other', name: 'Remote store', kind: 'sqlite', config: {} });
      const held = deferred<Dataset[]>();
      // First call hangs (the in-flight read); the second answers at once.
      listDatasetsMock.mockReturnValueOnce(held.promise).mockResolvedValue([]);
      listMock.mockResolvedValue([store, other]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Remote store');

      await chooseRowAction(user, 'Local store', 'Delete');
      await chooseRowAction(user, 'Remote store', 'Delete');

      // The second row got its own question while the first was still reading.
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('Remote store');
      expect(listDatasetsMock).toHaveBeenCalledTimes(2);

      // The first row's read now lands; its confirm is refused (a dialog is
      // already open) and must not replace or duplicate the open one.
      await act(async () => {
        held.resolve([]);
        await held.promise;
      });
      expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
      expect(screen.getByRole('alertdialog')).toHaveTextContent('Remote store');
      expect(deleteMock).not.toHaveBeenCalled();

      const said = await answerConfirm(user, 'accept');
      expect(said).toContain('Remote store');
      await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(1));
      expect(deleteMock).toHaveBeenCalledWith('conn_other');
    });

    it('warns the delete check failed rather than asking the bare question', async () => {
      const user = userEvent.setup();
      listDatasetsMock.mockRejectedValue(new Error('datasets offline'));
      listMock.mockResolvedValue([store]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Local store');

      await chooseRowAction(user, 'Local store', 'Delete');

      expect(await answerConfirm(user, 'accept')).toContain('Could not check');
      // A diagnostic that could not be computed must not BLOCK the delete —
      // advisory in both directions.
      await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('conn_store'));
    });

    it('keeps Delete disabled until the connection name is typed, when a dataset depends on it', async () => {
      const user = userEvent.setup();
      listDatasetsMock.mockResolvedValue([ds('orders', 'table', 'conn_store')]);
      listMock.mockResolvedValue([store]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Local store');

      await chooseRowAction(user, 'Local store', 'Delete');

      const dialog = await screen.findByRole('alertdialog');
      const action = within(dialog).getByRole('button', { name: 'Delete' });
      expect(action).toBeDisabled();

      // A near miss does not unlock it — the whole name, exactly.
      const box = within(dialog).getByLabelText(typedNameLabel('Local store'));
      expect(box).toBeInTheDocument();
      setConfirmName('Local store', 'Local stor');
      expect(action).toBeDisabled();
      expect(deleteMock).not.toHaveBeenCalled();

      setConfirmName('Local store', 'Local store');
      expect(action).toBeEnabled();

      await answerConfirm(user, 'accept');
      await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('conn_store'));
    });

    /* #1466 — every kind of dependant the message names asks for the name on
       its own, not only a dataset: a bound trigger, a trigger whose dynamic
       reference can resolve to it, a node naming it, and a node whose dynamic
       reference can. */
    const NODE = {
      pipelineId: 'p1',
      pipelineName: 'etl',
      versionId: 'v1',
      version: 1,
      nodeId: 'load',
      nodeType: 'copy',
    };
    it.each([
      ['a trigger', { triggers: [{ id: 't1', name: 'nightly' }] }],
      ['a dynamic trigger', { dynamic: [{ id: 't2', name: 'hourly', nodeIds: ['load'] }] }],
      ['a node', { nodes: [{ ...NODE, acceptedKinds: ['sqlite' as const] }] }],
      ['a dynamic node', { dynamicNodes: [NODE] }],
    ])('asks for the name when only %s depends on it', async (_label, dependants) => {
      const user = userEvent.setup();
      dependentsMock.mockResolvedValue({ ...NO_NODES, triggers: [], dynamic: [], ...dependants });
      listMock.mockResolvedValue([store]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Local store');

      await chooseRowAction(user, 'Local store', 'Delete');

      const dialog = await screen.findByRole('alertdialog');
      const action = within(dialog).getByRole('button', { name: 'Delete' });
      expect(within(dialog).getByLabelText(typedNameLabel('Local store'))).toBeInTheDocument();
      expect(action).toBeDisabled();
      setConfirmName('Local store', 'Local store');
      expect(action).toBeEnabled();
      await answerConfirm(user, 'cancel');
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it('does not ask for the name when every check FAILED, but still names the failure', async () => {
      // Advisory polarity (#1145/#1158): an outage adds no friction. Nothing is
      // KNOWN to depend on the connection, so the plain question is asked.
      const user = userEvent.setup();
      listDatasetsMock.mockRejectedValue(new Error('datasets offline'));
      dependentsMock.mockRejectedValue(new Error('dependents offline'));
      listMock.mockResolvedValue([store]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Local store');

      await chooseRowAction(user, 'Local store', 'Delete');

      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('Could not check');
      expect(dialog).toHaveTextContent('datasets offline');
      expect(
        within(dialog).queryByLabelText(new RegExp(TYPED_NAME_SUFFIX)),
      ).not.toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeEnabled();

      await answerConfirm(user, 'accept');
      await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('conn_store'));
    });

    it('asks the plain question, with no name to type, when nothing depends on it', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([store]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Local store');

      await chooseRowAction(user, 'Local store', 'Delete');

      const dialog = await screen.findByRole('alertdialog');
      expect(
        within(dialog).queryByLabelText(new RegExp(TYPED_NAME_SUFFIX)),
      ).not.toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeEnabled();

      await answerConfirm(user, 'accept');
      await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('conn_store'));
    });
  });
});

describe('#1211 — the enabled triggers a connection edit switches off', () => {
  // `ollama` is credential-less ⟹ `not_required` ⟹ READY. Changing it to a
  // secret-requiring kind with no secret is the one PATCH transition the
  // server's reverse gate fires on.
  const ready = conn({ id: 'conn_1', name: 'Local', kind: 'ollama', secretStatus: 'not_required' });

  async function openEdit(row: ConnectionPublic = ready) {
    const user = userEvent.setup();
    listMock.mockResolvedValue([row]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText(row.name);
    await user.click(screen.getByRole('button', { name: ROW_EDIT }));
    return { user, form: screen.getByRole('form', { name: 'Connection form' }) };
  }

  it('names them before any save, and does not gate Save on them', async () => {
    dependentsMock.mockResolvedValue({
      ...NO_NODES,
      triggers: [{ id: 't1', name: 'nightly' }],
      dynamic: [],
    });
    const { user, form } = await openEdit();
    await waitFor(() => expect(dependentsMock).toHaveBeenCalledWith('conn_1', expect.anything()));

    await user.selectOptions(within(form).getByLabelText('Kind'), 'anthropic_api');

    const note = await within(form).findByText(/switches off 1 enabled trigger/);
    expect(note).toHaveTextContent('nightly');
    // The disable is not undone by supplying the secret later — the sentence
    // has to say so, which is why it names them rather than counting them.
    expect(note).toHaveTextContent(/re-enable/i);
    // ADVISORY, never a gate — the server accepts this write.
    expect(within(form).getByRole('button', { name: 'Save changes' })).toBeEnabled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('stays silent when the SAME edit supplies the secret — nothing gets disabled', async () => {
    dependentsMock.mockResolvedValue({
      ...NO_NODES,
      triggers: [{ id: 't1', name: 'nightly' }],
      dynamic: [],
    });
    const { user, form } = await openEdit();
    await waitFor(() => expect(dependentsMock).toHaveBeenCalled());

    await user.selectOptions(within(form).getByLabelText('Kind'), 'anthropic_api');
    expect(await within(form).findByText(/switches off/)).toBeInTheDocument();

    await user.type(within(form).getByLabelText('Secret'), 'sk-abc');
    await waitFor(() => expect(within(form).queryByText(/switches off/)).not.toBeInTheDocument());
  });

  it('never renders "none" from a read that FAILED', async () => {
    dependentsMock.mockRejectedValue(new Error('offline'));
    const { user, form } = await openEdit();
    await waitFor(() => expect(dependentsMock).toHaveBeenCalled());

    await user.selectOptions(within(form).getByLabelText('Kind'), 'anthropic_api');
    expect(
      await within(form).findByText(/Could not check which enabled triggers/),
    ).toHaveTextContent('offline');
    // A failed advisory is not a failure of the page.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('speaks about a ${}-dynamic dependency rather than reading it as silence', async () => {
    dependentsMock.mockResolvedValue({
      ...NO_NODES,
      triggers: [],
      dynamic: [{ id: 't2', name: 'router', nodeIds: ['n1'] }],
    });
    const { user, form } = await openEdit();
    await waitFor(() => expect(dependentsMock).toHaveBeenCalled());

    await user.selectOptions(within(form).getByLabelText('Kind'), 'anthropic_api');
    expect(await within(form).findByText(/router/)).toHaveTextContent(/only a run can say/);
  });

  /* #1252 — the kind change that disables NOTHING: ollama → agent_cli stays
     ready, so the trigger note is rightly silent, and a node that cannot use
     the new kind is what has to be said. */
  it('names the pipeline node a still-ready kind change breaks, with no trigger note', async () => {
    dependentsMock.mockResolvedValue({
      triggers: [{ id: 't1', name: 'nightly' }],
      dynamic: [],
      nodes: [
        {
          pipelineId: 'p1',
          pipelineName: 'etl',
          versionId: 'v1',
          version: 1,
          nodeId: 'summarise',
          nodeType: 'llm_call',
          acceptedKinds: ['ollama', 'openai_api'],
        },
      ],
      dynamicNodes: [],
    });
    const { user, form } = await openEdit();
    await waitFor(() => expect(dependentsMock).toHaveBeenCalled());

    await user.selectOptions(within(form).getByLabelText('Kind'), 'openai_api');
    await waitFor(() => expect(within(form).queryByText(/Still checking/)).not.toBeInTheDocument());
    expect(within(form).queryByText(/breaks/)).not.toBeInTheDocument();

    await user.selectOptions(within(form).getByLabelText('Kind'), 'agent_cli');
    const note = await within(form).findByText(/Saving this breaks 1 pipeline node/);
    expect(note).toHaveTextContent('etl › summarise');
    expect(note).toHaveTextContent(/stay enabled/);
    expect(within(form).queryByText(/switches off/)).not.toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });

  it('names the pipeline nodes in the DELETE confirm', async () => {
    dependentsMock.mockResolvedValue({
      triggers: [],
      dynamic: [],
      nodes: [
        {
          pipelineId: 'p1',
          pipelineName: 'etl',
          versionId: 'v1',
          version: 1,
          nodeId: 'summarise',
          nodeType: 'llm_call',
          acceptedKinds: ['ollama'],
        },
      ],
      dynamicNodes: [],
    });
    const user = userEvent.setup();
    listMock.mockResolvedValue([ready]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Local');

    await chooseRowAction(user, 'Local', 'Delete');
    const message = await answerConfirm(user, 'cancel');
    expect(message).toContain('Delete connection "Local"?');
    expect(message).toContain('1 pipeline node (etl › summarise) uses it');
  });

  it('names them in the DELETE confirm, alongside the datasets it strands', async () => {
    dependentsMock.mockResolvedValue({
      ...NO_NODES,
      triggers: [{ id: 't1', name: 'nightly' }],
      dynamic: [],
    });
    const user = userEvent.setup();
    listMock.mockResolvedValue([ready]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Local');

    await chooseRowAction(user, 'Local', 'Delete');
    const message = await answerConfirm(user, 'cancel');
    expect(message).toContain('Delete connection "Local"?');
    expect(message).toContain('1 enabled trigger (nightly)');
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('a datasets outage does not erase the trigger answer, or the other way round', async () => {
    // The two reads are independent; `allSettled` is what keeps one failure
    // from silencing the advisory that DID succeed.
    listDatasetsMock.mockRejectedValue(new Error('datasets down'));
    dependentsMock.mockResolvedValue({
      ...NO_NODES,
      triggers: [{ id: 't1', name: 'nightly' }],
      dynamic: [],
    });
    const user = userEvent.setup();
    listMock.mockResolvedValue([ready]);
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText('Local');

    await chooseRowAction(user, 'Local', 'Delete');
    const message = await answerConfirm(user, 'cancel');
    expect(message).toContain('datasets down');
    expect(message).toContain('1 enabled trigger (nightly)');
  });

  describe('the override allowlist (#1305)', () => {
    const allowlist = () =>
      within(screen.getByRole('form', { name: 'Connection form' })).getByRole('group', {
        name: 'Overridable per node',
      });

    it('leaves a stored allowlist alone on a save that did not touch it', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([conn({ parameters: ['model'] })]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Claude');

      await user.click(screen.getByRole('button', { name: ROW_EDIT }));
      expect(within(allowlist()).getByLabelText('Overridable model')).toBeChecked();
      const form = screen.getByRole('form', { name: 'Connection form' });
      await user.clear(within(form).getByLabelText('Name'));
      await user.type(within(form).getByLabelText('Name'), 'Claude v2');
      await user.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
      const [, body] = updateMock.mock.calls[0]!;
      // ABSENT, not the seeded copy: an explicit list replaces the stored one,
      // and a rename is not a statement about the allowlist.
      expect(Object.keys(body)).not.toContain('parameters');
    });

    it('sends the ticked keys, and an explicit [] when every key is unticked', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([conn({ parameters: ['model'] })]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Claude');

      await user.click(screen.getByRole('button', { name: ROW_EDIT }));
      await user.click(within(allowlist()).getByLabelText('Overridable timeoutMs'));
      await user.click(screen.getByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
      expect(updateMock.mock.calls[0]![1].parameters).toEqual(['model', 'timeoutMs']);

      await user.click(screen.getByRole('button', { name: ROW_EDIT }));
      await user.click(within(allowlist()).getByLabelText('Overridable model'));
      await user.click(screen.getByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(2));
      expect(updateMock.mock.calls[1]![1].parameters).toEqual([]);
    });

    it('says a kind has nothing overridable instead of drawing an empty list', async () => {
      const user = userEvent.setup();
      listMock.mockResolvedValue([
        conn({ kind: 'sqlite', config: { roots: ['/data'], path: 'a.db' } }),
      ]);
      renderWithRouter(<ConnectionsPage />);
      await screen.findByText('Claude');

      await user.click(screen.getByRole('button', { name: ROW_EDIT }));
      await user.click(
        within(screen.getByRole('form', { name: 'Connection form' })).getByRole('button', {
          name: 'Advanced',
        }),
      );
      expect(allowlist()).toHaveTextContent(
        'SQLite connections have no settings a node can override.',
      );
      expect(within(allowlist()).queryAllByRole('checkbox')).toHaveLength(0);
    });
  });
});

describe('the connection form drawer (#1396)', () => {
  const drawerNamed = (name: string) => screen.getByRole('dialog', { name });
  const prompt = () => screen.queryByRole('alertdialog', { name: 'Unsaved changes' });

  it('opens beside the list, in sections, with the primary action last', async () => {
    listMock.mockResolvedValue([conn()]);
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await openNewConnection(user);

    const drawer = drawerNamed('New connection');
    // The list is still on screen beside it.
    expect(screen.getByRole('table')).toBeInTheDocument();
    for (const section of ['Basics', 'Connection', 'Authentication']) {
      expect(within(drawer).getByRole('group', { name: section })).toBeInTheDocument();
    }
    // Advanced holds rarely-touched settings, so a new form opens it closed.
    expect(within(drawer).getByRole('button', { name: 'Advanced' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    // Kinds are named for people, while the value stays the stored id.
    const kind = within(drawer).getByLabelText('Kind');
    expect(within(kind).getByRole('option', { name: 'Anthropic API' })).toHaveValue(
      'anthropic_api',
    );
    // A required field is marked; the Name input is focused on open.
    expect(within(drawer).getByLabelText('Name')).toHaveFocus();
    expect(within(drawer).getByLabelText('Name')).toBeRequired();
    const footer = drawer.querySelector('.form-drawer-footer')!;
    expect(
      within(footer as HTMLElement)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Cancel', 'Test connection', 'Create connection']);
  });

  it('closes a clean form on Escape without asking', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await openNewConnection(user);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('holds a dirty form at a prompt: Keep editing keeps it, Discard closes it', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await openNewConnection(user);
    await user.type(screen.getByLabelText('Name'), 'Draft');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(prompt()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Keep editing' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(prompt()).not.toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Draft');

    await user.keyboard('{Escape}');
    expect(prompt()).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('holds Edit on another row while the open form is dirty', async () => {
    listMock.mockResolvedValue([conn(), conn({ id: 'conn_2', name: 'Other' })]);
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: 'Edit Claude' }));
    await user.type(screen.getByLabelText('Name'), ' renamed');

    await user.click(screen.getByRole('button', { name: 'Edit Other' }));
    expect(prompt()).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Claude renamed');
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Other');
    expect(prompt()).not.toBeInTheDocument();
  });

  it('does not count switching to JSON as an edit', async () => {
    listMock.mockResolvedValue([conn()]);
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: 'Edit Claude' }));
    // The drafts change shape (mode, text), but what Save would write does not.
    await user.click(screen.getByRole('button', { name: 'Edit as JSON' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(prompt()).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('holds a route change while dirty, and lets it through on Discard', async () => {
    const user = userEvent.setup();
    const { router } = renderWithRouter(<ConnectionsPage />, '/manage/connections');
    await openNewConnection(user);
    await user.type(screen.getByLabelText('Name'), 'Draft');

    await act(() => router.navigate('/author'));
    expect(router.state.location.pathname).toBe('/manage/connections');
    expect(prompt()).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/author'));
  });

  it('arms the browser’s leave-page prompt only while the form is dirty', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await openNewConnection(user);
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    await user.type(screen.getByLabelText('Name'), 'Draft');
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });

  it('opens Advanced when the connection already uses it', async () => {
    listMock.mockResolvedValue([conn({ parameters: ['model'] })]);
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: 'Edit Claude' }));
    expect(
      within(drawerNamed('Edit connection')).getByRole('button', { name: 'Advanced' }),
    ).toHaveAttribute('aria-expanded', 'true');
  });

  it('shows a typed secret on request', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await openNewConnection(user);
    const secret = screen.getByLabelText('Secret');
    expect(secret).toHaveAttribute('type', 'password');
    await user.click(screen.getByRole('button', { name: 'Show secret' }));
    expect(secret).toHaveAttribute('type', 'text');
    await user.click(screen.getByRole('button', { name: 'Hide secret' }));
    expect(secret).toHaveAttribute('type', 'password');
  });

  it('marks the required basics', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await openNewConnection(user);
    const basics = screen.getByRole('group', { name: 'Basics' });
    expect(within(basics).getByLabelText('Kind')).toHaveAttribute('aria-required', 'true');
    expect(basics.querySelectorAll('.required-mark')).toHaveLength(2);
  });

  it('counts an edit in a JSON view the editor FORCED as an edit', async () => {
    // A stored value the fields cannot show puts the editor in JSON without
    // anyone asking — the form's own `jsonMode` flag stays false.
    listMock.mockResolvedValue([conn({ config: { timeoutMs: 'soon' } })]);
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: 'Edit Claude' }));
    const json = screen.getByLabelText('Config (JSON)');
    await user.clear(json);
    await user.type(json, '{{}');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(prompt()).toBeInTheDocument();
  });

  it('Escape at the prompt keeps editing', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await openNewConnection(user);
    await user.type(screen.getByLabelText('Name'), 'Draft');
    await user.keyboard('{Escape}');
    expect(prompt()).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(prompt()).not.toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Draft');
    expect(screen.getByLabelText('Name')).toHaveFocus();
  });

  it('Keep editing at a held route change stays on the page', async () => {
    const user = userEvent.setup();
    const { router } = renderWithRouter(<ConnectionsPage />, '/manage/connections');
    await openNewConnection(user);
    await user.type(screen.getByLabelText('Name'), 'Draft');
    await act(() => router.navigate('/author'));
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(router.state.location.pathname).toBe('/manage/connections');
    expect(prompt()).not.toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Draft');
  });

  it('a New held during a save that then succeeds carries on, with no prompt (#1438)', async () => {
    const save = deferred<ConnectionPublic>();
    createMock.mockReturnValue(save.promise);
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    const newButton = await screen.findByRole('button', { name: 'New connection' });
    await user.click(newButton);
    await user.click(screen.getByRole('button', { name: 'Anthropic API' }));
    await user.type(screen.getByLabelText('Name'), 'Saved');
    await user.click(screen.getByRole('button', { name: 'Create connection' }));
    await user.click(newButton);
    expect(prompt()).toBeInTheDocument();

    await act(async () => save.resolve(conn({ name: 'Saved' })));
    // The edits it held for are saved, so the operator's New is not dropped.
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: 'New connection' })).toBeInTheDocument(),
    );
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    expect(prompt()).not.toBeInTheDocument();
  });

  it('a save that lands after another form opened does not close that form', async () => {
    listMock.mockResolvedValue([conn(), conn({ id: 'conn_2', name: 'Other' })]);
    const save = deferred<ConnectionPublic>();
    updateMock.mockReturnValue(save.promise);
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: 'Edit Claude' }));
    await user.type(screen.getByLabelText('Name'), ' renamed');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await user.click(screen.getByRole('button', { name: 'Edit Other' }));
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Other');

    await act(async () => save.resolve(conn({ name: 'Claude renamed' })));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('dialog', { name: 'Edit connection' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Other');
  });

  it('returns focus to the row that opened the form, even through the prompt', async () => {
    listMock.mockResolvedValue([conn(), conn({ id: 'conn_2', name: 'Other' })]);
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: 'Edit Claude' }));
    await user.type(screen.getByLabelText('Name'), ' renamed');
    await user.click(screen.getByRole('button', { name: 'Edit Other' }));
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Other' })).toHaveFocus();
  });
});

/* #1396 OR5 slice 5 — inline validation: a field is checked when it is left
   after an edit, a refused Save lists every problem in the footer's one alert
   and takes focus to the first, and a server's per-field issues land beside
   their fields. */
describe('ConnectionsPage — inline validation (#1396)', () => {
  const timeoutLabel = 'Timeout (ms)';

  async function openNew() {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await screen.findByText(/No connections yet/i);
    await openNewConnection(user);
    return user;
  }

  it('checks a field when it is left after an edit, never one only tabbed past', async () => {
    const user = await openNew();
    const name = screen.getByLabelText('Name');
    expect(name).toHaveFocus();
    await user.tab();
    expect(name).toHaveAttribute('aria-invalid', 'false');

    await user.type(screen.getByLabelText(timeoutLabel), 'soon');
    await user.tab();
    expect(screen.getByLabelText(timeoutLabel)).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText(timeoutLabel)).toHaveAccessibleDescription(/^Must be a number/);
    // Before a Save, the footer's alert is not used for it.
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a refused Save lists every invalid field and focuses the first', async () => {
    const user = await openNew();
    await user.type(screen.getByLabelText(timeoutLabel), 'soon');
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    expect(createMock).not.toHaveBeenCalled();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Fix these 2 fields:');
    expect(within(alert).getByRole('button', { name: 'Name: Enter a name.' })).toBeVisible();
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveFocus());
    expect(screen.getByLabelText('Name')).toHaveAccessibleDescription('Enter a name.');

    await user.click(within(alert).getByRole('button', { name: 'Timeout (ms): must be a number' }));
    expect(screen.getByLabelText(timeoutLabel)).toHaveFocus();
  });

  it('a JSON draft that will not parse marks the JSON field', async () => {
    const user = await openNew();
    await user.type(screen.getByLabelText('Name'), 'Broken');
    await user.click(screen.getByRole('button', { name: 'Edit as JSON' }));
    const config = screen.getByLabelText('Config (JSON)');
    await user.clear(config);
    await user.type(config, 'not json');
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    expect(screen.getByRole('alert')).toHaveTextContent(/Config \(JSON\): Invalid config JSON/);
    await waitFor(() => expect(config).toHaveFocus());
    expect(config).toHaveAttribute('aria-invalid', 'true');
  });

  it("puts a server's per-field issues beside their fields, and words the rest", async () => {
    createMock.mockRejectedValue(
      new ApiError(400, 'unused', {
        error: 'validation_error',
        issues: [
          { path: 'config.timeoutMs', message: 'too large' },
          { path: 'parameters', message: 'unknown key' },
        ],
      }),
    );
    const user = await openNew();
    await user.type(screen.getByLabelText('Name'), 'Prod');
    await user.type(screen.getByLabelText(timeoutLabel), '99');
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('parameters: unknown key');
    expect(within(alert).getByRole('button', { name: 'Timeout (ms): too large' })).toBeVisible();
    await waitFor(() => expect(screen.getByLabelText(timeoutLabel)).toHaveFocus());
    expect(screen.getByLabelText(timeoutLabel)).toHaveAccessibleDescription(/^Too large/);
  });

  it('Test connection checks the config only: a missing name is not its business', async () => {
    const user = await openNew();
    await user.type(screen.getByLabelText(timeoutLabel), 'soon');
    await user.click(screen.getByRole('button', { name: 'Test connection' }));

    expect(testDraftMock).not.toHaveBeenCalled();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Timeout (ms): must be a number');
    expect(alert).not.toHaveTextContent('Name');
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'false');
  });
});

describe('#1477 New connection opens the kind gallery first', () => {
  const prompt = () => screen.queryByRole('alertdialog', { name: 'Unsaved changes' });

  it('shows the gallery, not a form; picking a kind opens that kind’s form with Name focused', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: 'New connection' }));

    const gallery = screen.getByRole('dialog', { name: 'New connection' });
    expect(screen.queryByRole('form', { name: 'Connection form' })).not.toBeInTheDocument();
    expect(within(gallery).getByRole('textbox', { name: 'Search connection kinds' })).toHaveFocus();

    await user.click(within(gallery).getByRole('button', { name: 'SQLite' }));
    const form = screen.getByRole('form', { name: 'Connection form' });
    expect(within(form).getByLabelText('Kind')).toHaveValue('sqlite');
    expect(within(form).getByLabelText('Name')).toHaveFocus();
    // A form that opened for the picked kind is clean: closing it asks nothing.
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(prompt()).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('#1399 OR8 — Home’s “New connection” (?do=new) opens the gallery on arrival', async () => {
    renderWithRouter(<ConnectionsPage />, `/manage/connections?${QUICK_ACTION_PARAM}=new`);
    expect(await screen.findByRole('dialog', { name: 'New connection' })).toBeInTheDocument();
  });

  it('shows a kind turned off in Integrations as disabled, with the reason (#1418)', async () => {
    vi.mocked(integrationsApi.getIntegrationChoices).mockResolvedValue({
      overrides: {},
      disabled: { connection_kinds: ['sqlite'] },
    });
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await waitFor(() => expect(integrationsApi.getIntegrationChoices).toHaveBeenCalled());
    await act(async () => {});
    await user.click(await screen.findByRole('button', { name: 'New connection' }));

    const gallery = screen.getByRole('dialog', { name: 'New connection' });
    const sqlite = within(gallery).getByRole('button', { name: 'SQLite' });
    expect(sqlite).toHaveAttribute('aria-disabled', 'true');
    expect(sqlite).toHaveAccessibleDescription(/Turned off in Integrations/);
    await user.click(sqlite);
    expect(screen.queryByRole('form', { name: 'Connection form' })).not.toBeInTheDocument();
    expect(within(gallery).getByRole('button', { name: 'PostgreSQL' })).not.toHaveAttribute(
      'aria-disabled',
    );
  });

  it('closes on Escape and hands focus back to New connection', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    const newButton = await screen.findByRole('button', { name: 'New connection' });
    await user.click(newButton);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(newButton).toHaveFocus();
  });

  it('a second press of New starts a fresh gallery: empty search, focus in it', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: 'New connection' }));
    await user.type(screen.getByRole('textbox', { name: 'Search connection kinds' }), 'post');
    await user.click(screen.getByRole('button', { name: 'New connection' }));
    const search = screen.getByRole('textbox', { name: 'Search connection kinds' });
    expect(search).toHaveValue('');
    expect(search).toHaveFocus();
  });

  it('asks before replacing a dirty form; Keep keeps it, Discard opens the gallery', async () => {
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await openNewConnection(user, 'File system');
    await user.type(screen.getByLabelText('Name'), 'Half typed');

    await user.click(screen.getByRole('button', { name: 'New connection' }));
    expect(prompt()).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Half typed');

    await user.click(screen.getByRole('button', { name: 'New connection' }));
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('form', { name: 'Connection form' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'PostgreSQL' })).toBeInTheDocument();
  });

  it('Edit on a row replaces the gallery, and closing that form does not bring it back', async () => {
    listMock.mockResolvedValue([conn()]);
    const user = userEvent.setup();
    renderWithRouter(<ConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: 'New connection' }));
    await user.click(screen.getByRole('button', { name: 'Edit Claude' }));
    expect(screen.getByRole('dialog', { name: 'Edit connection' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
