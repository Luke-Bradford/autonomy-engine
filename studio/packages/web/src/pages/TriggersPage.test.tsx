import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expectAccessibleNameContainsText } from '../testing/accessibleName';
import { renderWithDataRouter } from '../testing/renderWithRouter';
import { chooseRowAction, closeRowMenu } from '../testing/rowActions';
import { answerConfirm } from '../testing/confirmDialog';
import userEvent from '@testing-library/user-event';
import { FIELD } from '../testing/fieldQuery';
import type {
  ConnectionPublic,
  Pipeline,
  PipelineVersion,
  TriggerPublic,
  WorkspaceGitStatus,
} from '@autonomy-studio/shared';
import { TriggersPage } from './TriggersPage';
import * as triggersApi from '../api/triggers';
import * as pipelinesApi from '../api/pipelines';
import * as workspaceGitApi from '../api/workspaceGit';
import * as runsApi from '../api/runs';
import * as downloadApi from '../api/download';
import * as portabilityApi from '../api/portability';
import * as connectionsApi from '../api/connections';
import { ROUTES } from '../routes';
import { uiStore } from '../stores/uiStore';
import { ApiError } from '../api/client';

// Mock only the network layers; keep TriggerWriteSchema real so the form's
// client-side validation is exercised exactly as it ships.
// #1206 — the app shell loads its build identity and update status on EVERY
// mount, so any suite that renders it makes two network attempts unless they are
// stubbed. Shared rather than hand-rolled here: this is the fourth file to need
// the same pair, which is the pattern the guard in `vitest.setup.ts` exists to
// stop repeating.
vi.mock('../api/version', async () =>
  (await import('../testing/apiModuleMocks')).versionModuleMock(),
);

vi.mock('../api/triggers', async (importActual) => {
  const actual = await importActual<typeof import('../api/triggers')>();
  return {
    ...actual,
    listTriggers: vi.fn(),
    createTrigger: vi.fn(),
    updateTrigger: vi.fn(),
    deleteTrigger: vi.fn(),
    fireTrigger: vi.fn(),
    provisionWebhookSecret: vi.fn(),
  };
});
vi.mock('../api/pipelines', () => ({
  // The page loads its binding options through `listAllPipelineVersions`, which
  // is shared with the canvas's call-node target picker (#425). It is mocked
  // DIRECTLY rather than composed from the two primitives below, because the
  // real one calls them through module-internal references that `vi.mock` does
  // not intercept — a composed stub would reach the network.
  listAllPipelineVersions: vi.fn(),
  listPipelines: vi.fn(),
  listPipelineVersions: vi.fn(),
  // #981 — reached through `readPublishState` when a bind-to-active pipeline is
  // selected. This factory has no `importActual` spread, so an export missing
  // here throws the moment the page touches it.
  getActivePipelineVersion: vi.fn(),
}));
// #981 — the other half of the publish pair. `null` = no repo connected, which
// is the DB-only default every pre-existing test runs under.
vi.mock('../api/workspaceGit', () => ({ getWorkspaceGit: vi.fn() }));
// The navigation case below lands on the run detail page, which fetches the run
// and opens a WebSocket; stub both so only the routing is under test.
vi.mock('../api/runs', async (importActual) => ({
  ...(await importActual<typeof import('../api/runs')>()),
  getRun: vi.fn(),
  getRunEvents: vi.fn().mockResolvedValue([]),
  // #1206 — the run detail route this case lands on loads R1 and the
  // diagnostics list too. The detail read rejects, as the unmocked call did, so
  // the page falls back to `getRun` — the routing assertion is unchanged.
  getRunDetail: vi.fn().mockRejectedValue(new Error('run detail not stubbed')),
  getRunDiagnostics: vi.fn().mockResolvedValue([]),
  // #1484 M2 — read from a mount effect, like `getRunDiagnostics`.
  getRunActivityRuns: vi.fn().mockResolvedValue({ runId: 'r', rows: [], groups: [] }),
  // #1083 — the paged envelope, not a bare array. `usePagedList` spreads
  // `page.items`, so a stale `[]` here throws inside the hook rather than
  // rendering an empty list.
  listRuns: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
}));
vi.mock('./runs/useRunStream', async (importActual) => ({
  ...(await importActual<typeof import('./runs/useRunStream')>()),
  useRunStream: vi.fn().mockReturnValue({ events: [], phase: 'connecting', error: undefined }),
}));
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
  exportTrigger: vi.fn(),
  importEnvelope: vi.fn(),
}));

