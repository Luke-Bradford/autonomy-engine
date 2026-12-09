import type { z } from 'zod';
import {
  AccountQuotaDisplayStateSchema,
  AccountQuotaStateSchema,
  ActivePipelineVersionResponseSchema,
  ActivityRunsResponseSchema,
  AiActivitySnapshotSchema,
  AlertChannelCreateBodySchema,
  AlertChannelPatchBodySchema,
  AlertRuleCreateBodySchema,
  AlertRulePatchBodySchema,
  AppSettingsSchema,
  BackupFileSchema,
  BackupStatusSchema,
  BuildInfoSchema,
  CommitWorkspaceGitBodySchema,
  CompleteExternalWaitBodySchema,
  ConnectWorkspaceGitBodySchema,
  ConnectionDependentsResponseSchema,
  ConnectionProbeResultSchema,
  ConnectionPublicSchema,
  CopyPreviewRequestSchema,
  CopyPreviewResultSchema,
  CreatePipelineVersionBodySchema,
  DatasetPreviewRequestSchema,
  DatasetPreviewResultSchema,
  DatasetSchemaResultSchema,
  DatasetSheetsResultSchema,
  DatasetSniffRequestSchema,
  DatasetSniffResultSchema,
  DatasetTablesRequestSchema,
  DatasetTablesResultSchema,
  DebugRunRequestSchema,
  DebugRunResultSchema,
  DemoRemoveResponseSchema,
  DemoSeedResponseSchema,
  DemoStatusSchema,
  FireRequestSchema,
  FireResultSchema,
  GlobalParamCreateBodySchema,
  GlobalParamPatchBodySchema,
  HelloSchema,
  HomeSummarySchema,
  IntegrationChoicesPutBodySchema,
  IntegrationChoicesSchema,
  IntegrationsResponseSchema,
  ManualRunRequestSchema,
  NameSearchQuerySchema,
  PaginationQuerySchema,
  PipelineBundleExportBodySchema,
  PipelineDependentsResponseSchema,
  PipelineDraftBodySchema,
  PipelineSummariesResponseSchema,
  PipelineValidationSchema,
  PipelineVersionBindingsSchema,
  PipelineVersionStatesResponseSchema,
  PipelineVersionSummariesResponseSchema,
  PublishPipelineBodySchema,
  PublishPipelineResultSchema,
  RerunAcceptedSchema,
  RerunFromActivityRequestSchema,
  RerunRequestSchema,
  RunAnnotationsResponseSchema,
  RunCancelAcceptedSchema,
  RunDetailSchema,
  RunsPaginationQuerySchema,
  SecretPublicSchema,
  SecretRotateBodySchema,
  SecretWriteBodySchema,
  SetWorkingBranchBodySchema,
  SetWorkspaceGitTokenBodySchema,
  TriggerCreateBodySchema,
  TriggerNextFireListSchema,
  TriggerPublicSchema,
  TriggerResolvedVersionListSchema,
  TriggerWriteBodySchema,
  UpdateStatusSchema,
  UpdateProgressSchema,
  ApplyUpdateBodySchema,
  WorkspaceSettingsPutBodySchema,
  WorkspaceSettingsResponseSchema,
} from '@autonomy-studio/shared';
import {
  ConnectionWriteBodySchema,
  ProbeDraftBodySchema,
  ProbeSavedBodySchema,
} from '../routes/connections.js';
import { DatasetSheetsBodySchema, DatasetWriteBodySchema } from '../routes/datasets.js';
import { PublishEventSchema } from '../routes/events.js';
import { ImportQuerySchema } from '../routes/import.js';
import { AiActivityQuerystringSchema, ExternalActivityBodySchema } from '../routes/monitor.js';
import {
  ListPipelinesQuerystringSchema,
  ListVersionsQuerystringSchema,
  PipelinePatchBodySchema,
  PipelineWriteBodySchema,
} from '../routes/pipelines.js';
import { ListRunsQuerystringSchema, RunPurgeBodySchema } from '../routes/runs.js';
import { AuditQuerySchema } from '../routes/workspace-audit.js';

