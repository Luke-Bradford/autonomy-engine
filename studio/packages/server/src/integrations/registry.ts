import Database from 'better-sqlite3';
import {
  CONNECTION_KINDS,
  CONNECTION_KIND_LABELS,
  DATASET_KIND_LABELS,
  SAVED_DATASET_KINDS,
  datasetKindIsImplemented,
  type IntegrationConcern,
  type IntegrationScope,
} from '@autonomy-studio/shared';

/**
 * #1418 OR25 — how an option's installed version is read:
 * - `command` — run it (`git --version`) and read the first dotted number;
 * - `builtin` — read in-process (node's own version, the linked SQLite);
 * - `package` — the version of an npm package the server ships with.
 */
export type IntegrationProbe =
  | { kind: 'command'; command: string; args: readonly string[] }
  | { kind: 'builtin'; read: () => string | null }
  | { kind: 'package'; name: string };

export interface IntegrationOptionDef {
  id: string;
  label: string;
  probe?: IntegrationProbe;
  supportedRange?: string;
  changelogUrl?: string;
  /**
   * Whether a workspace may turn it off. Only where turning it off takes
   * effect somewhere (the connection kind gallery); elsewhere a switch that
   * does nothing would be a lie.
   */
  canDisable: boolean;
}

export interface IntegrationConcernDef {
  concern: IntegrationConcern;
  label: string;
  /** `null` for a set with no one default (host tools, connection kinds). */
  defaultOption: string | null;
  scopes: readonly IntegrationScope[];
  byo: string | null;
  options: readonly IntegrationOptionDef[];
}

const sqliteVersion = (): string | null => {
  const db = new Database(':memory:');
  try {
    return (db.prepare('select sqlite_version() as v').get() as { v: string }).v;
  } finally {
    db.close();
  }
};

const SQLITE: IntegrationOptionDef = {
  id: 'sqlite',
  label: 'SQLite',
  probe: { kind: 'builtin', read: sqliteVersion },
  supportedRange: '>=3.35',
  changelogUrl: 'https://www.sqlite.org/changes.html',
  canDisable: false,
};

const POSTGRES_DRIVER: IntegrationOptionDef = {
  id: 'postgres',
  label: 'PostgreSQL (pg driver)',
  probe: { kind: 'package', name: 'pg' },
  supportedRange: '>=8',
  changelogUrl: 'https://github.com/brianc/node-postgres/blob/master/CHANGELOG.md',
  canDisable: false,
};

const COMMAND = (command: string): IntegrationProbe => ({
  kind: 'command',
  command,
  args: ['--version'],
});

/**
 * The one registry. A concern added here appears on the Integrations page
 * with its default, override and version status; a new option needs a probe
 * test case (`__tests__/probe.test.ts` refuses a probed option without one).
 */