// #1408 OR17 — the storage-event editor reads the connection list to offer.
vi.mock('../api/connections', async (importActual) => ({
  ...(await importActual<typeof import('../api/connections')>()),
  listConnections: vi.fn(),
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

const listTriggersMock = vi.mocked(triggersApi.listTriggers);
const createMock = vi.mocked(triggersApi.createTrigger);
const updateMock = vi.mocked(triggersApi.updateTrigger);
const deleteMock = vi.mocked(triggersApi.deleteTrigger);
const fireMock = vi.mocked(triggersApi.fireTrigger);
const provisionMock = vi.mocked(triggersApi.provisionWebhookSecret);
const listAllVersionsMock = vi.mocked(pipelinesApi.listAllPipelineVersions);
const activeVersionMock = vi.mocked(pipelinesApi.getActivePipelineVersion);
const workspaceGitMock = vi.mocked(workspaceGitApi.getWorkspaceGit);
const downloadMock = vi.mocked(downloadApi.downloadTextFile);
const exportMock = vi.mocked(portabilityApi.exportTrigger);
const importMock = vi.mocked(portabilityApi.importEnvelope);
const listConnectionsMock = vi.mocked(connectionsApi.listConnections);

function connection(overrides: Partial<ConnectionPublic>): ConnectionPublic {
  return {
    id: 'conn_fs',
    resourceId: 'res_conn_fs',
    ownerId: 'local',
    name: 'Drop folder',
    kind: 'fs',
    config: { roots: ['/data'] },
    parameters: [],
    secretStatus: 'not_required',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as ConnectionPublic;
}

function trigger(overrides: Partial<TriggerPublic> = {}): TriggerPublic {
  return {
    id: 'trg_1',
    resourceId: 'res_trg1',
    ownerId: 'local',
    name: 'Nightly',
    pipelineVersionId: 'plv_1',
    versionBinding: 'pin',
    params: {},
    mode: 'schedule',
    schedule: '0 2 * * *',
    webhook: null,
    event: null,
    window: null,
    storageEvent: null,
    concurrency: { policy: 'skip_if_running' },
    runWindows: null,
    recurrence: null,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const pipeline: Pipeline = {
  id: 'pl_1',
  resourceId: 'res_pl1',
  ownerId: 'local',
  name: 'My pipeline',
  concurrency: null,
  folder: null,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
};

const version: PipelineVersion = {
  id: 'plv_1',
  resourceId: 'res_plv1',
  pipelineId: 'pl_1',
  version: 3,
  params: [],
  outputs: [],
  nodes: [],
  edges: [],
  containers: [],
  variables: [],
  description: '',
  annotations: [],
  catalogVersion: 1,
  createdAt: 1,
  sourceCommit: null,
  sourceBranch: null,
  sourceFilePath: null,
  sourceBlobSha: null,
};

beforeEach(() => {
  listTriggersMock.mockResolvedValue([]);
  createMock.mockResolvedValue(trigger());
  updateMock.mockResolvedValue(trigger());
  deleteMock.mockResolvedValue(undefined);
  fireMock.mockResolvedValue({ outcome: 'started', runId: 'run_9' });
  provisionMock.mockResolvedValue({ secret: 'sk_abc', deliveryUrl: '/api/webhooks/trg_1' });
  listAllVersionsMock.mockResolvedValue([{ pipeline, version }]);
  exportMock.mockResolvedValue('{"kind":"trigger"}');
  // DB-only workspace, nothing published — the default this app ships in.
  workspaceGitMock.mockResolvedValue(null);
  activeVersionMock.mockResolvedValue(null);
  listConnectionsMock.mockResolvedValue([
    connection({}),
    connection({ id: 'conn_pg', name: 'Warehouse', kind: 'postgres', config: {} }),
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TriggersPage', () => {
  it('shows the empty state after loading', async () => {
    renderWithDataRouter(<TriggersPage />);
    expect(await screen.findByText(/No triggers yet/i)).toBeInTheDocument();
  });

  it('renders a trigger row with its binding label resolved from pipelines', async () => {
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    renderWithDataRouter(<TriggersPage />);
    expect(await screen.findByText('Nightly')).toBeInTheDocument();
    // Binding label is `${pipeline.name} v${version}`, not the opaque id.
    expect(await screen.findByText('My pipeline v3')).toBeInTheDocument();
    // #1396 — the mode by its display name, with its icon.
    const mode = within(screen.getByRole('row', { name: /Nightly/ })).getByText('Schedule');
    expect(mode.querySelector('.kind-icon')?.getAttribute('data-kind')).toBe('schedule');
  });

  it('shows "unbound" for a trigger with no pipeline version', async () => {
    listTriggersMock.mockResolvedValue([
      trigger({ pipelineVersionId: null, enabled: false, mode: 'manual', schedule: null }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    expect(await screen.findByText('unbound')).toBeInTheDocument();
  });

  it('fires a trigger and reports the started run id', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /Fire now: Nightly/i }));
    await waitFor(() => expect(fireMock).toHaveBeenCalledWith('trg_1'));
    expect(await screen.findByText(/started \(run run_9\)/i)).toBeInTheDocument();
  });

  it('reports a skipped fire with its reason', async () => {
    const user = userEvent.setup();
    fireMock.mockResolvedValue({ outcome: 'skipped', reason: 'a run is already active' });
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /Fire now: Nightly/i }));
    expect(await screen.findByText(/skipped — a run is already active/i)).toBeInTheDocument();
  });

  it('does not let the MOUNT load overwrite the list a create just refreshed', async () => {
    // #1062 — the New trigger button is not gated behind the list having
    // arrived, so a create can complete while the initial load is still in
    // flight. Without a latest-wins guard the mount load lands second and
    // writes a list taken BEFORE the trigger existed: the new row appears and
    // then silently vanishes.
    //
    // The binding label is asserted too, and it is the more interesting half.
    // The mount load is the only thing that ever wrote `bindings`, so guarding
    // the two loads with ONE counter over TWO different fetchers would drop the
    // superseded mount result WHOLE — leaving the binding options empty for the
    // rest of the page's life, with no retry path, and every bound row reading
    // as a raw version id. The refresh therefore reloads both.
    const user = userEvent.setup();
    const mountTriggers = deferred<TriggerPublic[]>();
    listTriggersMock.mockReturnValueOnce(mountTriggers.promise);
    createMock.mockResolvedValue(trigger({ name: 'Nightly' }));
    renderWithDataRouter(<TriggersPage />);

    // The mount load is held open; the form is reachable regardless. A blank
    // form is unbound, disabled and manual, so a name is all it needs — which
    // is what makes it authorable before the binding options have arrived.
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'Nightly');

    // The post-create refresh resolves FIRST, with the trigger present.
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    expect(await screen.findByText('Nightly')).toBeInTheDocument();

    // ...and only now does the stale mount load answer, with the empty list it
    // was always going to return.
    mountTriggers.resolve([]);
    await waitFor(() => expect(listTriggersMock).toHaveBeenCalledTimes(2));

    expect(screen.getByText('Nightly')).toBeInTheDocument();
    expect(screen.queryByText(/No triggers yet/i)).not.toBeInTheDocument();
    // The binding options survived the superseded mount load: the row reads as
    // the resolved label, not the opaque `plv_1` it falls back to.
    expect(screen.getByText('My pipeline v3')).toBeInTheDocument();
  });

  it('creates a schedule trigger from a raw cron, via the escape-hatch mode', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));

    const formEl = screen.getByRole('form', { name: /Trigger form/i });
    const form = within(formEl);
    await user.type(form.getByLabelText('Name'), 'Nightly');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    const modeIcon = () =>
      form
        .getByLabelText('Mode')
        .parentElement?.querySelector('.kind-icon')
        ?.getAttribute('data-kind');
    expect(modeIcon()).toBe('manual');
    // #1413 — the picker says what the chosen mode does.
    expect(form.getByLabelText('Mode')).toHaveAccessibleDescription(
      'Runs only when someone fires it by hand, with Fire now on its row.',
    );
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');
    // #1396 — the Mode picker's icon follows the chosen mode.
    expect(modeIcon()).toBe('schedule');
    expect(form.getByLabelText('Mode')).toHaveAccessibleDescription(
      /^Runs on a recurring schedule/,
    );
    // #439 U14b — a new schedule trigger now opens on the RECURRENCE builder;
    // the raw cron is the deliberate escape hatch behind this toggle.
    await user.selectOptions(form.getByLabelText(/Schedule authored as/i), 'cron');
    await user.type(form.getByLabelText(/Schedule \(cron\)/i), '0 2 * * *');

    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    const body = createMock.mock.calls[0]![0];
    expect(body.name).toBe('Nightly');
    expect(body.pipelineVersionId).toBe('plv_1');
    expect(body.mode).toBe('schedule');
    expect(body.schedule).toBe('0 2 * * *');
    // The unselected side must be an EXPLICIT null, not omitted: on a PATCH an
    // omitted `recurrence` means "untouched", which would leave a stale one in
    // place and be refused by `assertRecurrenceConsistent`.
    expect(body.recurrence).toBeNull();
  });

  it('creates a schedule trigger from the structured recurrence builder', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));

    const formEl = screen.getByRole('form', { name: /Trigger form/i });
    const form = within(formEl);
    await user.type(form.getByLabelText('Name'), 'Weekdays 9am London');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');
    await user.selectOptions(form.getByLabelText('Frequency'), 'week');
    await user.click(form.getByRole('checkbox', { name: 'Mon' }));
    await user.click(form.getByRole('checkbox', { name: 'Wed' }));
    await user.type(form.getByLabelText(/^Hours/i), '9');
    await user.type(form.getByLabelText(/Time zone/i), 'Europe/London');

    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    const body = createMock.mock.calls[0]![0];
    expect(body.mode).toBe('schedule');
    expect(body.recurrence).toEqual({
      frequency: 'week',
      interval: 1,
      schedule: { hours: [9], weekDays: [1, 3] },
      timeZone: 'Europe/London',
    });
    // A recurrence DERIVES its cron server-side, so the client must not also
    // author one — the write boundary refuses a body carrying both.
    expect(body.schedule).toBeNull();
  });

  it('offers only the schedule sub-fields the chosen frequency honours', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));

    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');

    // `day` honours minutes + hours, but not weekDays or monthDays.
    expect(form.queryByRole('checkbox', { name: 'Mon' })).not.toBeInTheDocument();
    expect(form.queryByLabelText(/Days of month/i)).not.toBeInTheDocument();
    expect(form.getByLabelText(/^Hours/i)).toBeInTheDocument();

    await user.selectOptions(form.getByLabelText('Frequency'), 'month');
    expect(form.getByLabelText(/Days of month/i)).toBeInTheDocument();
    expect(form.queryByRole('checkbox', { name: 'Mon' })).not.toBeInTheDocument();

    // `minute` honours nothing — a per-minute recurrence fires every minute.
    await user.selectOptions(form.getByLabelText('Frequency'), 'minute');
    expect(form.queryByLabelText(/^Hours/i)).not.toBeInTheDocument();
    expect(form.queryByLabelText(/^Minutes/i)).not.toBeInTheDocument();
  });

  it('forgets a selection the new frequency does not honour, and never submits it', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));

    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'Switched');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');
    await user.selectOptions(form.getByLabelText('Frequency'), 'week');
    await user.click(form.getByRole('checkbox', { name: 'Mon' }));

    // Switching to `day`, which does not honour weekDays. The selection must be
    // FORGOTTEN, not merely hidden: coming back to `week` shows it untouched.
    // (The submitted body below is guarded independently by `formToRecurrence`,
    // so asserting only the body would not distinguish "cleared" from "hidden".)
    await user.selectOptions(form.getByLabelText('Frequency'), 'day');
    await user.selectOptions(form.getByLabelText('Frequency'), 'week');
    expect(form.getByRole('checkbox', { name: 'Mon' })).not.toBeChecked();

    await user.selectOptions(form.getByLabelText('Frequency'), 'day');
    await user.type(form.getByLabelText(/^Hours/i), '9');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    const body = createMock.mock.calls[0]![0];
    expect(body.recurrence).toEqual({
      frequency: 'day',
      interval: 1,
      schedule: { hours: [9] },
    });
  });

  it('reports an invalid recurrence instead of sending it', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));

    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'No day picked');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');
    // A weekly recurrence REQUIRES weekDays; none are ticked.
    await user.selectOptions(form.getByLabelText('Frequency'), 'week');

    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/recurrence/i);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('does not manufacture a schedule for a schedule trigger that has none', async () => {
    // A `mode: 'schedule'` trigger with neither a cron nor a recurrence is a
    // legal stored row. Opening it on the recurrence builder would be wrong:
    // the builder has no "nothing selected" state — its blank form is a valid
    // DAILY recurrence — so renaming such a trigger would silently grant it a
    // midnight cron it never had. Same fail-open shape as #473, one level up.
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({ name: 'Inert', mode: 'schedule', schedule: null, recurrence: null }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Inert', 'Edit');

    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    expect(form.getByLabelText(/Schedule authored as/i)).toHaveValue('cron');
    await user.type(form.getByLabelText('Name'), ' renamed');
    await user.click(form.getByRole('button', { name: /Save changes/i }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const patch = updateMock.mock.calls[0]![1];
    expect(patch.schedule).toBeNull();
    expect(patch.recurrence).toBeNull();
  });

  it('re-edits a recurrence trigger without re-authoring its derived cron', async () => {
    // The defect this closes: `formForEdit` used to load the DERIVED cron into
    // the raw-cron field, so any save of a recurrence-backed trigger authored
    // both a recurrence and a cron — which `assertRecurrenceConsistent` refuses
    // with a 400. A recurrence trigger could not be edited at all.
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({
        name: 'Weekly',
        mode: 'schedule',
        schedule: '0 9 * * 1',
        recurrence: { frequency: 'week', interval: 1, schedule: { weekDays: [1], hours: [9] } },
      }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Weekly', 'Edit');

    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    // The builder round-trips the stored recurrence, and the raw-cron field is
    // not even on screen.
    expect(form.getByLabelText('Frequency')).toHaveValue('week');
    expect(form.getByRole('checkbox', { name: 'Mon' })).toBeChecked();
    expect(form.queryByLabelText(/Schedule \(cron\)/i)).not.toBeInTheDocument();

    await user.type(form.getByLabelText('Name'), ' nightly');
    await user.click(form.getByRole('button', { name: /Save changes/i }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const patch = updateMock.mock.calls[0]![1];
    expect(patch.schedule).toBeNull();
    expect(patch.recurrence).toEqual({
      frequency: 'week',
      interval: 1,
      schedule: { weekDays: [1], hours: [9] },
    });
  });

  it('blocks saving an enabled but unbound trigger with a friendly message', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'Oops');
    // Leave the binding as "— unbound —" and tick Enabled.
    await user.click(form.getByLabelText(/Enabled/i));
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    // Assert on the alert (the hint paragraph carries similar wording).
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /must be bound to a pipeline version/i,
    );
    expect(createMock).not.toHaveBeenCalled();
  });

  it('builds a `parallel` concurrency object with the entered max', async () => {
    // The Max input (required, min=1) only appears for `parallel`, so the form
    // can only ever emit a well-formed concurrency object — the shared
    // `ConcurrencyWriteSchema` (parallel⇒max, single-slot⇒no-max) is honoured
    // by construction. This asserts that construction is correct.
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'Fan out');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Concurrency', FIELD), 'parallel');
    await user.type(form.getByLabelText(/Max parallel runs/i), '3');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock.mock.calls[0]![0].concurrency).toEqual({ policy: 'parallel', max: 3 });
  });

  it('emits a single-slot concurrency object with no `max`', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'One at a time');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Concurrency', FIELD), 'queue');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock.mock.calls[0]![0].concurrency).toEqual({ policy: 'queue' });
  });

  it('provisions a webhook secret and reveals it once', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      // Already provisioned: the server-shaped webhook config has NO secretRef
      // (stripped by TriggerPublic). Exercises the list-load parse of a
      // non-null webhook config, the path that regressed.
      trigger({
        name: 'Hook',
        mode: 'webhook',
        schedule: null,
        webhook: { idempotencyWindowSeconds: 300 },
      }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Hook', 'Provision webhook secret');
    await waitFor(() => expect(provisionMock).toHaveBeenCalledWith('trg_1'));
    expect(await screen.findByText('sk_abc')).toBeInTheDocument();
    expect(screen.getByText('/api/webhooks/trg_1')).toBeInTheDocument();
  });

  it('omits `webhook` when editing a trigger that STAYS a webhook, preserving its secret', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({ name: 'Hook', mode: 'webhook', schedule: null, webhook: { foo: 1 } }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Hook', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.click(form.getByRole('button', { name: /Save changes/i }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const [, patch] = updateMock.mock.calls[0]!;
    // PATCH is partial; omitting `webhook` leaves the stored secret intact.
    expect(patch).not.toHaveProperty('webhook');
  });

  it('clears `webhook` when editing a trigger AWAY from webhook mode (no stale secret)', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({ name: 'Hook', mode: 'webhook', schedule: null, webhook: { foo: 1 } }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Hook', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    // Switch away from webhook — the stored secret must be actively cleared.
    await user.selectOptions(form.getByLabelText('Mode'), 'manual');
    await user.click(form.getByRole('button', { name: /Save changes/i }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const [, patch] = updateMock.mock.calls[0]!;
    expect(patch).toHaveProperty('webhook', null);
  });

  it('guards "Fire now" against a double-click while a fire is in flight', async () => {
    const user = userEvent.setup();
    // Hold the fire pending so a second click can race the first.
    let resolveFire!: (v: { outcome: 'started'; runId: string }) => void;
    fireMock.mockReturnValue(
      new Promise((resolve) => {
        resolveFire = resolve;
      }),
    );
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    renderWithDataRouter(<TriggersPage />);
    const fireBtn = await screen.findByRole('button', { name: /Fire now: Nightly/i });
    await user.click(fireBtn);
    // Button reflects the in-flight state and is disabled.
    expect(fireBtn).toBeDisabled();
    /* #1247 — `aria-busy`, NOT a visible "Firing…". The label naming the row is
       an `aria-label`, so a visible string absent from it would violate WCAG
       2.5.3. */
    expect(fireBtn).toHaveAttribute('aria-busy', 'true');
    expect(fireBtn).toHaveTextContent('Fire now');
    expectAccessibleNameContainsText(fireBtn);
    await user.click(fireBtn);
    expect(fireMock).toHaveBeenCalledTimes(1);

    resolveFire({ outcome: 'started', runId: 'run_9' });
    await waitFor(() => expect(fireBtn).not.toBeDisabled());
  });

  /**
   * #1247 — the defect the per-row guard exists to kill. The page-wide
   * `if (firingId) return;` this replaced blocked EVERY row while the `disabled`
   * beside it disabled only the clicked one, so this click landed on an enabled
   * button and did nothing at all: no run, no error, no message.
   */
  it('fires a SECOND trigger while the first is still in flight', async () => {
    const user = userEvent.setup();
    let resolveFirst!: (v: { outcome: 'started'; runId: string }) => void;
    fireMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    fireMock.mockResolvedValueOnce({ outcome: 'started', runId: 'run_b' });
    listTriggersMock.mockResolvedValue([
      trigger({ id: 'trg_a', name: 'Alpha' }),
      trigger({ id: 'trg_b', name: 'Beta' }),
    ]);
    renderWithDataRouter(<TriggersPage />);

    const alpha = await screen.findByRole('button', { name: /Fire now: Alpha/i });
    const beta = await screen.findByRole('button', { name: /Fire now: Beta/i });
    await user.click(alpha);
    expect(alpha).toBeDisabled();
    // The single-flight is per ROW: Beta is untouched by Alpha's request.
    expect(beta).toBeEnabled();

    await user.click(beta);
    expect(fireMock).toHaveBeenCalledTimes(2);
    expect(fireMock).toHaveBeenNthCalledWith(2, 'trg_b');
    // Beta's fire resolved; Alpha's is still held, and still disabled.
    await screen.findByText(/Fired "Beta": started \(run run_b\)/);
    expect(alpha).toBeDisabled();

    resolveFirst({ outcome: 'started', runId: 'run_a' });
    await waitFor(() => expect(alpha).toBeEnabled());
  });

  /**
   * #1247's second half. Permitting concurrent fires is only an improvement if
   * the earlier outcome SURVIVES the later one — the single `actionMsg`/
   * `watchRunId` pair could not hold two, and what a bare guard-swap would have
   * discarded is a run link the operator had already been offered.
   */
  it('keeps every fired trigger its own outcome and its own run link', async () => {
    const user = userEvent.setup();
    fireMock.mockResolvedValueOnce({ outcome: 'started', runId: 'run_a' });
    fireMock.mockResolvedValueOnce({ outcome: 'started', runId: 'run_b' });
    listTriggersMock.mockResolvedValue([
      trigger({ id: 'trg_a', name: 'Alpha' }),
      trigger({ id: 'trg_b', name: 'Beta' }),
    ]);
    renderWithDataRouter(<TriggersPage />);

    await user.click(await screen.findByRole('button', { name: /Fire now: Alpha/i }));
    await screen.findByRole('link', { name: 'Watch live → run run_a' });
    await user.click(await screen.findByRole('button', { name: /Fire now: Beta/i }));
    await screen.findByRole('link', { name: 'Watch live → run run_b' });

    // BOTH are still on screen — the first was not overwritten by the second.
    expect(screen.getByText(/Fired "Alpha": started \(run run_a\)/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Watch live → run run_a' })).toHaveAttribute(
      'href',
      '/monitor/runs/run_a',
    );
    expect(screen.getByRole('link', { name: 'Watch live → run run_b' })).toHaveAttribute(
      'href',
      '/monitor/runs/run_b',
    );
  });

  /**
   * The bound on the list. Keyed by TRIGGER, not by click, so a session of
   * repeated fires cannot grow the notice without limit — and the entry is
   * replaced IN PLACE, so it does not jump position under the operator.
   */
  it('replaces a re-fired trigger’s outcome in place rather than appending', async () => {
    const user = userEvent.setup();
    fireMock.mockResolvedValueOnce({ outcome: 'started', runId: 'run_a1' });
    fireMock.mockResolvedValueOnce({ outcome: 'started', runId: 'run_b1' });
    fireMock.mockResolvedValueOnce({ outcome: 'started', runId: 'run_a2' });
    listTriggersMock.mockResolvedValue([
      trigger({ id: 'trg_a', name: 'Alpha' }),
      trigger({ id: 'trg_b', name: 'Beta' }),
    ]);
    renderWithDataRouter(<TriggersPage />);

    await user.click(await screen.findByRole('button', { name: /Fire now: Alpha/i }));
    await screen.findByRole('link', { name: 'Watch live → run run_a1' });
    await user.click(await screen.findByRole('button', { name: /Fire now: Beta/i }));
    await screen.findByRole('link', { name: 'Watch live → run run_b1' });
    await user.click(await screen.findByRole('button', { name: /Fire now: Alpha/i }));
    await screen.findByRole('link', { name: 'Watch live → run run_a2' });

    // Alpha's superseded entry is GONE — two fires of one trigger leave one line.
    expect(screen.queryByText(/run run_a1/)).not.toBeInTheDocument();
    // Two triggers fired, two lines, and Alpha is still FIRST despite re-firing.
    const outcomes = within(screen.getByRole('log')).getAllByText(/^Fired "/);
    expect(outcomes.map((p) => p.textContent)).toEqual([
      'Fired "Alpha": started (run run_a2). Watch live →',
      'Fired "Beta": started (run run_b1). Watch live →',
    ]);
  });

  /**
   * The bound has to survive DELETION. Keying outcomes by trigger removed the
   * old code's accidental cleanup — it lost the message on the next fire — so a
   * fired-then-deleted trigger would otherwise leave a notice naming a row the
   * table no longer lists, with a "Watch live" link beside it, for the rest of
   * the session.
   */
  it('drops a fired trigger’s outcome once that trigger no longer exists', async () => {
    const user = userEvent.setup();
    fireMock.mockResolvedValueOnce({ outcome: 'started', runId: 'run_a' });
    fireMock.mockResolvedValueOnce({ outcome: 'started', runId: 'run_b' });
    const alpha = trigger({ id: 'trg_a', name: 'Alpha' });
    const beta = trigger({ id: 'trg_b', name: 'Beta' });
    listTriggersMock.mockResolvedValue([alpha, beta]);
    vi.mocked(triggersApi.deleteTrigger).mockResolvedValue(undefined as never);
    renderWithDataRouter(<TriggersPage />);

    await user.click(await screen.findByRole('button', { name: /Fire now: Alpha/i }));
    await screen.findByRole('link', { name: 'Watch live → run run_a' });
    await user.click(await screen.findByRole('button', { name: /Fire now: Beta/i }));
    await screen.findByRole('link', { name: 'Watch live → run run_b' });

    // Alpha is deleted; the refresh that follows returns only Beta.
    listTriggersMock.mockResolvedValue([beta]);
    await chooseRowAction(user, 'Alpha', 'Delete');
    await answerConfirm(user, 'accept');

    await waitFor(() => expect(screen.queryByText(/Fired "Alpha"/)).not.toBeInTheDocument());
    // Its run link went with it — no orphan pointing at a row that is gone.
    expect(screen.queryByRole('link', { name: 'Watch live → run run_a' })).not.toBeInTheDocument();
    // Beta's outcome is untouched by Alpha's removal.
    expect(screen.getByText(/Fired "Beta": started \(run run_b\)/)).toBeInTheDocument();
  });

  /**
   * `skipped` and `queued` are successful fires that started NO run, so there is
   * nothing to watch. Asserted separately from the failure path because they
   * reach the same `runId` ternary by a different branch.
   */
  it('offers no run link for a fire that started no run', async () => {
    const user = userEvent.setup();
    fireMock.mockResolvedValue({ outcome: 'skipped', reason: 'already running' });
    listTriggersMock.mockResolvedValue([trigger({ id: 'trg_a', name: 'Alpha' })]);
    renderWithDataRouter(<TriggersPage />);

    await user.click(await screen.findByRole('button', { name: /Fire now: Alpha/i }));

    await screen.findByText(/Fired "Alpha": skipped — already running\./);
    expect(screen.queryByRole('link', { name: /Watch live/ })).not.toBeInTheDocument();
  });

  /**
   * A failed fire is still that trigger's outcome, and must not take another
   * trigger's successful one down with it.
   */
  it('reports a failed fire against its own trigger, leaving the other intact', async () => {
    const user = userEvent.setup();
    fireMock.mockResolvedValueOnce({ outcome: 'started', runId: 'run_a' });
    fireMock.mockRejectedValueOnce(new Error('launcher refused'));
    listTriggersMock.mockResolvedValue([
      trigger({ id: 'trg_a', name: 'Alpha' }),
      trigger({ id: 'trg_b', name: 'Beta' }),
    ]);
    renderWithDataRouter(<TriggersPage />);

    await user.click(await screen.findByRole('button', { name: /Fire now: Alpha/i }));
    await screen.findByRole('link', { name: 'Watch live → run run_a' });
    await user.click(await screen.findByRole('button', { name: /Fire now: Beta/i }));

    await screen.findByText(/Fire failed for "Beta": launcher refused/);
    expect(screen.getByText(/Fired "Alpha": started \(run run_a\)/)).toBeInTheDocument();
    // A failure has no run to watch, so it offers no link of its own.
    expect(screen.getAllByRole('link', { name: /Watch live/ })).toHaveLength(1);
    // The button is released, so the operator can retry.
    expect(await screen.findByRole('button', { name: /Fire now: Beta/i })).toBeEnabled();
  });

  /**
   * The one deep link U2 rewrote on this page (`/runs/:id` ->
   * `/monitor/runs/:id`), asserted against the app's REAL `ROUTES` so a moved
   * route fails here rather than silently sending "Watch live" nowhere. The
   * page previously had no coverage of this control at all, which made it the
   * only rewritten path in the ticket with nothing watching it.
   *
   * #1232 made it an ANCHOR. The `href` is asserted as well as the landing, so
   * the half a click cannot show — that it is reachable by middle-click, copy
   * and open-in-new-tab — is pinned too.
   */
  it('"Watch live" after a fire lands on that run under the Monitor hub', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    fireMock.mockResolvedValue({ outcome: 'started', runId: 'run_9' });
    vi.mocked(runsApi.getRun).mockResolvedValue({ id: 'run_9' } as never);

    const router = createMemoryRouter(ROUTES, { initialEntries: ['/manage/triggers'] });
    render(<RouterProvider router={router} />);

    await user.click(await screen.findByRole('button', { name: /Fire now: Nightly/i }));
    /* The FULL accessible name, so both halves are pinned at once: the visible
       "Watch live" it must contain (WCAG 2.5.3) and the run id that says which
       run it goes to. */
    const watch = await screen.findByRole('link', { name: 'Watch live → run run_9' });
    /* Containment asserted as the literal substring test it is, so a separator
       swapped back to any non-arrow glyph reds HERE rather than passing a name
       check that merely looks close enough. Through the shared helper since
       #1240, so all four run links check the rule the same way — this call site
       is where the hand-rolled version was. */
    expectAccessibleNameContainsText(watch);
    expect(watch).toHaveAttribute('href', '/monitor/runs/run_9');
    await user.click(watch);

    expect(router.state.location.pathname).toBe('/monitor/runs/run_9');
    expect(await screen.findByRole('heading', { name: /run_9/ })).toBeInTheDocument();
  });
});

describe('#854 — the trigger modes that had no config UI', () => {
  it('authors an event subscription and enables the trigger', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'On order');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Mode'), 'event');
    await user.type(form.getByLabelText('Event', { exact: true }), 'order.placed');
    await user.click(form.getByRole('checkbox', { name: /Enabled/i }));
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    const body = createMock.mock.calls[0]![0];
    expect(body.mode).toBe('event');
    expect(body.event).toEqual({ name: 'order.placed' });
  });

  it('refuses to enable an event trigger that has no subscription', async () => {
    // Mirrors `assertEventConsistent`, which refuses exactly this — the form
    // says so before the round trip rather than surfacing a raw 400.
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'Nameless');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Mode'), 'event');
    await user.click(form.getByRole('checkbox', { name: /Enabled/i }));
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(await form.findByRole('alert')).toHaveTextContent(/must carry an event name/i);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('authors a tumbling window, and settles concurrency on the only legal policy', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'Hourly windows');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Mode'), 'tumbling');

    // `assertWindowConsistent` refuses a tumbling trigger on any other policy,
    // so the control is settled rather than left to be rejected at save.
    expect(form.getByLabelText('Concurrency', FIELD)).toHaveValue('queue');
    expect(form.getByLabelText('Concurrency', FIELD)).toBeDisabled();

    await user.selectOptions(form.getByLabelText('Window frequency'), 'hour');
    await user.type(form.getByLabelText(/Each window covers/i), '2');
    fireEvent.change(form.getByLabelText(/^Start time/i), {
      target: { value: '2026-08-01T09:00' },
    });
    await user.click(form.getByRole('checkbox', { name: /Enabled/i }));
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    const body = createMock.mock.calls[0]![0];
    expect(body.mode).toBe('tumbling');
    expect(body.concurrency).toEqual({ policy: 'queue' });
    expect(body.window).toEqual({
      frequency: 'hour',
      interval: 2,
      startTime: new Date('2026-08-01T09:00').toISOString(),
    });
  });

  it('#1524 — the start time is typed in the DISPLAY zone, says so, and saves that instant', async () => {
    // A display zone that differs from CI's UTC browser, or this passes vacuously.
    const before = uiStore.getState().displayTimeZone;
    uiStore.getState().setDisplayTimeZone('America/New_York');
    try {
      const user = userEvent.setup();
      renderWithDataRouter(<TriggersPage />);
      await user.click(await screen.findByRole('button', { name: /New trigger/i }));
      const form = within(screen.getByRole('form', { name: /Trigger form/i }));
      await user.type(form.getByLabelText('Name'), 'Hourly windows');
      await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
      await user.selectOptions(form.getByLabelText('Mode'), 'tumbling');
      await user.type(form.getByLabelText(/Each window covers/i), '2');
      const start = form.getByLabelText(/^Start time/i);
      expect(start).toHaveAccessibleName(/\(America\/New_York\)/);
      fireEvent.change(start, { target: { value: '2026-08-01T09:00' } });
      expect(form.getByTestId('window-bounds-utc')).toHaveTextContent(
        'Windows are keyed from 2026-08-01T13:00:00.000Z, entered in the America/New_York time zone',
      );
      await user.click(form.getByRole('checkbox', { name: /Enabled/i }));
      await user.click(form.getByRole('button', { name: /Create trigger/i }));

      await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
      expect(createMock.mock.calls[0]![0].window?.startTime).toBe('2026-08-01T13:00:00.000Z');
    } finally {
      uiStore.getState().setDisplayTimeZone(before);
    }
  });

  it('refuses to enable a tumbling trigger that has no window', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'Windowless');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Mode'), 'tumbling');
    await user.click(form.getByRole('checkbox', { name: /Enabled/i }));
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(await form.findByRole('alert')).toHaveTextContent(/must carry a window/i);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('clears the window when a tumbling trigger is switched to another mode', async () => {
    // THE defect this ticket closes. On a PATCH an omitted key means
    // "untouched", so a trigger switched out of tumbling kept its `window` and
    // `assertWindowConsistent` refused every subsequent save — the trigger was
    // stuck in a mode the UI could not leave.
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({
        name: 'Windowed',
        mode: 'tumbling',
        schedule: null,
        concurrency: { policy: 'queue' },
        window: { frequency: 'hour', interval: 1, startTime: '2026-08-01T08:00:00.000Z' },
      }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Windowed', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');
    await user.click(form.getByRole('button', { name: /Save changes/i }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock.mock.calls[0]![1].window).toBeNull();
  });

  it('clears the subscription when an event trigger is switched to another mode', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({
        name: 'Subscribed',
        mode: 'event',
        schedule: null,
        enabled: false,
        event: { name: 'order.placed' },
      }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Subscribed', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.selectOptions(form.getByLabelText('Mode'), 'manual');
    await user.click(form.getByRole('button', { name: /Save changes/i }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock.mock.calls[0]![1].event).toBeNull();
  });

  it('shows a window retry policy in its controls and writes it back through an unrelated edit', async () => {
    // #861 — the retry policy has controls now; renaming the trigger must still
    // write it back byte-identical rather than re-derive or drop it.
    const user = userEvent.setup();
    const window = {
      frequency: 'hour' as const,
      interval: 1,
      startTime: '2026-08-01T08:00:00.000Z',
      retry: { count: 3, intervalInSeconds: 60 },
    };
    listTriggersMock.mockResolvedValue([
      trigger({
        name: 'Retrying',
        mode: 'tumbling',
        schedule: null,
        concurrency: { policy: 'queue' },
        window,
      }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Retrying', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    expect(form.getByLabelText(/Retry a failed window/)).toHaveValue(3);
    expect(form.getByLabelText(/Seconds between retries/)).toHaveValue(60);
    await user.type(form.getByLabelText('Name'), ' renamed');
    await user.click(form.getByRole('button', { name: /Save changes/i }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock.mock.calls[0]![1].window).toEqual(window);
  });

  // #1408 OR17 — nothing dispatches `continuous`, so a new trigger is not
  // offered it (the API refuses it too); a stored one still shows its mode.
  it('does not offer Continuous on a new trigger', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    const modes = within(form.getByLabelText('Mode'))
      .getAllByRole('option')
      .map((o) => (o as HTMLOptionElement).value);
    expect(modes).not.toContain('continuous');
    expect(modes).toContain('storage_event');
  });

  it('shows a stored continuous trigger its mode, and says it never runs on its own', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({ name: 'Old loop', mode: 'continuous', schedule: null }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Old loop', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    expect(form.getByLabelText('Mode')).toHaveValue('continuous');
    expect(form.getByText(/Continuous triggers are not built/i)).toBeInTheDocument();
  });

  it('authors a storage event watch, offering only watchable connections', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'On arrival');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Mode'), 'storage_event');

    const picker = form.getByLabelText(/Connection/, FIELD);
    await waitFor(() =>
      expect(within(picker).getByRole('option', { name: /Drop folder/ })).toBeInTheDocument(),
    );
    expect(within(picker).queryByRole('option', { name: /Warehouse/ })).toBeNull();

    await user.selectOptions(picker, 'conn_fs');
    await user.type(form.getByLabelText(/Folder/, FIELD), 'inbox');
    await user.clear(form.getByLabelText('File name', FIELD));
    await user.type(form.getByLabelText('File name', FIELD), '*.csv');
    await user.click(form.getByRole('checkbox', { name: /Enabled/i }));
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    const body = createMock.mock.calls[0]![0];
    expect(body.mode).toBe('storage_event');
    expect(body.storageEvent).toEqual({
      connectionId: 'conn_fs',
      folderPath: 'inbox',
      fileName: '*.csv',
      recursive: false,
      pollSeconds: 60,
    });
  });

  it('refuses to enable a storage event trigger that watches nothing', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'Nowhere');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Mode'), 'storage_event');
    await user.click(form.getByRole('checkbox', { name: /Enabled/i }));
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(await form.findByRole('alert')).toHaveTextContent(/must watch a folder/i);
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe('#854 review follow-ups', () => {
  it('repairs a stored tumbling trigger whose concurrency policy is illegal', () => {
    // The Concurrency select is DISABLED under tumbling, so the LOAD path has to
    // settle the same invariant the mode-switch path does. A non-`queue`
    // tumbling row is reachable: the import and workspace-apply write paths
    // preserve `concurrency` verbatim and never run `assertWindowConsistent`.
    // Without the settle, editing one pins a disabled control on a value the
    // server refuses — every save 400s and the control that could fix it is off.
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({
        name: 'Imported windows',
        mode: 'tumbling',
        schedule: null,
        enabled: false,
        concurrency: { policy: 'parallel', max: 2 },
        window: { frequency: 'hour', interval: 1, startTime: '2026-08-01T08:00:00.000Z' },
      }),
    ]);
    return (async () => {
      renderWithDataRouter(<TriggersPage />);
      await chooseRowAction(user, 'Imported windows', 'Edit');
      const form = within(screen.getByRole('form', { name: /Trigger form/i }));

      expect(form.getByLabelText('Concurrency', FIELD)).toHaveValue('queue');
      // The `parallel`-only control is gone with it, so no orphan `max` survives
      // (`ConcurrencyWriteSchema` forbids `max` off `parallel`).
      expect(form.queryByLabelText(/Max parallel runs/i)).toBeNull();

      await user.click(form.getByRole('button', { name: /Save changes/i }));
      await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
      expect(updateMock.mock.calls[0]![1].concurrency).toEqual({ policy: 'queue' });
    })();
  });

  it('echoes the epoch a save will actually write, not a re-derived one', () => {
    // A `datetime-local` holds no sub-seconds. If the echo re-derived the
    // instant from the control it would advertise a DIFFERENT instant from the
    // one submitted — and `startTime` is the window epoch, so a silent shift
    // re-keys every window boundary the trigger ever computes.
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({
        name: 'Sub-second epoch',
        mode: 'tumbling',
        schedule: null,
        enabled: false,
        concurrency: { policy: 'queue' },
        window: { frequency: 'minute', interval: 15, startTime: '2026-08-01T08:00:30.500Z' },
      }),
    ]);
    return (async () => {
      renderWithDataRouter(<TriggersPage />);
      await chooseRowAction(user, 'Sub-second epoch', 'Edit');
      const form = within(screen.getByRole('form', { name: /Trigger form/i }));
      expect(form.getByTestId('window-bounds-utc')).toHaveTextContent('2026-08-01T08:00:30.500Z');
    })();
  });

  it('names the subscription config it is carrying but cannot show', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({
        name: 'Filtered',
        mode: 'event',
        schedule: null,
        enabled: false,
        event: { name: 'order.placed', filter: { region: 'eu' }, source: 'checkout' },
      }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Filtered', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    expect(form.getByTestId('event-preserved')).toHaveTextContent('filter, source');
  });

  it('refuses to clear a subscription name that is guarding other config', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({
        name: 'Filtered',
        mode: 'event',
        schedule: null,
        enabled: false,
        event: { name: 'order.placed', filter: { region: 'eu' } },
      }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Filtered', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.clear(form.getByLabelText('Event', { exact: true }));
    await user.click(form.getByRole('button', { name: /Save changes/i }));

    expect(await form.findByRole('alert')).toHaveTextContent(/would discard/i);
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe('#959 portability — export and import on the triggers list', () => {
  /**
   * #960 — the affordance, per row. The correctness half (two clicks in one
   * tick) is proved once in `hooks/useBusyAction.test.ts`; a click-twice test
   * here would prove nothing, because `user.click` does not dispatch on a
   * natively disabled button.
   */
  it('disables the Export item for THAT trigger while its export is in flight', async () => {
    const user = userEvent.setup();
    const gate = deferred<string>();
    exportMock.mockReturnValue(gate.promise);
    listTriggersMock.mockResolvedValue([
      trigger({ id: 'trg_9', name: 'Nightly' }),
      trigger({ id: 'trg_10', name: 'Weekly' }),
    ]);
    renderWithDataRouter(<TriggersPage />);

    const openExport = async (row: string) => {
      await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
      return screen.findByRole('menuitem', { name: 'Export' });
    };

    const idle = await openExport('Nightly');
    expect(idle).not.toHaveAttribute('aria-disabled', 'true');
    await user.click(idle);
    await waitFor(() => expect(exportMock).toHaveBeenCalledWith('trg_9'));
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

    // Reopen the row's menu: its Export is busy while the request is in flight.
    expect(await openExport('Nightly')).toHaveAttribute('aria-disabled', 'true');
    await closeRowMenu(user);
    // Keyed by row: another trigger stays exportable.
    expect(await openExport('Weekly')).not.toHaveAttribute('aria-disabled', 'true');
    await closeRowMenu(user);

    gate.resolve('{"kind":"trigger"}');
    expect(await openExport('Nightly')).not.toHaveAttribute('aria-disabled', 'true');
    await closeRowMenu(user);
  });

  // #959 — the export half. The server has carried
  // `GET /api/triggers/:id/export` since P1c with no web caller.
  it('exports a trigger as the server bytes, under a name carrying its id', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ id: 'trg_9', name: 'Nightly' })]);
    exportMock.mockResolvedValue('{"kind":"trigger","canonical":true}');
    renderWithDataRouter(<TriggersPage />);

    await chooseRowAction(user, 'Nightly', 'Export');

    expect(exportMock).toHaveBeenCalledWith('trg_9');
    // The bytes go to disk UNCHANGED — an export body is canonical JSON, and
    // re-serializing it here would make this page a second authority on it.
    expect(downloadMock).toHaveBeenCalledWith(
      'trigger-nightly-trg_9.json',
      '{"kind":"trigger","canonical":true}',
    );
  });

  it('reports a failed export instead of writing an error body to disk', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    exportMock.mockRejectedValue(new Error('trigger not found'));
    renderWithDataRouter(<TriggersPage />);

    await chooseRowAction(user, 'Nightly', 'Export');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Could not export .*Nightly.*trigger not found/,
    );
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('offers the import surface, and says an imported trigger is unbound AND disabled', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([]);
    renderWithDataRouter(<TriggersPage />);

    const picker = await screen.findByLabelText('Export file');
    listTriggersMock.mockResolvedValue([
      trigger({ id: 'trg_new', name: 'Imported nightly', pipelineVersionId: null, enabled: false }),
    ]);
    importMock.mockResolvedValue({
      kind: 'trigger',
      trigger: trigger({
        id: 'trg_new',
        name: 'Imported nightly',
        pipelineVersionId: null,
        enabled: false,
      }),
      // Every trigger export drops its binding — an unbound trigger never
      // fires, so reporting only "created" would be a lie of omission.
      attention: [{ type: 'unboundPipelineVersion' }],
    });

    await user.upload(
      picker,
      new File(['{"kind":"trigger"}'], 'trigger.json', { type: 'application/json' }),
    );

    await waitFor(() => expect(importMock).toHaveBeenCalled());
    // The ROW, not the panel's own sentence — both name the trigger, so this
    // asks for the one only a refreshed list can produce.
    expect(
      await screen.findByRole('button', { name: 'Actions for Imported nightly' }),
    ).toBeInTheDocument();
    const outcome = screen.getByRole('status');
    expect(outcome).toHaveTextContent(/not bound to a pipeline version/);
    // …and the fact NO attention item carries: the importer forces it disabled.
    expect(outcome).toHaveTextContent(/arrive disabled/);
  });
});