/** The spec's groups, in the order a reader meets them. */
export const API_TAGS = [
  'Pipelines',
  'Runs',
  'Triggers',
  'Connections',
  'Datasets',
  'Secrets',
  'Global parameters',
  'Events and webhooks',
  'Alerts',
  'Monitor',
  'Workspace',
  'Workspace git',
  'Operations',
] as const;
export type ApiTag = (typeof API_TAGS)[number];

/** What a successful response carries, when it is not plain JSON. */
export type ApiResponseKind = 'json' | 'csv' | 'download' | 'empty' | 'websocket';

/**
 * #1412 OR21 — one documented route. The schemas are the ones the handler
 * itself validates with, so the spec cannot drift from the server's checks.
 * `response` is set only where the handler's return is typed by a shared schema;
 * elsewhere the spec says "JSON" and nothing more, rather than guess.
 */
export interface ApiOperation {
  summary: string;
  tag: ApiTag;
  body?: z.ZodType;
  /** A query string is always flat, so it must be an object schema. */
  query?: z.ZodObject;
  response?: z.ZodType;
  /** The success status. Defaults to 200, or 204 for an `empty` response. */
  status?: number;
  responseKind?: ApiResponseKind;
}

/** `'<METHOD> <fastify url>'`, e.g. `'GET /api/runs/:id'`. */
export type OperationKey = `${'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'} /${string}`;

const paged = <T extends z.ZodObject>(query: T) => query.extend(PaginationQuerySchema.shape);

/**
 * Every route the server registers, documented. `openapi.test.ts` fails when a
 * registered route has no entry here, or an entry names a route that is gone.
 */