export const INTEGRATION_REGISTRY: readonly IntegrationConcernDef[] = [
  {
    concern: 'connection_kinds',
    label: 'Connection kinds',
    defaultOption: null,
    scopes: ['workspace'],
    byo: 'A custom connector over HTTP: an HTTP connection pointed at your endpoint.',
    options: CONNECTION_KINDS.map((kind) => ({
      id: kind,
      label: CONNECTION_KIND_LABELS[kind],
      canDisable: true,
      ...(kind === 'postgres' ? { probe: POSTGRES_DRIVER.probe, supportedRange: '>=8' } : {}),
      ...(kind === 'sqlite' ? { probe: SQLITE.probe, supportedRange: SQLITE.supportedRange } : {}),
    })),
  },
  {
    concern: 'dataset_formats',
    label: 'Dataset formats',
    defaultOption: 'delimited',
    scopes: ['workspace'],
    byo: null,
    options: SAVED_DATASET_KINDS.filter(datasetKindIsImplemented).map((kind) => ({
      id: kind,
      label: DATASET_KIND_LABELS[kind],
      canDisable: false,
      ...(kind === 'parquet'
        ? {
            probe: { kind: 'package', name: 'hyparquet' } as const,
            changelogUrl: 'https://github.com/hyparam/hyparquet/releases',
          }
        : {}),
    })),
  },
  {
    concern: 'script_runtimes',
    label: 'Script runtimes',
    defaultOption: 'sqlite',
    scopes: ['workspace'],
    byo: null,
    options: [SQLITE, POSTGRES_DRIVER],
  },
  {
    concern: 'transform_engines',
    label: 'Transform engines',
    defaultOption: 'sqlite',
    scopes: ['workspace'],
    byo: null,
    options: [SQLITE],
  },
  {
    concern: 'alert_channels',
    label: 'Alert channels',
    defaultOption: 'webhook',
    scopes: ['workspace'],
    byo: 'Any HTTP endpoint: add a webhook with its URL.',
    options: [{ id: 'webhook', label: 'Webhook', canDisable: false }],
  },
  {
    concern: 'storage_backends',
    label: 'Storage backends',
    defaultOption: 'fs',
    scopes: ['workspace'],
    byo: null,
    options: (['fs', 's3', 'azure_blob', 'gcs'] as const).map((kind) => ({
      id: kind,
      label: CONNECTION_KIND_LABELS[kind],
      canDisable: false,
    })),
  },
  {
    concern: 'llm_providers',
    label: 'LLM providers',
    defaultOption: 'anthropic_api',
    scopes: ['workspace'],
    byo: 'Any OpenAI-compatible server: an OpenAI API connection with its base URL.',
    options: [
      { id: 'anthropic_api', label: CONNECTION_KIND_LABELS.anthropic_api, canDisable: false },
      { id: 'openai_api', label: CONNECTION_KIND_LABELS.openai_api, canDisable: false },
      {
        id: 'ollama',
        label: CONNECTION_KIND_LABELS.ollama,
        probe: COMMAND('ollama'),
        changelogUrl: 'https://github.com/ollama/ollama/releases',
        canDisable: false,
      },
      {
        id: 'claude_cli',
        label: 'Claude Code CLI',
        probe: COMMAND('claude'),
        changelogUrl: 'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md',
        canDisable: false,
      },
      {
        id: 'codex_cli',
        label: 'Codex CLI',
        probe: COMMAND('codex'),
        changelogUrl: 'https://github.com/openai/codex/releases',
        canDisable: false,
      },
    ],
  },
  {
    concern: 'quota_providers',
    label: 'Quota providers',
    defaultOption: 'claude',
    scopes: ['workspace'],
    byo: null,
    options: [
      { id: 'claude', label: 'Claude account', canDisable: false },
      { id: 'codex', label: 'Codex account', canDisable: false },
    ],
  },
  {
    concern: 'host_tools',
    label: 'Host tools',
    defaultOption: null,
    scopes: ['workspace'],
    byo: null,
    options: [
      {
        id: 'node',
        label: 'Node.js',
        probe: { kind: 'builtin', read: () => process.versions.node },
        supportedRange: '>=22',
        changelogUrl: 'https://nodejs.org/en/blog/release',
        canDisable: false,
      },
      {
        id: 'git',
        label: 'Git',
        probe: COMMAND('git'),
        supportedRange: '>=2.30',
        changelogUrl: 'https://github.com/git/git/tree/master/Documentation/RelNotes',
        canDisable: false,
      },
      {
        id: 'python',
        label: 'Python',
        probe: COMMAND('python3'),
        supportedRange: '>=3.10',
        changelogUrl: 'https://docs.python.org/3/whatsnew/changelog.html',
        canDisable: false,
      },
      {
        id: 'uv',
        label: 'uv',
        probe: COMMAND('uv'),
        changelogUrl: 'https://github.com/astral-sh/uv/blob/main/CHANGELOG.md',
        canDisable: false,
      },
    ],
  },
];

export function concernDef(concern: IntegrationConcern): IntegrationConcernDef {
  const def = INTEGRATION_REGISTRY.find((c) => c.concern === concern);
  if (def === undefined) throw new Error(`no registered integration concern ${concern}`);
  return def;
}