/**
 * #981 — bind-to-active reaches the form.
 *
 * The ticket reported the option as ALREADY offered without its precondition.
 * That was false: `bindToActive` had zero web callers, so the server's refusal
 * was unreachable from the UI. These cover the affordance and its guidance
 * together — including the two ways a courtesy check turns into a bug (refusing
 * an enabled bind-to-active create, and refusing on a reading that failed).
 */
describe('TriggersPage — binding to the active published version', () => {
  const CONNECTED: WorkspaceGitStatus = {
    id: 'wg_1',
    ownerId: 'local',
    repoUrl: 'https://github.com/acme/flows.git',
    collabBranch: 'main',
    workingBranch: 'studio/local/work',
    observedCollabHead: 'abcdef1234567890',
    importedFromCommit: null,
    lastFetchAt: 1_700_000_000_000,
    lastFetchError: null,
    createdAt: 1_699_000_000_000,
    updatedAt: 1_700_000_000_000,
    state: 'ready',
    hasStoredToken: false,
  };

  /** Open the create form and switch the binding control to bind-to-active. */
  async function chooseActive(user: ReturnType<typeof userEvent.setup>) {
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'Nightly');
    await user.click(form.getByRole('radio', { name: /active published version/i }));
    return form;
  }

  it('offers bind-to-active when creating', async () => {
    const user = userEvent.setup();
    const form = await chooseActive(user);
    expect(form.getByLabelText('Pipeline', FIELD)).toBeInTheDocument();
  });

  /* Toggling a radio to look at the other option is not an instruction to
     discard the choice already made. */
  it('restores the version already picked when switching back off bind-to-active', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));

    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.click(form.getByRole('radio', { name: /active published version/i }));
    await user.click(form.getByRole('radio', { name: /A specific version/i }));

    expect(form.getByLabelText('Pipeline version')).toHaveValue('plv_1');
  });

  /* #1253 — Edit names its row, as Export and Delete already did. */
  it('names the row on its actions menu, and that menu holds Edit, Export and Delete', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    renderWithDataRouter(<TriggersPage />);
    await screen.findByRole('row', { name: /Nightly/ });
    expect(screen.getByRole('button', { name: 'Actions for Nightly' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Actions for Nightly' }));
    const menu = within(await screen.findByRole('menu'));
    const items = menu.getAllByRole('menuitem').map((item) => item.textContent);
    expect(items).toEqual(['Edit', 'Export', 'Delete']);
    await closeRowMenu(user);
  });

  /* PATCH is concrete-only by design, so that a patch can never silently
     re-resolve a pinned binding (`TriggerCreateBodySchema`). */
  it('does NOT offer bind-to-active when editing an existing trigger', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    renderWithDataRouter(<TriggersPage />);
    await screen.findByRole('row', { name: /Nightly/ });
    await chooseRowAction(user, 'Nightly', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    expect(
      form.queryByRole('radio', { name: /active published version/i }),
    ).not.toBeInTheDocument();
    expect(form.getByLabelText('Pipeline version')).toBeInTheDocument();
  });

  it('sends bindToActive, with NO pipelineVersionId key, on a DB-only workspace', async () => {
    const user = userEvent.setup();
    const form = await chooseActive(user);
    expect(await form.findByText(/latest saved version/i)).toBeInTheDocument();
    /*
     * #981 — no way-out link here. A DB-only workspace CANNOT publish (the app's
     * own publish gate refuses without a connected repo), so offering "publish
     * one" would send the operator at a door that does not open. The link belongs
     * to the refusal state alone.
     */
    expect(form.queryByRole('link', { name: /^Open / })).not.toBeInTheDocument();

    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));

    const body = createMock.mock.calls[0]![0];
    expect(body.bindToActive).toEqual({ pipelineId: 'pl_1' });
    // The XOR keys on PRESENCE and `JSON.stringify` keeps `null`, so the key
    // must be ABSENT — a nulled key would reach the server as "both supplied".
    expect('pipelineVersionId' in body).toBe(false);
  });

  it('refuses the create, naming Publish, when a git workspace has published nothing', async () => {
    const user = userEvent.setup();
    workspaceGitMock.mockResolvedValue(CONNECTED);
    activeVersionMock.mockResolvedValue(null);

    const form = await chooseActive(user);
    expect(await form.findByText(/has no published version/i)).toBeInTheDocument();
    // This IS the state that needs a way out, so the link is here — and it goes
    // to the canvas, which is where the Version history panel lives.
    expect(form.getByRole('link', { name: /^Open / })).toHaveAttribute(
      'href',
      expect.stringContaining('pl_1'),
    );

    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    await waitFor(() => expect(form.getByRole('alert')).toHaveTextContent(/publish/i));
    // The whole point: no request is sent that is destined to 400.
    expect(createMock).not.toHaveBeenCalled();
    // The server's refusal names an internal DB id; this one must not echo it.
    expect(form.getByRole('alert').textContent).not.toMatch(/pl_|plv_/);
  });

  it('names the version a git workspace will bind to, and creates', async () => {
    const user = userEvent.setup();
    workspaceGitMock.mockResolvedValue(CONNECTED);
    activeVersionMock.mockResolvedValue({ versionId: 'plv_1', commit: 'abc1234', blob: 'b1' });

    const form = await chooseActive(user);
    expect(await form.findByText(/v3/)).toBeInTheDocument();
    // Already published — nothing to clear, so no way-out link either.
    expect(form.queryByRole('link', { name: /^Open / })).not.toBeInTheDocument();

    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock.mock.calls[0]![0].bindToActive).toEqual({ pipelineId: 'pl_1' });
  });

  /*
   * The client mirror of `assertBindableIfEnabled` keyed on "is there a concrete
   * id here", which bind-to-active never has client-side — so it refused a
   * create the server accepts (the route resolves the binding BEFORE running
   * that assertion).
   */
  it('does not refuse an ENABLED bind-to-active create for want of a concrete id', async () => {
    const user = userEvent.setup();
    const form = await chooseActive(user);
    await user.click(form.getByLabelText(/Enabled/i));

    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock.mock.calls[0]![0].enabled).toBe(true);
  });

  /*
   * `usePolledResource.loading` is true only on the FIRST load, so on every
   * later switch it stays false while `data` still holds the PREVIOUS
   * pipeline's reading. Rendering that against the newly-chosen pipeline states
   * a fact about one pipeline under the name of another — here, "Other has no
   * published version" when Other is in fact published and it was `My pipeline`
   * that was not. The reading is therefore tagged with the pipeline it was read
   * FOR, and only trusted when the tag matches.
   *
   * The second read is deliberately left PENDING: that in-flight window is the
   * only moment the bug exists, and a test whose fetches all resolve
   * immediately would pass with the guard removed.
   */
  it('does not describe a newly-chosen pipeline with the previous one’s reading', async () => {
    const user = userEvent.setup();
    const other: Pipeline = { ...pipeline, id: 'pl_2', name: 'Other', resourceId: 'res_pl2' };
    listAllVersionsMock.mockResolvedValue([
      { pipeline, version },
      { pipeline: other, version: { ...version, id: 'plv_2', pipelineId: 'pl_2', version: 1 } },
    ]);
    workspaceGitMock.mockResolvedValue(CONNECTED);
    // `My pipeline` reads as never-published; `Other`'s read never settles.
    activeVersionMock.mockImplementation((pipelineId: string) =>
      pipelineId === 'pl_1' ? Promise.resolve(null) : new Promise(() => {}),
    );

    const form = await chooseActive(user);
    expect(await form.findByText(/My pipeline.*has no published version/i)).toBeInTheDocument();

    await user.selectOptions(form.getByLabelText('Pipeline', FIELD), 'pl_2');

    // The stale claim must be gone even though nothing has arrived to replace it.
    await waitFor(() =>
      expect(form.queryByText(/has no published version/i)).not.toBeInTheDocument(),
    );
    expect(form.getByText(/checking/i)).toBeInTheDocument();
  });

  /*
   * The same staleness, one field over. `usePolledResource` never clears
   * `error` when a new fetch starts, so a read that FAILED for one pipeline
   * would still be on screen — as "could not check" — while the next pipeline's
   * read is in flight, i.e. a claim about a pipeline nothing has read yet. The
   * failure is therefore carried as a tagged result, not as an untagged error.
   *
   * The second read is left PENDING on purpose: that in-flight window is the
   * only moment the bug exists.
   */
  it('does not carry a failed reading over to the next pipeline', async () => {
    const user = userEvent.setup();
    const other: Pipeline = { ...pipeline, id: 'pl_2', name: 'Other', resourceId: 'res_pl2' };
    listAllVersionsMock.mockResolvedValue([
      { pipeline, version },
      { pipeline: other, version: { ...version, id: 'plv_2', pipelineId: 'pl_2', version: 1 } },
    ]);
    workspaceGitMock.mockResolvedValue(CONNECTED);
    activeVersionMock.mockImplementation((pipelineId: string) =>
      pipelineId === 'pl_1' ? Promise.reject(new Error('network down')) : new Promise(() => {}),
    );

    const form = await chooseActive(user);
    expect(await form.findByText(/could not check/i)).toBeInTheDocument();

    await user.selectOptions(form.getByLabelText('Pipeline', FIELD), 'pl_2');

    await waitFor(() => expect(form.queryByText(/could not check/i)).not.toBeInTheDocument());
    expect(form.getByText(/checking/i)).toBeInTheDocument();
  });

  /*
   * A failed reading must neither claim "nothing is published" (#979's
   * ActiveVersionState doctrine) nor refuse: the gate belongs to the server, and
   * refusing here would block a create it would have accepted.
   */
  it('neither claims nor refuses when the publish reading fails', async () => {
    const user = userEvent.setup();
    workspaceGitMock.mockRejectedValue(new Error('network down'));
    activeVersionMock.mockRejectedValue(new Error('network down'));

    const form = await chooseActive(user);
    expect(await form.findByText(/could not check/i)).toBeInTheDocument();

    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
  });
});