export const API_OPERATIONS: Record<OperationKey, ApiOperation> = {
  // ── Pipelines ──
  'GET /api/pipelines': {
    summary: 'List pipelines, a page at a time',
    tag: 'Pipelines',
    query: paged(ListPipelinesQuerystringSchema.extend(NameSearchQuerySchema.shape)),
  },
  'POST /api/pipelines': {
    summary: 'Create a pipeline',
    tag: 'Pipelines',
    body: PipelineWriteBodySchema,
    status: 201,
  },
  'GET /api/pipelines/version-states': {
    summary: 'The version state of every pipeline',
    tag: 'Pipelines',
    response: PipelineVersionStatesResponseSchema,
  },
  'GET /api/pipelines/version-summaries': {
    summary: 'A summary of every pipeline version',
    tag: 'Pipelines',
    response: PipelineVersionSummariesResponseSchema,
  },
  'GET /api/pipelines/summaries': {
    summary: 'A summary of every pipeline',
    tag: 'Pipelines',
    response: PipelineSummariesResponseSchema,
  },
  'POST /api/pipelines/export': {
    summary: 'Export several pipelines as one bundle',
    tag: 'Pipelines',
    body: PipelineBundleExportBodySchema,
    responseKind: 'download',
  },
  'GET /api/pipelines/:id': { summary: 'Read a pipeline', tag: 'Pipelines' },
  'PATCH /api/pipelines/:id': {
    summary: 'Change a pipeline',
    tag: 'Pipelines',
    body: PipelinePatchBodySchema,
  },
  'DELETE /api/pipelines/:id': {
    summary: 'Delete a pipeline',
    tag: 'Pipelines',
    responseKind: 'empty',
  },
  'GET /api/pipelines/:id/dependents': {
    summary: 'What depends on a pipeline',
    tag: 'Pipelines',
    response: PipelineDependentsResponseSchema,
  },
  'POST /api/pipelines/:id/archive': { summary: 'Archive a pipeline', tag: 'Pipelines' },
  'POST /api/pipelines/:id/restore': { summary: 'Restore an archived pipeline', tag: 'Pipelines' },
  'POST /api/pipelines/:id/publish': {
    summary: 'Make a version the active one',
    tag: 'Pipelines',
    body: PublishPipelineBodySchema,
    response: PublishPipelineResultSchema,
  },
  'GET /api/pipelines/:id/active': {
    summary: 'The active version of a pipeline',
    tag: 'Pipelines',
    response: ActivePipelineVersionResponseSchema,
  },
  'GET /api/pipelines/:id/versions': {
    summary: 'List the versions of a pipeline',
    tag: 'Pipelines',
    query: ListVersionsQuerystringSchema,
  },
  'POST /api/pipelines/:id/versions': {
    summary: 'Save a new version of a pipeline',
    tag: 'Pipelines',
    body: CreatePipelineVersionBodySchema,
    status: 201,
  },
  'GET /api/pipelines/:id/versions/:v': { summary: 'Read one version', tag: 'Pipelines' },
  'GET /api/pipelines/:id/version-bindings': {
    summary: 'Which triggers are bound to which version',
    tag: 'Pipelines',
    response: PipelineVersionBindingsSchema,
  },
  'POST /api/pipelines/:id/runs': {
    summary: 'Start a run by hand',
    tag: 'Pipelines',
    body: ManualRunRequestSchema,
    status: 202,
  },
  'POST /api/pipelines/:id/debug-runs': {
    summary: 'Start a debug run of a draft',
    tag: 'Pipelines',
    body: DebugRunRequestSchema,
    response: DebugRunResultSchema,
    status: 202,
  },
  'POST /api/pipelines/:id/validate': {
    summary: 'Check a draft for problems',
    tag: 'Pipelines',
    body: PipelineDraftBodySchema,
    response: PipelineValidationSchema,
  },
  'GET /api/pipelines/:id/cost': { summary: 'The cost of a pipeline', tag: 'Pipelines' },
  'GET /api/pipelines/:id/export': {
    summary: 'Export a pipeline',
    tag: 'Pipelines',
    responseKind: 'download',
  },

  // ── Runs ──
  'GET /api/runs': {
    summary: 'List runs, a page at a time',
    tag: 'Runs',
    query: ListRunsQuerystringSchema.extend(RunsPaginationQuerySchema.shape),
  },
  'GET /api/runs/export.csv': {
    summary: 'Export the filtered runs as CSV',
    tag: 'Runs',
    query: ListRunsQuerystringSchema,
    responseKind: 'csv',
  },
  'GET /api/runs/annotations': {
    summary: 'Annotations for the runs list',
    tag: 'Runs',
    response: RunAnnotationsResponseSchema,
  },
  'POST /api/runs/purge': {
    summary: 'Delete runs older than the retention window',
    tag: 'Runs',
    body: RunPurgeBodySchema,
  },
  'GET /api/runs/:id': { summary: 'Read a run', tag: 'Runs' },
  'GET /api/runs/:id/detail': {
    summary: 'A run with its activities',
    tag: 'Runs',
    response: RunDetailSchema,
  },
  'GET /api/runs/:id/activity-runs': {
    summary: 'The activity runs inside a run',
    tag: 'Runs',
    response: ActivityRunsResponseSchema,
  },
  'GET /api/runs/:id/events': { summary: 'The event log of a run', tag: 'Runs' },
  'GET /api/runs/:id/events/stream': {
    summary: 'Stream a run’s events (WebSocket upgrade)',
    tag: 'Runs',
    responseKind: 'websocket',
  },
  'GET /api/runs/:id/cost': { summary: 'The cost of a run', tag: 'Runs' },
  'GET /api/runs/:id/diagnostics': { summary: 'Why a run failed', tag: 'Runs' },
  'GET /api/runs/:id/external-waits': {
    summary: 'The external waits a run is paused on',
    tag: 'Runs',
  },
  'POST /api/runs/:id/external-waits/complete': {
    summary: 'Complete an external wait by hand',
    tag: 'Runs',
    body: CompleteExternalWaitBodySchema,
    responseKind: 'empty',
  },
  'POST /api/runs/:id/rerun': {
    summary: 'Run again',
    tag: 'Runs',
    body: RerunRequestSchema,
    status: 202,
  },
  'POST /api/runs/:id/rerun-from-failed': {
    summary: 'Run again from the failed activity',
    tag: 'Runs',
    response: RerunAcceptedSchema,
    status: 202,
  },
  'POST /api/runs/:id/rerun-from-activity': {
    summary: 'Run again from a chosen activity',
    tag: 'Runs',
    body: RerunFromActivityRequestSchema,
    response: RerunAcceptedSchema,
    status: 202,
  },
  'POST /api/runs/:id/cancel': {
    summary: 'Cancel a run',
    tag: 'Runs',
    response: RunCancelAcceptedSchema,
    status: 202,
  },

  // ── Triggers ──
  'GET /api/triggers': { summary: 'List triggers', tag: 'Triggers' },
  'POST /api/triggers': {
    summary: 'Create a trigger',
    tag: 'Triggers',
    body: TriggerCreateBodySchema,
    response: TriggerPublicSchema,
    status: 201,
  },
  'GET /api/triggers/next-fires': {
    summary: 'When each scheduled trigger fires next',
    tag: 'Triggers',
    response: TriggerNextFireListSchema,
  },
  'GET /api/triggers/resolved-versions': {
    summary: 'Which version each trigger runs',
    tag: 'Triggers',
    response: TriggerResolvedVersionListSchema,
  },
  'GET /api/triggers/:id': {
    summary: 'Read a trigger',
    tag: 'Triggers',
    response: TriggerPublicSchema,
  },
  'PATCH /api/triggers/:id': {
    summary: 'Change a trigger',
    tag: 'Triggers',
    body: TriggerWriteBodySchema.partial(),
    response: TriggerPublicSchema,
  },
  'DELETE /api/triggers/:id': {
    summary: 'Delete a trigger',
    tag: 'Triggers',
    responseKind: 'empty',
  },
  'GET /api/triggers/:id/export': {
    summary: 'Export a trigger',
    tag: 'Triggers',
    responseKind: 'download',
  },
  'POST /api/triggers/:id/fire': {
    summary: 'Fire a trigger now',
    tag: 'Triggers',
    body: FireRequestSchema,
    response: FireResultSchema,
    status: 202,
  },
  'POST /api/triggers/:id/webhook-secret': {
    summary: 'Issue a new webhook secret',
    tag: 'Triggers',
  },

  // ── Connections ──
  'GET /api/connections': {
    summary: 'List connections, a page at a time',
    tag: 'Connections',
    query: paged(NameSearchQuerySchema),
  },
  'POST /api/connections': {
    summary: 'Create a connection',
    tag: 'Connections',
    body: ConnectionWriteBodySchema,
    response: ConnectionPublicSchema,
    status: 201,
  },
  'POST /api/connections/test': {
    summary: 'Test a connection that is not saved yet',
    tag: 'Connections',
    body: ProbeDraftBodySchema,
    response: ConnectionProbeResultSchema,
  },
  'GET /api/connections/:id': { summary: 'Read a connection', tag: 'Connections' },
  'PATCH /api/connections/:id': {
    summary: 'Change a connection',
    tag: 'Connections',
    body: ConnectionWriteBodySchema.partial(),
  },
  'DELETE /api/connections/:id': {
    summary: 'Delete a connection',
    tag: 'Connections',
    responseKind: 'empty',
  },
  'GET /api/connections/:id/dependents': {
    summary: 'What uses a connection',
    tag: 'Connections',
    response: ConnectionDependentsResponseSchema,
  },
  'POST /api/connections/:id/test': {
    summary: 'Test a saved connection',
    tag: 'Connections',
    body: ProbeSavedBodySchema,
    response: ConnectionProbeResultSchema,
  },
  'GET /api/connections/:id/export': {
    summary: 'Export a connection',
    tag: 'Connections',
    responseKind: 'download',
  },
  'POST /api/import': {
    summary: 'Import exported resources',
    tag: 'Connections',
    query: ImportQuerySchema,
    status: 201,
  },

  // ── Datasets ──
  'GET /api/datasets': {
    summary: 'List datasets, a page at a time',
    tag: 'Datasets',
    query: paged(NameSearchQuerySchema),
  },
  'POST /api/datasets': {
    summary: 'Create a dataset',
    tag: 'Datasets',
    body: DatasetWriteBodySchema,
    status: 201,
  },
  'POST /api/datasets/sheets': {
    summary: 'List the sheets in a workbook',
    tag: 'Datasets',
    body: DatasetSheetsBodySchema,
    response: DatasetSheetsResultSchema,
  },
  'POST /api/datasets/sniff': {
    summary: 'Guess a file’s format',
    tag: 'Datasets',
    body: DatasetSniffRequestSchema,
    response: DatasetSniffResultSchema,
  },
  'POST /api/datasets/preview': {
    summary: 'Preview a dataset that is not saved yet',
    tag: 'Datasets',
    body: DatasetPreviewRequestSchema,
    response: DatasetPreviewResultSchema,
  },
  'POST /api/datasets/tables': {
    summary: 'List the tables a connection can see',
    tag: 'Datasets',
    body: DatasetTablesRequestSchema,
    response: DatasetTablesResultSchema,
  },
  'POST /api/datasets/copy-preview': {
    summary: 'Preview a copy between datasets',
    tag: 'Datasets',
    body: CopyPreviewRequestSchema,
    response: CopyPreviewResultSchema,
  },
  'GET /api/datasets/:id': { summary: 'Read a dataset', tag: 'Datasets' },
  'PATCH /api/datasets/:id': {
    summary: 'Change a dataset',
    tag: 'Datasets',
    body: DatasetWriteBodySchema.partial(),
  },
  'DELETE /api/datasets/:id': {
    summary: 'Delete a dataset',
    tag: 'Datasets',
    responseKind: 'empty',
  },
  'POST /api/datasets/:id/preview': {
    summary: 'Preview a saved dataset',
    tag: 'Datasets',
    response: DatasetPreviewResultSchema,
  },
  'POST /api/datasets/:id/schema': {
    summary: 'Read a saved dataset’s columns',
    tag: 'Datasets',
    response: DatasetSchemaResultSchema,
  },
  'GET /api/datasets/:id/references': { summary: 'What uses a dataset', tag: 'Datasets' },
  'GET /api/datasets/:id/export': {
    summary: 'Export a dataset',
    tag: 'Datasets',
    responseKind: 'download',
  },

  // ── Secrets ──
  'GET /api/secrets': {
    summary: 'List secrets, a page at a time (never their values)',
    tag: 'Secrets',
    query: paged(NameSearchQuerySchema),
  },
  'POST /api/secrets': {
    summary: 'Store a secret',
    tag: 'Secrets',
    body: SecretWriteBodySchema,
    response: SecretPublicSchema,
    status: 201,
  },
  'PATCH /api/secrets/:id': {
    summary: 'Replace a secret’s value',
    tag: 'Secrets',
    body: SecretRotateBodySchema,
    response: SecretPublicSchema,
  },
  'DELETE /api/secrets/:id': {
    summary: 'Delete a secret',
    tag: 'Secrets',
    responseKind: 'empty',
  },

  // ── Global parameters ──
  'GET /api/global-params': {
    summary: 'List global parameters, a page at a time',
    tag: 'Global parameters',
    query: paged(NameSearchQuerySchema),
  },
  'POST /api/global-params': {
    summary: 'Create a global parameter',
    tag: 'Global parameters',
    body: GlobalParamCreateBodySchema,
    status: 201,
  },
  'PATCH /api/global-params/:id': {
    summary: 'Change a global parameter',
    tag: 'Global parameters',
    body: GlobalParamPatchBodySchema,
  },
  'DELETE /api/global-params/:id': {
    summary: 'Delete a global parameter',
    tag: 'Global parameters',
    responseKind: 'empty',
  },
  'GET /api/global-params/:id/usage': {
    summary: 'Which pipelines use a global parameter',
    tag: 'Global parameters',
  },
  'GET /api/global-params/:id/export': {
    summary: 'Export a global parameter',
    tag: 'Global parameters',
    responseKind: 'download',
  },

  // ── Events and webhooks ──
  'POST /api/events': {
    summary: 'Publish a named event to the triggers that listen for it',
    tag: 'Events and webhooks',
    body: PublishEventSchema,
    status: 202,
  },
  'POST /api/webhooks/:triggerId': {
    summary: 'Deliver a signed webhook to a trigger',
    tag: 'Events and webhooks',
    status: 202,
  },
  'POST /api/external-wait/:token': {
    summary: 'Complete an external wait with its callback token',
    tag: 'Events and webhooks',
    responseKind: 'empty',
  },

  // ── Alerts ──
  'GET /api/alerts/channels': { summary: 'List alert channels', tag: 'Alerts' },
  'POST /api/alerts/channels': {
    summary: 'Create an alert channel',
    tag: 'Alerts',
    body: AlertChannelCreateBodySchema,
    status: 201,
  },
  'GET /api/alerts/channels/:id': { summary: 'Read an alert channel', tag: 'Alerts' },
  'PATCH /api/alerts/channels/:id': {
    summary: 'Change an alert channel',
    tag: 'Alerts',
    body: AlertChannelPatchBodySchema,
  },
  'DELETE /api/alerts/channels/:id': {
    summary: 'Delete an alert channel',
    tag: 'Alerts',
    responseKind: 'empty',
  },
  'GET /api/alerts/rules': { summary: 'List alert rules', tag: 'Alerts' },
  'POST /api/alerts/rules': {
    summary: 'Create an alert rule',
    tag: 'Alerts',
    body: AlertRuleCreateBodySchema,
    status: 201,
  },
  'GET /api/alerts/rules/:id': { summary: 'Read an alert rule', tag: 'Alerts' },
  'PATCH /api/alerts/rules/:id': {
    summary: 'Change an alert rule',
    tag: 'Alerts',
    body: AlertRulePatchBodySchema,
  },
  'DELETE /api/alerts/rules/:id': {
    summary: 'Delete an alert rule',
    tag: 'Alerts',
    responseKind: 'empty',
  },
  'GET /api/alerts/deliveries': {
    summary: 'List alert deliveries, a page at a time',
    tag: 'Alerts',
    query: PaginationQuerySchema,
  },

  // ── Monitor ──
  'GET /api/home': {
    summary: 'The Home page: recent runs, failing pipelines, next fires and setup',
    tag: 'Monitor',
    response: HomeSummarySchema,
  },
  'GET /api/monitor/ai-activity': {
    summary: 'What the AI agents are doing now',
    tag: 'Monitor',
    query: AiActivityQuerystringSchema,
    response: AiActivitySnapshotSchema,
  },
  'POST /api/monitor/external-activity': {
    summary: 'Report activity from an agent outside Studio',
    tag: 'Monitor',
    body: ExternalActivityBodySchema,
  },
  'GET /api/quota': {
    summary: 'The AI accounts’ usage quota',
    tag: 'Monitor',
    response: AccountQuotaStateSchema,
  },
  'GET /api/quota/display': {
    summary: 'The usage quota, shaped for display',
    tag: 'Monitor',
    response: AccountQuotaDisplayStateSchema,
  },

  // ── Workspace ──
  'GET /api/workspace/settings': {
    summary: 'Read the workspace settings',
    tag: 'Workspace',
    response: WorkspaceSettingsResponseSchema,
  },
  'PUT /api/workspace/settings': {
    summary: 'Replace the workspace settings',
    tag: 'Workspace',
    body: WorkspaceSettingsPutBodySchema,
  },
  'GET /api/workspace/integrations': {
    summary: 'The AI tools found on this host, and which are chosen',
    tag: 'Workspace',
    response: IntegrationsResponseSchema,
  },
  'GET /api/workspace/integrations/choices': {
    summary: 'The chosen AI tools',
    tag: 'Workspace',
    response: IntegrationChoicesSchema,
  },
  'PUT /api/workspace/integrations': {
    summary: 'Choose the AI tools',
    tag: 'Workspace',
    body: IntegrationChoicesPutBodySchema,
    response: IntegrationsResponseSchema,
  },
  'GET /api/workspace/audit': {
    summary: 'The workspace audit log, a page at a time',
    tag: 'Workspace',
    query: paged(AuditQuerySchema),
  },
  'GET /api/demo': {
    summary: 'Whether the demo pack is loaded',
    tag: 'Workspace',
    response: DemoStatusSchema,
  },
  'POST /api/demo/seed': {
    summary: 'Load the demo pack',
    tag: 'Workspace',
    response: DemoSeedResponseSchema,
  },
  'DELETE /api/demo': {
    summary: 'Remove the demo pack',
    tag: 'Workspace',
    response: DemoRemoveResponseSchema,
  },

  // ── Workspace git ──
  'GET /api/workspace/git': { summary: 'The workspace’s git link', tag: 'Workspace git' },
  'POST /api/workspace/git': {
    summary: 'Link the workspace to a git repository',
    tag: 'Workspace git',
    body: ConnectWorkspaceGitBodySchema,
    status: 201,
  },
  'DELETE /api/workspace/git': {
    summary: 'Unlink the git repository',
    tag: 'Workspace git',
    responseKind: 'empty',
  },
  'POST /api/workspace/git/fetch': { summary: 'Fetch from the remote', tag: 'Workspace git' },
  'POST /api/workspace/git/commit': {
    summary: 'Commit the workspace',
    tag: 'Workspace git',
    body: CommitWorkspaceGitBodySchema,
  },
  'POST /api/workspace/git/drift': {
    summary: 'What differs from the last commit',
    tag: 'Workspace git',
  },
  'POST /api/workspace/git/divergence': {
    summary: 'How the branch and the remote differ',
    tag: 'Workspace git',
  },
  'POST /api/workspace/git/sync': { summary: 'Bring the branch up to date', tag: 'Workspace git' },
  'POST /api/workspace/git/working-branch': {
    summary: 'Choose the working branch',
    tag: 'Workspace git',
    body: SetWorkingBranchBodySchema,
  },
  'PUT /api/workspace/git/token': {
    summary: 'Store the git host token',
    tag: 'Workspace git',
    body: SetWorkspaceGitTokenBodySchema,
  },
  'DELETE /api/workspace/git/token': {
    summary: 'Forget the git host token',
    tag: 'Workspace git',
  },
  'POST /api/workspace/git/pull-request': {
    summary: 'Open a pull request',
    tag: 'Workspace git',
  },
  'GET /api/workspace/git/pull-request': {
    summary: 'The open pull request',
    tag: 'Workspace git',
  },
  'POST /api/workspace/git/import-preview': {
    summary: 'Preview what an import would change',
    tag: 'Workspace git',
  },
  'POST /api/workspace/git/import': {
    summary: 'Import the repository into the workspace',
    tag: 'Workspace git',
  },

  // ── Operations ──
  'GET /health': { summary: 'Liveness check', tag: 'Operations' },
  'GET /api/hello': {
    summary: 'A greeting, for smoke tests',
    tag: 'Operations',
    response: HelloSchema,
  },
  'GET /api/settings': {
    summary: 'The host’s settings, such as where the master key comes from',
    tag: 'Operations',
    response: AppSettingsSchema,
  },
  'GET /api/version': {
    summary: 'The running build',
    tag: 'Operations',
    response: BuildInfoSchema,
  },
  'GET /api/update/available': {
    summary: 'Whether a newer build is out',
    tag: 'Operations',
    response: UpdateStatusSchema,
  },
  'GET /api/update/status': {
    summary: 'Progress of the last update or rollback request',
    tag: 'Operations',
    response: UpdateProgressSchema,
  },
  'POST /api/update/apply': {
    summary: 'Ask the updater agent to install the latest release',
    tag: 'Operations',
    body: ApplyUpdateBodySchema,
    status: 202,
  },
  'POST /api/update/rollback': {
    summary: 'Ask the updater agent to restore the previous version',
    tag: 'Operations',
    status: 202,
  },
  'GET /api/backups': {
    summary: 'Backup settings, the backups on disk and any staged restore',
    tag: 'Operations',
    response: BackupStatusSchema,
  },
  'POST /api/backups': {
    summary: 'Back up now',
    tag: 'Operations',
    response: BackupFileSchema,
    status: 201,
  },
  'POST /api/backups/:name/restore': {
    summary: 'Stage a restore for the next start',
    tag: 'Operations',
  },
  'DELETE /api/backups/restore': {
    summary: 'Cancel a staged restore',
    tag: 'Operations',
    responseKind: 'empty',
  },
  'GET /api/docs': { summary: 'This OpenAPI 3.1 document', tag: 'Operations' },
};