/**
 * #1090 U14c — the run-window editor. What the JSON textarea it replaces could
 * do, and why that mattered: `isWithinRunWindows` is fail-CLOSED, so a window
 * that is very slightly wrong makes the trigger persist, sit enabled, look
 * healthy and never fire — with no error raised anywhere.
 */
describe('TriggersPage run windows (#1090)', () => {
  const openNewForm = async (user: ReturnType<typeof userEvent.setup>) => {
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.type(form.getByLabelText('Name'), 'Windowed');
    await user.selectOptions(form.getByLabelText('Pipeline version'), 'plv_1');
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');
    return form;
  };

  it('authors a day-restricted window through controls, not JSON', async () => {
    const user = userEvent.setup();
    const form = await openNewForm(user);

    await user.click(form.getByRole('button', { name: /Add window/i }));
    const win = within(form.getByRole('group', { name: 'Window 1' }));
    await user.type(win.getByLabelText(/Window 1 start/i), '09:00');
    await user.type(win.getByLabelText(/Window 1 end/i), '17:00');
    await user.click(win.getByRole('checkbox', { name: /Only on selected days/i }));
    await user.click(win.getByRole('checkbox', { name: 'Mon' }));
    await user.click(win.getByRole('checkbox', { name: 'Fri' }));

    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock.mock.calls[0]![0].runWindows).toEqual([
      { start: '09:00', end: '17:00', days: [1, 5] },
    ]);
  });

  it('an untouched form still sends `null` — no restriction is not an empty one', async () => {
    const user = userEvent.setup();
    const form = await openNewForm(user);
    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock.mock.calls[0]![0].runWindows).toBeNull();
  });

  it('refuses a bound the scheduler cannot read, and says which one', async () => {
    const user = userEvent.setup();
    const form = await openNewForm(user);
    await user.click(form.getByRole('button', { name: /Add window/i }));
    const win = within(form.getByRole('group', { name: 'Window 1' }));
    await user.type(win.getByLabelText(/Window 1 start/i), '9am');
    await user.type(win.getByLabelText(/Window 1 end/i), '17:00');

    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    expect(await form.findByRole('alert')).toHaveTextContent(/Window 1 start:/);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('shows the stored bound that broke a trigger, instead of an empty box', async () => {
    // The JSON textarea could store "9am". A native time picker cannot HOLD
    // that, so it would render as blank and the operator would never see the
    // value that stopped their trigger firing.
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({ name: 'Broken', runWindows: [{ start: '9am', end: '17:00' }] }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Broken', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));

    const win = within(form.getByRole('group', { name: 'Window 1' }));
    expect(win.getByLabelText(/Window 1 start/i)).toHaveValue('9am');
    expect(form.getByText(/cannot read start "9am"/i)).toBeInTheDocument();
  });

  it('a stored `[]` stays never-open across an unrelated edit', async () => {
    // The fail-OPEN this design exists to stop: `[]` means "windows configured,
    // none of them" (never fires). Rendering it as "no rows" and writing back
    // `null` would silently convert that into "no restriction at all".
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Closed', runWindows: [] })]);
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Closed', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));

    expect(
      form.getByRole('checkbox', { name: /Restrict when this trigger may fire/i }),
    ).toBeChecked();
    expect(form.getByText(/can never fire automatically/i)).toBeInTheDocument();

    await user.clear(form.getByLabelText('Name'));
    await user.type(form.getByLabelText('Name'), 'Closed renamed');
    await user.click(form.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock.mock.calls[0]![1].runWindows).toEqual([]);
  });

  it('says so when the mode does not consult a run window', async () => {
    // A structured editor is far more inviting than the textarea was, and three
    // of the six modes never consult the value at all.
    const user = userEvent.setup();
    const form = await openNewForm(user);
    await user.click(form.getByRole('button', { name: /Add window/i }));
    expect(form.queryByText(/Run windows do not gate/i)).not.toBeInTheDocument();

    await user.selectOptions(form.getByLabelText('Mode'), 'manual');
    expect(form.getByText(/Run windows do not gate a manual trigger/i)).toBeInTheDocument();
  });

  it('keeps the window across a mode switch — it is not owned by a mode', async () => {
    const user = userEvent.setup();
    const form = await openNewForm(user);
    await user.click(form.getByRole('button', { name: /Add window/i }));
    const win = within(form.getByRole('group', { name: 'Window 1' }));
    await user.type(win.getByLabelText(/Window 1 start/i), '09:00');
    await user.type(win.getByLabelText(/Window 1 end/i), '17:00');

    await user.selectOptions(form.getByLabelText('Mode'), 'webhook');
    expect(
      within(form.getByRole('group', { name: 'Window 1' })).getByLabelText(/Window 1 start/i),
    ).toHaveValue('09:00');
  });
});

/**
 * #1396 OR5 — the trigger form on the shared form pattern: a drawer with
 * sections, display names for the mode and the concurrency policy, and the
 * unsaved-changes guard on every way out.
 */
describe('#1396 the trigger form drawer', () => {
  const formEl = () => screen.getByRole('form', { name: 'Trigger form' });
  const prompt = () => screen.queryByRole('alertdialog', { name: 'Unsaved changes' });

  it('groups the form into titled sections, with display names for mode and policy', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly', mode: 'tumbling' })]);
    renderWithDataRouter(<TriggersPage />);
    // The list names the mode too, not its identifier.
    expect(
      within(await screen.findByRole('row', { name: /Nightly/ })).getByText('Tumbling window'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'New trigger' }));
    const form = within(formEl());
    for (const section of ['Basics', 'Pipeline', 'Firing', 'Concurrency', 'Parameters']) {
      expect(form.getByRole('group', { name: section })).toBeInTheDocument();
    }
    expect(form.getByRole('option', { name: 'Tumbling window' })).toHaveValue('tumbling');
    expect(form.getByRole('option', { name: 'Skip if running' })).toHaveValue('skip_if_running');
    expect(form.getByLabelText('Name')).toBeRequired();
    // Footer: Cancel, then the primary action last.
    const buttons = [...formEl().querySelectorAll('.form-drawer-footer button')].map(
      (b) => b.textContent,
    );
    expect(buttons).toEqual(['Cancel', 'Create trigger']);
  });

  it('asks before discarding a typed name, and keeps it on "Keep editing"', async () => {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: 'New trigger' }));
    await user.type(within(formEl()).getByLabelText('Name'), 'half-typed');
    await user.click(within(formEl()).getByRole('button', { name: 'Cancel' }));
    await user.click(within(prompt()!).getByRole('button', { name: 'Keep editing' }));
    expect(within(formEl()).getByLabelText('Name')).toHaveValue('half-typed');
    await user.click(within(formEl()).getByRole('button', { name: 'Cancel' }));
    await user.click(within(prompt()!).getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('form', { name: 'Trigger form' })).toBeNull();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('does not count config of a mode the trigger has left as an unsaved change', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly', mode: 'manual' })]);
    renderWithDataRouter(<TriggersPage />);
    await screen.findByRole('row', { name: /Nightly/ });
    await chooseRowAction(user, 'Nightly', 'Edit');
    const form = within(formEl());
    // Save sends an inactive mode's config as null, so this edit writes nothing.
    await user.selectOptions(form.getByLabelText('Mode'), 'event');
    await user.type(form.getByLabelText('Event', { exact: true }), 'order.placed');
    await user.selectOptions(form.getByLabelText('Mode'), 'manual');
    await user.click(form.getByRole('button', { name: 'Cancel' }));
    expect(prompt()).toBeNull();
    expect(screen.queryByRole('form', { name: 'Trigger form' })).toBeNull();
  });

  it('counts the active mode’s config as an unsaved change', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly', mode: 'manual' })]);
    renderWithDataRouter(<TriggersPage />);
    await screen.findByRole('row', { name: /Nightly/ });
    await chooseRowAction(user, 'Nightly', 'Edit');
    const form = within(formEl());
    await user.selectOptions(form.getByLabelText('Mode'), 'event');
    await user.type(form.getByLabelText('Event', { exact: true }), 'order.placed');
    await user.click(form.getByRole('button', { name: 'Cancel' }));
    expect(prompt()).not.toBeNull();
  });

  // #1470 — the row's ⋯ still works while its delete is in flight; Delete
  // again must not ask a second time (accepting that would 404 into the banner).
  it("asks once while the row's delete is in flight", async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    let release: () => void = () => {};
    deleteMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    renderWithDataRouter(<TriggersPage />);
    await screen.findByRole('row', { name: /Nightly/ });
    await chooseRowAction(user, 'Nightly', 'Delete');
    await answerConfirm(user, 'accept');
    await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(1));
    await chooseRowAction(user, 'Nightly', 'Delete');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    release();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });

  it('closes the drawer when the trigger it is editing is deleted', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    renderWithDataRouter(<TriggersPage />);
    await screen.findByRole('row', { name: /Nightly/ });
    await chooseRowAction(user, 'Nightly', 'Edit');
    await user.type(within(formEl()).getByLabelText('Name'), ' renamed');
    listTriggersMock.mockResolvedValue([]);
    await chooseRowAction(user, 'Nightly', 'Delete');
    await answerConfirm(user, 'accept');
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Trigger form' })).toBeNull());
    expect(deleteMock).toHaveBeenCalledWith('trg_1');
    expect(prompt()).toBeNull();
    // #1438 item 4 (#1470) — the deleted row's opener and ⋯ are gone, so focus
    // goes to the page's create control rather than to <body>.
    await waitFor(() => expect(screen.getByRole('button', { name: 'New trigger' })).toHaveFocus());
  });

  it('does not count a cron typed and then left for the recurrence builder', async () => {
    const user = userEvent.setup();
    listTriggersMock.mockResolvedValue([
      trigger({
        name: 'Weekly',
        mode: 'schedule',
        schedule: '0 9 * * 1',
        recurrence: { frequency: 'week', interval: 1, schedule: { weekDays: [1], hours: [9] } },
      }),
    ]);
    renderWithDataRouter(<TriggersPage />);
    await screen.findByRole('row', { name: /Weekly/ });
    await chooseRowAction(user, 'Weekly', 'Edit');
    const form = within(formEl());
    await user.selectOptions(form.getByLabelText(/Schedule authored as/), 'cron');
    await user.type(form.getByLabelText(/Schedule \(cron\)/), '0 2 * * *');
    // Save sends only the recurrence while the builder is selected.
    await user.selectOptions(form.getByLabelText(/Schedule authored as/), 'recurrence');
    await user.click(form.getByRole('button', { name: 'Cancel' }));
    expect(prompt()).toBeNull();
  });
});

/* #1396 OR5 slice 6 — inline validation on the trigger form's own fields; a
   half-typed number or date, which the browser no longer refuses under
   `noValidate`, is refused by the form. Slice 13 keys the mode editors' controls
   as fields too, by the payload path each authors. */
describe('TriggersPage — inline validation (#1396)', () => {
  async function openNew() {
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await user.click(await screen.findByRole('button', { name: /New trigger/i }));
    return { user, form: within(screen.getByRole('form', { name: /Trigger form/i })) };
  }

  it('a refused Save lists name, binding, max and params, focusing the first', async () => {
    const { user, form } = await openNew();
    await user.click(form.getByLabelText(/Enabled/i));
    await user.selectOptions(form.getByLabelText('Concurrency', FIELD), 'parallel');
    await user.type(form.getByLabelText(/Max parallel runs/i), '1.5');
    await user.type(form.getByLabelText('Parameters (JSON)'), '[[1]');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(createMock).not.toHaveBeenCalled();
    const alert = form.getByRole('alert');
    expect(alert).toHaveTextContent('Fix these 4 fields:');
    await waitFor(() => expect(form.getByLabelText('Name')).toHaveFocus());
    expect(form.getByLabelText('Pipeline version')).toHaveAccessibleDescription(
      /must be bound to a pipeline version/,
    );
    await user.click(
      within(alert).getByRole('button', {
        name: 'Max parallel runs: Enter a whole number, 1 or more.',
      }),
    );
    expect(form.getByLabelText(/Max parallel runs/i)).toHaveFocus();
    expect(form.getByLabelText('Parameters (JSON)')).toHaveAttribute('aria-invalid', 'true');

    // Turning Enabled off is a fix for the binding: its line goes at once.
    await user.click(form.getByLabelText(/Enabled/i));
    expect(form.getByLabelText('Pipeline version')).toHaveAttribute('aria-invalid', 'false');
    expect(alert).toHaveTextContent('Fix these 3 fields:');
  });

  it('a server 400 issue on a field lands beside it', async () => {
    createMock.mockRejectedValue(
      new ApiError(400, 'unused', {
        error: 'validation_error',
        issues: [{ path: 'params', message: 'unknown param' }],
      }),
    );
    const { user, form } = await openNew();
    await user.type(form.getByLabelText('Name'), 'Nightly');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    await waitFor(() => expect(form.getByLabelText('Parameters (JSON)')).toHaveFocus());
    expect(form.getByLabelText('Parameters (JSON)')).toHaveAccessibleDescription(/^Unknown param/);
  });

  it('refuses a control the browser could not read, rather than reading it as blank', async () => {
    const { user, form } = await openNew();
    await user.type(form.getByLabelText('Name'), 'Hourly');
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');
    const interval = form.getByLabelText<HTMLInputElement>(/Repeat every/);
    // jsdom has no bad input: give the control the validity Chromium gives `1e`
    // (only `badInput` is read).
    Object.defineProperty(interval, 'validity', { configurable: true, value: { badInput: true } });
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(createMock).not.toHaveBeenCalled();
    expect(form.getByRole('alert')).toHaveTextContent(/is not a complete number\. Finish it/);
    expect(interval).toHaveFocus();
  });

  it('a mode editor refusal sits beside its control, and Save focuses it', async () => {
    const { user, form } = await openNew();
    await user.type(form.getByLabelText('Name'), 'Weekly');
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');
    await user.selectOptions(form.getByLabelText('Frequency'), 'week');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(createMock).not.toHaveBeenCalled();
    const days = form.getByRole('group', { name: /Days of week/ });
    expect(days).toHaveAttribute('data-invalid');
    expect(days).toHaveAccessibleDescription(/requires `weekDays`/);
    expect(form.getByRole('alert')).toHaveTextContent('Days of week:');
    await waitFor(() => expect(form.getByRole('checkbox', { name: 'Sun' })).toHaveFocus());

    // Ticking a day is the fix: the line goes at once.
    await user.click(form.getByRole('checkbox', { name: 'Mon' }));
    expect(days).not.toHaveAttribute('data-invalid');
  });

  it('a bad Hours entry is shown beside Hours once the field is left', async () => {
    const { user, form } = await openNew();
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');
    await user.selectOptions(form.getByLabelText('Frequency'), 'day');
    const hours = form.getByLabelText(/^Hours/);
    await user.type(hours, '9, x');
    // Typing never raises a check; leaving the field does.
    expect(hours).toHaveAttribute('aria-invalid', 'false');
    await user.tab();
    expect(hours).toHaveAttribute('aria-invalid', 'true');
    expect(hours).toHaveAccessibleDescription(/'x' is not a whole number/);
  });

  it('a disabled tumbling trigger with a half-filled window is still refused, on the field', async () => {
    const { user, form } = await openNew();
    await user.type(form.getByLabelText('Name'), 'Windows');
    await user.selectOptions(form.getByLabelText('Mode'), 'tumbling');
    await user.type(form.getByLabelText(/Retry a failed window/), '2');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(createMock).not.toHaveBeenCalled();
    const start = form.getByLabelText(/Start time/);
    expect(start).toHaveAttribute('aria-invalid', 'true');
    expect(start).toHaveAccessibleDescription(/needs a start time/);
  });

  it('an enabled event trigger with no name is refused beside the Event field', async () => {
    const { user, form } = await openNew();
    await user.click(form.getByLabelText(/Enabled/i));
    await user.selectOptions(form.getByLabelText('Mode'), 'event');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(createMock).not.toHaveBeenCalled();
    expect(form.getByLabelText('Event')).toHaveAccessibleDescription(/must carry an event name/);
  });

  /** Add window `n` and type its bounds. */
  const addWindow = async (
    user: ReturnType<typeof userEvent.setup>,
    form: ReturnType<typeof within>,
    n: number,
    start: string,
    end: string,
  ) => {
    await user.click(form.getByRole('button', { name: 'Add window' }));
    await user.type(form.getByLabelText(`Window ${n} start`), start);
    await user.type(form.getByLabelText(`Window ${n} end`), end);
  };

  it('a run window the scheduler cannot read is refused on the faulty ROW, and Save focuses it', async () => {
    const { user, form } = await openNew();
    await user.type(form.getByLabelText('Name'), 'Windowed');
    await addWindow(user, form, 1, '09:00', '17:00');
    await addWindow(user, form, 2, '25:00', '26:00');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(createMock).not.toHaveBeenCalled();
    const start2 = form.getByLabelText('Window 2 start');
    // Window 2's own control, not the list's first one (Window 1 start).
    await waitFor(() => expect(start2).toHaveFocus());
    expect(start2).toHaveAttribute('aria-invalid', 'true');
    expect(start2).toHaveAccessibleDescription(/24-hour UTC time/);
    expect(form.getByLabelText('Window 2 end')).toHaveAttribute('aria-invalid', 'true');
    expect(form.getByLabelText('Window 1 start')).toHaveAttribute('aria-invalid', 'false');
    expect(form.getByRole('group', { name: 'Run windows (UTC)' })).not.toHaveAttribute(
      'data-invalid',
    );
    expect(form.getByRole('alert')).toHaveTextContent('Window 2 start:');
  });

  it('a window restricted to no day is refused on its Days group', async () => {
    const { user, form } = await openNew();
    await user.type(form.getByLabelText('Name'), 'Windowed');
    await addWindow(user, form, 1, '09:00', '17:00');
    await user.click(form.getByRole('checkbox', { name: 'Only on selected days' }));
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    expect(createMock).not.toHaveBeenCalled();
    const days = form.getByRole('group', { name: 'Window 1 days (UTC)' });
    expect(days).toHaveAttribute('data-invalid');
    expect(days).toHaveAccessibleDescription(/select at least one day/);
    await waitFor(() => expect(within(days).getByRole('checkbox', { name: 'Sun' })).toHaveFocus());
  });

  it('a server 400 issue on a run window row lands beside that row', async () => {
    createMock.mockRejectedValue(
      new ApiError(400, 'unused', {
        error: 'validation_error',
        issues: [{ path: 'runWindows.1.end', message: 'not a supported end' }],
      }),
    );
    const { user, form } = await openNew();
    await user.type(form.getByLabelText('Name'), 'Windowed');
    for (const n of [1, 2]) await addWindow(user, form, n, '09:00', '17:00');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    const end2 = form.getByLabelText('Window 2 end');
    await waitFor(() => expect(end2).toHaveFocus());
    expect(end2).toHaveAccessibleDescription(/^Not a supported end/);
    expect(form.getByLabelText('Window 1 end')).toHaveAttribute('aria-invalid', 'false');
  });

  it('removing a window moves a held server refusal up with its row', async () => {
    createMock.mockRejectedValue(
      new ApiError(400, 'unused', {
        error: 'validation_error',
        issues: [{ path: 'runWindows.1.end', message: 'not a supported end' }],
      }),
    );
    const { user, form } = await openNew();
    await user.type(form.getByLabelText('Name'), 'Windowed');
    for (const n of [1, 2, 3]) await addWindow(user, form, n, '09:00', '17:00');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    await waitFor(() =>
      expect(form.getByLabelText('Window 2 end')).toHaveAttribute('aria-invalid', 'true'),
    );

    // Window 2 is now Window 1, and its refusal goes with it; the row that moved
    // into the second place (window 3) was never refused.
    await user.click(form.getByRole('button', { name: 'Remove window 1' }));
    expect(form.getByLabelText('Window 1 end')).toHaveAccessibleDescription(/^Not a supported end/);
    expect(form.getByLabelText('Window 2 end')).toHaveAttribute('aria-invalid', 'false');
  });

  it('removing a window moves a shown check up with its row, and drops the removed one', async () => {
    const { user, form } = await openNew();
    await user.type(form.getByLabelText('Name'), 'Windowed');
    await addWindow(user, form, 1, '25:00', '17:00');
    await addWindow(user, form, 2, '09:00', '17:00');
    await addWindow(user, form, 3, '12:00', '12:00');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));
    await waitFor(() =>
      expect(form.getByLabelText('Window 3 end')).toHaveAttribute('aria-invalid', 'true'),
    );

    await user.click(form.getByRole('button', { name: 'Remove window 2' }));
    // Window 3 is now Window 2 and still wrong: its error stays on screen.
    expect(form.getByLabelText('Window 2 end')).toHaveAccessibleDescription(/are equal/);
    expect(form.getByLabelText('Window 1 start')).toHaveAttribute('aria-invalid', 'true');
  });

  it('a server 400 issue on a mode editor path lands beside its control', async () => {
    createMock.mockRejectedValue(
      new ApiError(400, 'unused', {
        error: 'validation_error',
        issues: [{ path: 'recurrence.schedule.hours', message: 'not a supported hour' }],
      }),
    );
    const { user, form } = await openNew();
    await user.type(form.getByLabelText('Name'), 'Daily');
    await user.selectOptions(form.getByLabelText('Mode'), 'schedule');
    await user.selectOptions(form.getByLabelText('Frequency'), 'day');
    await user.type(form.getByLabelText(/^Hours/), '9');
    await user.click(form.getByRole('button', { name: /Create trigger/i }));

    const hours = form.getByLabelText(/^Hours/);
    await waitFor(() => expect(hours).toHaveFocus());
    expect(hours).toHaveAccessibleDescription('Not a supported hour');
  });

  it('on an edit, a server 400 issue on the name lands beside it', async () => {
    updateMock.mockRejectedValue(
      new ApiError(400, 'unused', {
        error: 'validation_error',
        issues: [{ path: 'name', message: 'too long' }],
      }),
    );
    listTriggersMock.mockResolvedValue([trigger({ name: 'Nightly' })]);
    const user = userEvent.setup();
    renderWithDataRouter(<TriggersPage />);
    await chooseRowAction(user, 'Nightly', 'Edit');
    const form = within(screen.getByRole('form', { name: /Trigger form/i }));
    await user.click(form.getByRole('button', { name: /Save changes/i }));

    await waitFor(() => expect(form.getByLabelText('Name')).toHaveFocus());
    expect(form.getByLabelText('Name')).toHaveAccessibleDescription('Too long');
    expect(form.getByRole('alert')).toHaveTextContent('Fix this field:Name: too long');
  });
});

describe('TriggersPage — ?pipeline= filter (#1476)', () => {
  const other: Pipeline = { ...pipeline, id: 'pl_2', resourceId: 'res_pl2', name: 'Other' };
  const otherVersion: PipelineVersion = {
    ...version,
    id: 'plv_9',
    resourceId: 'res_plv9',
    pipelineId: 'pl_2',
  };

  beforeEach(() => {
    listAllVersionsMock.mockResolvedValue([
      { pipeline, version },
      { pipeline: other, version: otherVersion },
    ]);
    listTriggersMock.mockResolvedValue([
      trigger(),
      trigger({ id: 'trg_2', resourceId: 'res_trg2', name: 'Theirs', pipelineVersionId: 'plv_9' }),
      trigger({ id: 'trg_3', resourceId: 'res_trg3', name: 'Unbound', pipelineVersionId: null }),
    ]);
  });

  it('lists only the triggers bound to that pipeline’s versions, and links back to all', async () => {
    const { router } = renderWithDataRouter(<TriggersPage />, '/manage/triggers?pipeline=pl_1');
    expect(await screen.findByText('Nightly')).toBeInTheDocument();
    expect(screen.queryByText('Theirs')).toBeNull();
    expect(screen.queryByText('Unbound')).toBeNull();
    const note = screen.getByTestId('trigger-pipeline-filter');
    expect(note).toHaveTextContent('Showing the triggers of My pipeline.');

    fireEvent.click(within(note).getByRole('link', { name: 'Show all triggers' }));
    expect(await screen.findByText('Theirs')).toBeInTheDocument();
    expect(screen.getByText('Unbound')).toBeInTheDocument();
    expect(router.state.location.search).toBe('');
  });

  it('says so when that pipeline has no triggers', async () => {
    renderWithDataRouter(<TriggersPage />, '/manage/triggers?pipeline=pl_none');
    expect(
      await screen.findByText('No triggers are bound to this pipeline yet.'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('trigger-pipeline-filter')).toHaveTextContent(
      'Showing the triggers of one pipeline.',
    );
    expect(screen.queryByText('Nightly')).toBeNull();
  });
});
