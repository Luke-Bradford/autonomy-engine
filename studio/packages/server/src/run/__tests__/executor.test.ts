import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { join } from 'node:path';
import sodium from 'libsodium-wrappers';
import { z } from 'zod';
import {
  BUILTIN_PRICE_TABLE_VERSION,
  buildDedupeKey,
  CATALOG_VERSION,
  DEFAULT_WORKSPACE_SETTINGS,
  SECURE_REDACTED,
  type ActivityCatalog,
  type ActivityCatalogEntry,
  type ConnectionKind,
  type EngineEvent,
  FAILURE_CODES,
  type NewPipelineVersion,
  type Node,
  type PipelineVersion,
  catalog as sharedCatalog,
  getActivity,
  LLM_TOKENS_OUTPUT,
  WARNING_CODES,
  WEB_ACTIVITY_TYPE,
} from '@autonomy-studio/shared';
import { createPipeline } from '../../repo/pipelines.js';
import { insertLegacyVersion } from '../../__tests__/legacy-version.js';
import { createPipelineVersion, getPipelineVersion } from '../../repo/pipeline-versions.js';
import { createRun, getRun } from '../../repo/runs.js';
import { createConnection } from '../../repo/connections.js';
import { createDataset, getDataset, updateDataset } from '../../repo/datasets.js';
import { putWorkspaceSettings } from '../../repo/workspace-settings.js';
import { rowsOf } from '../../connectors/__tests__/sqlite-fixtures.js';
import { createSecret } from '../../repo/secrets.js';
import { encrypt } from '../../secrets/secrets.js';
import { freshDb } from '../../repo/__tests__/helpers.js';
import { startRun, type DocResolver, type ExecutorCommand, type RetryAlarms } from '../driver.js';
import { refuseToArm, stubAlarms } from './stub-alarms.js';
import { reconcileOnBoot } from '../reconcile.js';
import { loadEngineEvents } from '../events.js';
import {
  acquireCopyWatermark,
  copyFilesWatermarkKey,
  copyWatermarkKey,
} from '../copy-watermark.js';
import { COPY_FILES_SETTLE_MS } from '../../connectors/fs-files-copy.js';
import { until } from '../../__tests__/poll-until.js';
import { DatasetIoError } from '../../connectors/dataset-io-error.js';
import {
  createExecutor,
  INLINE_ROWS_ADDRESS_STORE,
  MAX_ADAPTER_RESPONSE_BYTES,
  PREFLIGHT_STORE_CONCURRENCY,
} from '../executor.js';
import { loopbackCallbackWarning } from '../../webhooks/external-wait-token.js';
import { createRunCancels } from '../cancel.js';
import { ACTIVITY_TIMEOUT_REASON } from '../timeout.js';
import { createRunDrives } from '../drives.js';
import { createAlarmClock } from '../../scheduler/alarms.js';
import { createRetryAlarmHandler } from '../../scheduler/retry-alarm.js';
import { silentLog } from '../../scheduler/__tests__/testLog.js';
import { getWakeupByKey } from '../../repo/scheduled-wakeups.js';
import type { ChildRuns } from '../child.js';
import { createConnectorRegistry, type ConnectorRegistry } from '../../connectors/registry.js';
import { connections } from '../../db/schema.js';
import { and, eq } from 'drizzle-orm';
import { runEvents } from '../../db/schema.js';
import {
  getConnectionQuotaResetEpoch,
  recordConnectionQuotaExhaustion,
} from '../../repo/connection-quota.js';
import type { ActivityEvent, ConnectorAdapter } from '../../connectors/types.js';
import type { Supervisor } from '../../workers/process-supervisor.js';
import { STUB_SAVE_CATALOG } from '../../__tests__/stub-catalog.js';

type Db = ReturnType<typeof freshDb>['db'];

// A no-op supervisor: no test drives a real subprocess, so its spawn/reap are
// never called — it only satisfies the registry's dependency shape. (The one
// place the REAL `agent_cli` adapter runs, `realAgentCliAdapter`, injects its own
// stub supervisor rather than this one.)
const noopSupervisor: Supervisor = {
  spawnSupervised: () => {
    throw new Error('noopSupervisor.spawnSupervised should not be called in these tests');
  },
  reapAllSupervised: () => Promise.resolve(),
};
const testRegistry = (): ConnectorRegistry =>
  createConnectorRegistry({ supervisor: noopSupervisor });

let KEY: Uint8Array;
beforeAll(async () => {
  await sodium.ready;
  KEY = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// --- fixtures --------------------------------------------------------------

let seq = 0;
function httpNode(
  id: string,
  connectionId: string | undefined,
  config: Record<string, unknown>,
): Node {
  seq += 1;
  // #1480 — a bare `http_request` no longer saves: it needs a `url`. A test that
  // names one in `config` keeps it; every other fixture gets this inert default.
  return {
    id,
    type: 'http_request',
    config: { url: 'https://example.test/x', ...config },
    connectionId,
    position: { x: seq, y: 0 },
  };
}

function seedVersion(
  db: Db,
  nodes: Node[],
  params: NewPipelineVersion['params'] = [],
  edges: NewPipelineVersion['edges'] = [],
): string {
  const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
  const input: NewPipelineVersion = {
    pipelineId: pipeline.id,
    params,
    outputs: [],
    nodes,
    edges,
    catalogVersion: CATALOG_VERSION,
  };
  return createPipelineVersion(db, input, { catalog: STUB_SAVE_CATALOG }).id;
}

/**
 * #1480 — a version inserted WITHOUT the save gate, as one saved before it. For a
 * test of a dispatch-time refusal (unknown type, bad config) the gate now stops
 * the doc ever being saved, yet such versions still reach the executor.
 */
function seedLegacyVersion(db: Db, nodes: Node[]): string {
  const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
  return insertLegacyVersion(db, {
    pipelineId: pipeline.id,
    params: [],
    outputs: [],
    nodes,
    edges: [],
    catalogVersion: CATALOG_VERSION,
  }).id;
}

function seedRun(db: Db, pvId: string) {
  return createRun(db, {
    ownerId: 'local',
    pipelineVersionId: pvId,
    triggerId: null,
    parentRunId: null,
    params: {},
  });
}

function resolveDocFor(db: Db): DocResolver {
  return (id) => {
    const pv = getPipelineVersion(db, id);
    if (pv === null) throw new Error(`no pv ${id}`);
    return pv;
  };
}

function deps(
  db: Db,
  over: {
    adapters?: ConnectorRegistry;
    concurrency?: number;
    copyConcurrency?: number;
    masterKey?: Uint8Array;
    catalog?: ActivityCatalog;
    now?: () => number;
    alarms?: RetryAlarms;
    armDeadline?: (ms: number, fire: () => void) => () => void;
    publicBaseUrl?: string;
  } = {},
) {
  const resolveDoc = resolveDocFor(db);
  return {
    db,
    resolveDoc,
    executor: createExecutor({
      db,
      masterKey: over.masterKey ?? KEY,
      resolveDoc,
      adapters: over.adapters ?? testRegistry(),
      concurrency: over.concurrency,
      copyConcurrency: over.copyConcurrency,
      catalog: over.catalog,
      now: over.now,
      armDeadline: over.armDeadline,
      publicBaseUrl: over.publicBaseUrl,
    }),
    // The same clock the executor gate reads also drives a retry's `dueAt`, so a
    // gate-armed retry lands deterministically in the `now`-injecting tests.
    now: over.now,
    // Default: no doc declares `policy.retry`, so no `scheduleRetry` can be emitted
    // and nothing should ever arm — say so rather than accepting one silently. A
    // test that DOES exercise the retry path passes a real `stubAlarms`.
    alarms: over.alarms ?? refuseToArm,
  };
}

/** A connection whose plaintext secret is encrypted at rest (real crypto). */
async function seedConnection(
  db: Db,
  kind: ConnectionKind,
  config: Record<string, unknown>,
  plaintextSecret: string | null,
): Promise<string> {
  let secretRef: string | null = null;
  if (plaintextSecret !== null) {
    const ref = `ref-${(seq += 1)}`;
    createSecret(db, { ref, ciphertext: await encrypt(plaintextSecret, KEY) });
    secretRef = ref;
  }
  return createConnection(db, { ownerId: 'local', name: 'C', kind, config, secretRef }).id;
}

/** A fake adapter for `http`, so taxonomy/cap/ordering tests need no real fetch. */
function fakeHttpAdapter(run: ConnectorAdapter['runActivity']): ConnectorRegistry {
  const adapter: ConnectorAdapter = {
    kind: 'http',
    configSchema: testRegistry().get('http')!.configSchema,
    testConnection: () => Promise.resolve({ ok: true, probed: 'config' }),
    runActivity: run,
  };
  return new Map([['http', adapter]]);
}

function eventTypes(db: Db, runId: string): string[] {
  return loadEngineEvents(db, runId).map((e) => e.type);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A promise a test opens by hand — holds an adapter mid-stream (#1135). */
function gate(): { held: Promise<void>; open: () => void } {
  let open!: () => void;
  const held = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { held, open };
}

// --- tests -----------------------------------------------------------------

describe('createExecutor — happy path (real http adapter, mocked fetch)', () => {
  it('dispatches (idempotent:false) then succeeds with the adapter outputs', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new TextEncoder().encode('BODY'), {
        status: 200,
        headers: new Headers({ 'x-h': '1' }),
      }),
    );

    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y' })]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('success');
    const events = loadEngineEvents(db, run.id);
    const dispatched = events.find((e) => e.type === 'node.dispatched');
    expect(dispatched).toMatchObject({ nodeId: 'n1', idempotent: false });
    const succeeded = events.find((e) => e.type === 'node.succeeded');
    expect(succeeded).toMatchObject({
      outputs: { status: 200, body: 'BODY', headers: { 'x-h': '1' } },
    });
    expect(getRun(db, run.id)?.status).toBe('success');
  });
});

describe('createExecutor — activity.metered (#2 L2 usage capture)', () => {
  it('maps a metered ActivityEvent to a durable activity.metered event, before node.succeeded', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    // An explicit empty output contract so a `succeeded{outputs:{}}` from the fake
    // adapter validates — this test is about the metering event, not http outputs.
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'metered',
        usage: {
          provider: 'anthropic_api',
          model: 'claude-opus-4-8',
          inputTokens: 3,
          outputTokens: 9,
          meteringStatus: 'metered',
        },
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    const state = await startRun(deps(db, { adapters }), run);

    expect(state.status).toBe('success');
    const events = loadEngineEvents(db, run.id);
    const types = events.map((e) => e.type);
    // The metered fact is durable AND ordered before the terminal node.succeeded.
    expect(types).toContain('activity.metered');
    expect(types.indexOf('activity.metered')).toBeLessThan(types.indexOf('node.succeeded'));
    expect(events.find((e) => e.type === 'activity.metered')).toMatchObject({
      runId: run.id,
      nodeId: 'n1',
      provider: 'anthropic_api',
      model: 'claude-opus-4-8',
      inputTokens: 3,
      outputTokens: 9,
      meteringStatus: 'metered',
    });
  });

  it('OR9 streams the running token totals after each metered response, before node.succeeded', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const usage = (inputTokens?: number, outputTokens?: number) =>
      ({
        type: 'metered',
        usage: {
          provider: 'anthropic_api',
          model: 'claude-opus-4-8',
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          meteringStatus:
            inputTokens !== undefined && outputTokens !== undefined ? 'metered' : 'unknown',
        },
      }) satisfies ActivityEvent;
    const adapters = fakeHttpAdapter(async function* () {
      yield usage(3, 9); // a tool round
      yield usage(); // a response that reported no tokens: no line
      yield usage(5); // a partial report still counts what it reported
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    await startRun(deps(db, { adapters }), run);

    const events = loadEngineEvents(db, run.id);
    const lines = events.filter((e) => e.type === 'node.output' && e.name === LLM_TOKENS_OUTPUT);
    expect(lines.map((e) => (e as { value: unknown }).value)).toEqual([
      { responses: 1, inputTokens: 3, outputTokens: 9 },
      { responses: 3, inputTokens: 8, outputTokens: 9 },
    ]);
    const types = events.map((e) => e.type);
    expect(types.lastIndexOf('node.output')).toBeLessThan(types.indexOf('node.succeeded'));
  });

  it('OR9 streams no token line for a spend fact without counts (a CLI agent)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'metered',
        usage: { provider: 'claude_cli', model: 'opus', meteringStatus: 'unpriced' },
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    await startRun(deps(db, { adapters }), run);

    const types = loadEngineEvents(db, run.id).map((e) => e.type);
    expect(types).toContain('activity.metered');
    expect(types).not.toContain('node.output');
  });

  it('OMITS token fields on the engine event when meteringStatus is unknown', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    // An explicit empty output contract so a `succeeded{outputs:{}}` from the fake
    // adapter validates — this test is about the metering event, not http outputs.
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'metered',
        usage: { provider: 'ollama', model: 'llama3', meteringStatus: 'unknown' },
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    await startRun(deps(db, { adapters }), run);

    const metered = loadEngineEvents(db, run.id).find((e) => e.type === 'activity.metered');
    // Absent counts are OMITTED, not stored as `undefined`/`0` — the stored event
    // matches the schema's `.optional()` shape, and `meteringStatus` flags the gap.
    expect(metered).not.toHaveProperty('inputTokens');
    expect(metered).not.toHaveProperty('outputTokens');
    expect(metered).toMatchObject({
      provider: 'ollama',
      model: 'llama3',
      meteringStatus: 'unknown',
    });
  });

  it('L14: meteringStatus=unpriced SUPPRESSES all price fields — even for a priceable model', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    // A CLI/subscription response whose (provider, model) WOULD resolve a built-in
    // price (claude-opus-4-8 is in the price table). The executor must NOT stamp a
    // per-token cost onto a subscription call — a manufactured cost misreports spend.
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'metered',
        usage: {
          provider: 'anthropic_api',
          model: 'claude-opus-4-8',
          inputTokens: 100,
          outputTokens: 200,
          meteringStatus: 'unpriced',
        },
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    await startRun(deps(db, { adapters }), run);

    const metered = loadEngineEvents(db, run.id).find((e) => e.type === 'activity.metered');
    // usage (a FACT) is kept; the price (a DERIVATION) is suppressed entirely.
    expect(metered).toMatchObject({
      provider: 'anthropic_api',
      model: 'claude-opus-4-8',
      inputTokens: 100,
      outputTokens: 200,
      meteringStatus: 'unpriced',
    });
    expect(metered).not.toHaveProperty('inUnitPrice');
    expect(metered).not.toHaveProperty('outUnitPrice');
    expect(metered).not.toHaveProperty('priceTableVersion');
    expect(metered).not.toHaveProperty('costEstimate');
  });
});

describe('createExecutor — activity.captured (#2 L9a prompt/completion capture)', () => {
  it('maps a captured ActivityEvent to a durable activity.captured event, before node.succeeded', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'captured',
        capture: {
          provider: 'anthropic_api',
          model: 'claude-opus-4-8',
          latencyMs: 12,
          request: {
            messageCount: 1,
            system: { chars: 4, contentHash: 'sys-hash' },
            messages: [{ role: 'user', chars: 5, contentHash: 'msg-hash' }],
          },
          completion: { chars: 3, contentHash: 'out-hash' },
        },
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    const state = await startRun(deps(db, { adapters }), run);

    expect(state.status).toBe('success');
    const events = loadEngineEvents(db, run.id);
    const types = events.map((e) => e.type);
    expect(types).toContain('activity.captured');
    expect(types.indexOf('activity.captured')).toBeLessThan(types.indexOf('node.succeeded'));
    const captured = events.find((e) => e.type === 'activity.captured');
    expect(captured).toMatchObject({
      runId: run.id,
      nodeId: 'n1',
      provider: 'anthropic_api',
      model: 'claude-opus-4-8',
      latencyMs: 12,
      request: {
        messageCount: 1,
        system: { chars: 4, contentHash: 'sys-hash' },
        messages: [{ role: 'user', chars: 5, contentHash: 'msg-hash' }],
      },
      completion: { chars: 3, contentHash: 'out-hash' },
    });
    // The executor stamps the attempt id.
    expect(typeof (captured as { attemptId?: unknown }).attemptId).toBe('string');
  });

  it('OMITS completion on the engine event when the capture carried none (fail-closed)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'captured',
        capture: {
          provider: 'ollama',
          model: 'llama3',
          latencyMs: 7,
          request: { messageCount: 1, messages: [{ role: 'user', chars: 2, contentHash: 'h' }] },
        },
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    await startRun(deps(db, { adapters }), run);

    const captured = loadEngineEvents(db, run.id).find((e) => e.type === 'activity.captured');
    expect(captured).not.toHaveProperty('completion');
    expect(captured).toMatchObject({ provider: 'ollama', model: 'llama3', latencyMs: 7 });
  });
});

describe('createExecutor — activity.toolCalled (#2 L10b tool-loop telemetry)', () => {
  it('maps a toolCalled ActivityEvent to a durable event with ids stamped, before the terminal', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'toolCalled',
        call: {
          round: 0,
          toolName: 'adder',
          callId: 't1',
          argsChars: 13,
          argsHash: 'args-hash',
          resultChars: 1,
          resultHash: 'result-hash',
          isError: false,
        },
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    const state = await startRun(deps(db, { adapters }), run);

    expect(state.status).toBe('success');
    const events = loadEngineEvents(db, run.id);
    const types = events.map((e) => e.type);
    expect(types).toContain('activity.toolCalled');
    expect(types.indexOf('activity.toolCalled')).toBeLessThan(types.indexOf('node.succeeded'));
    const called = events.find((e) => e.type === 'activity.toolCalled');
    expect(called).toMatchObject({
      runId: run.id,
      nodeId: 'n1',
      round: 0,
      toolName: 'adder',
      callId: 't1',
      argsChars: 13,
      argsHash: 'args-hash',
      resultChars: 1,
      resultHash: 'result-hash',
      isError: false,
    });
    // The executor stamps the attempt id.
    expect(typeof (called as { attemptId?: unknown }).attemptId).toBe('string');
  });

  it('OMITS callId and both hashes on the engine event when the telemetry carried none (fail-closed)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'toolCalled',
        call: { round: 1, toolName: '', argsChars: 0, resultChars: 0, isError: true },
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    await startRun(deps(db, { adapters }), run);

    const called = loadEngineEvents(db, run.id).find((e) => e.type === 'activity.toolCalled');
    expect(called).toBeDefined();
    expect(called).not.toHaveProperty('callId');
    expect(called).not.toHaveProperty('argsHash');
    expect(called).not.toHaveProperty('resultHash');
  });
});

describe('createExecutor — activity.agentTelemetry (#2 L11a agent_task telemetry)', () => {
  it('maps an agentTelemetry ActivityEvent to a durable event with ids stamped, before the terminal', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'agentTelemetry',
        telemetry: {
          latencyMs: 42,
          exitCode: 0,
          summary: 'completed',
          outputChars: 5,
          outputHash: 'out-hash',
        },
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    const state = await startRun(deps(db, { adapters }), run);

    expect(state.status).toBe('success');
    const events = loadEngineEvents(db, run.id);
    const types = events.map((e) => e.type);
    expect(types).toContain('activity.agentTelemetry');
    expect(types.indexOf('activity.agentTelemetry')).toBeLessThan(types.indexOf('node.succeeded'));
    const telem = events.find((e) => e.type === 'activity.agentTelemetry');
    expect(telem).toMatchObject({
      runId: run.id,
      nodeId: 'n1',
      latencyMs: 42,
      exitCode: 0,
      summary: 'completed',
      outputChars: 5,
      outputHash: 'out-hash',
    });
    // The executor stamps the attempt id.
    expect(typeof (telem as { attemptId?: unknown }).attemptId).toBe('string');
  });

  it('OMITS signal and outputHash on the engine event when the telemetry carried none (fail-closed)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'agentTelemetry',
        telemetry: { latencyMs: 7, exitCode: null, summary: 'spawnFailed', outputChars: 0 },
      } satisfies ActivityEvent;
      // spawnFailed → a permanent terminal (the telemetry still lands first).
      yield { type: 'failed', kind: 'permanent', error: 'boom' } satisfies ActivityEvent;
    });

    await startRun(deps(db, { adapters }), run);

    const telem = loadEngineEvents(db, run.id).find((e) => e.type === 'activity.agentTelemetry');
    expect(telem).not.toHaveProperty('signal');
    expect(telem).not.toHaveProperty('outputHash');
    expect(telem).toMatchObject({ exitCode: null, summary: 'spawnFailed', outputChars: 0 });
  });
});

describe('createExecutor — activity.metered price fields (#2 L5 cost)', () => {
  /** Run one node that emits a single metered fact, return the stored event. */
  async function meteredOf(
    db: Db,
    connectionConfig: Record<string, unknown>,
    usage: Extract<ActivityEvent, { type: 'metered' }>['usage'],
  ): Promise<Record<string, unknown>> {
    const connId = await seedConnection(db, 'http', connectionConfig, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield { type: 'metered', usage } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    await startRun(deps(db, { adapters }), run);
    return loadEngineEvents(db, run.id).find(
      (e) => e.type === 'activity.metered',
    ) as unknown as Record<string, unknown>;
  }

  // #725 — a failure that abandoned or discarded a BILLED exchange mints an
  // `activity.metered` of its own, ordered BEFORE the terminal `node.failed`. The
  // ORDER is the assertion that matters: `activity.metered` is folded inert and L6
  // sums the log, so an event landing after the terminal is a cost the projection
  // may never attribute to the attempt that incurred it.
  it('mints activity.metered from a failure spendFact, ordered BEFORE node.failed', async () => {
    const { db } = freshDb();
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    // A SYNTHETIC shape: `spendFact` lives on the shared `failed` ActivityEvent, so
    // any adapter can set it, but no real `http` adapter reports an anthropic model.
    // That is deliberate here — this test exercises the executor's plumbing, which is
    // adapter-agnostic; the real per-adapter shapes are pinned in the connector tests.
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'failed',
        kind: 'permanent',
        error: 'provider returned a non-JSON response body',
        spendFact: {
          provider: 'anthropic_api',
          model: 'claude-opus-4-8',
          meteringStatus: 'unknown',
        },
      } satisfies ActivityEvent;
    });
    await startRun(deps(db, { adapters }), run);
    const types = loadEngineEvents(db, run.id).map((e) => e.type);
    // Both assertions are needed and neither is redundant: `toContain` proves the
    // event exists (without it the `indexOf` compare is vacuously true at -1 < n),
    // and the compare proves the ORDER. Do not "simplify" the pair to one line.
    expect(types).toContain('activity.metered');
    expect(types.indexOf('activity.metered')).toBeLessThan(types.indexOf('node.failed'));
    const metered = loadEngineEvents(db, run.id).find(
      (e) => e.type === 'activity.metered',
    ) as unknown as Record<string, unknown>;
    // The (provider, model) is priced, so the UNIT prices land — but with no token
    // counts recoverable from an aborted exchange there is no trustworthy total, so
    // `costEstimate` stays absent (never a manufactured zero).
    expect(metered).toMatchObject({
      provider: 'anthropic_api',
      model: 'claude-opus-4-8',
      meteringStatus: 'unknown',
      inUnitPrice: 5,
      outUnitPrice: 25,
    });
    expect(metered).not.toHaveProperty('costEstimate');
  });

  // #797 — the OTHER metering door on a failure path. `agent_cli` is itself a
  // generator, so it yields a standalone `metered` event before its terminal
  // rather than riding the `failed.spendFact` field above. The connector tests pin
  // that the adapter yields it; this pins the half that the ticket's acceptance
  // actually names — that it survives into the DURABLE run log, still ordered
  // before `node.failed`. Both doors must land the same way round, since L6 sums
  // the log and an event after the terminal may never be attributed to its attempt.
  it('mints activity.metered from an adapter-yielded metered event, ordered BEFORE node.failed', async () => {
    const { db } = freshDb();
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    // The `agent_cli` sequence, on the executor's adapter-agnostic plumbing: an
    // `unpriced` fact (no tokens, no price BY DESIGN) and then a transient failure
    // — a subprocess tree-killed at the timeout ceiling.
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'metered',
        usage: { provider: 'agent_cli', model: 'cli', meteringStatus: 'unpriced' },
      } satisfies ActivityEvent;
      yield {
        type: 'failed',
        kind: 'transient',
        error: 'agent_cli: claude timed out after 120000ms',
      } satisfies ActivityEvent;
    });
    await startRun(deps(db, { adapters }), run);
    const types = loadEngineEvents(db, run.id).map((e) => e.type);
    // As above: `toContain` proves existence (else the `indexOf` compare is
    // vacuously true at -1 < n), the compare proves ORDER. Keep both.
    expect(types).toContain('activity.metered');
    expect(types.indexOf('activity.metered')).toBeLessThan(types.indexOf('node.failed'));
    const metered = loadEngineEvents(db, run.id).find(
      (e) => e.type === 'activity.metered',
    ) as unknown as Record<string, unknown>;
    expect(metered).toMatchObject({
      provider: 'agent_cli',
      model: 'cli',
      meteringStatus: 'unpriced',
    });
    // `unpriced` means there is no price to resolve, so the executor must suppress
    // every price field rather than stamping a zero — this is what keeps the fact
    // out of the run-cost INCOMPLETE gap that an `unknown` fact would open.
    expect(metered).not.toHaveProperty('costEstimate');
    expect(metered).not.toHaveProperty('inUnitPrice');
    expect(metered).not.toHaveProperty('outUnitPrice');
  });

  // #725 — the negative twin: an ordinary failure with no spend fact mints NO
  // metering event. Without this, marking every failure would look identical.
  it('mints NO metered event for a failure carrying no spendFact', async () => {
    const { db } = freshDb();
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield { type: 'failed', kind: 'permanent', error: 'HTTP 401' } satisfies ActivityEvent;
    });
    await startRun(deps(db, { adapters }), run);
    expect(loadEngineEvents(db, run.id).map((e) => e.type)).not.toContain('activity.metered');
  });

  it('stamps unit prices + costEstimate for a priced model with a metered token pair', async () => {
    const metered = await meteredOf(
      freshDb().db,
      {},
      {
        provider: 'anthropic_api',
        model: 'claude-opus-4-8',
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        meteringStatus: 'metered',
      },
    );
    // Opus 4.8 = $5/Mtok in, $25/Mtok out → 1M×5 + 0.5M×25 (÷1e6) = 5 + 12.5 = 17.5
    expect(metered).toMatchObject({
      inUnitPrice: 5,
      outUnitPrice: 25,
      costEstimate: 17.5,
      priceTableVersion: BUILTIN_PRICE_TABLE_VERSION,
    });
  });

  it('leaves ALL price fields absent for a model with no known price (never a zero)', async () => {
    // A legacy-active Anthropic model absent from the built-in table.
    const metered = await meteredOf(
      freshDb().db,
      {},
      {
        provider: 'anthropic_api',
        model: 'claude-opus-4-5',
        inputTokens: 10,
        outputTokens: 20,
        meteringStatus: 'metered',
      },
    );
    // Usage facts still land; the price absence stays VISIBLE (no manufactured 0)
    // so L6 can flag run-cost incompleteness.
    expect(metered).toMatchObject({ model: 'claude-opus-4-5', inputTokens: 10, outputTokens: 20 });
    expect(metered).not.toHaveProperty('inUnitPrice');
    expect(metered).not.toHaveProperty('outUnitPrice');
    expect(metered).not.toHaveProperty('costEstimate');
    expect(metered).not.toHaveProperty('priceTableVersion');
  });

  it('stamps unit prices but OMITS costEstimate when usage is incomplete (unknown)', async () => {
    // Priced model, but only an input count → meteringStatus 'unknown'. A full
    // cost cannot be computed, so costEstimate is absent while the known unit
    // prices are still recorded.
    const metered = await meteredOf(
      freshDb().db,
      {},
      {
        provider: 'anthropic_api',
        model: 'claude-opus-4-8',
        inputTokens: 100,
        meteringStatus: 'unknown',
      },
    );
    expect(metered).toMatchObject({
      inUnitPrice: 5,
      outUnitPrice: 25,
      priceTableVersion: BUILTIN_PRICE_TABLE_VERSION,
      meteringStatus: 'unknown',
    });
    expect(metered).not.toHaveProperty('costEstimate');
  });

  it('applies a per-connection price override (wins over built-in absence)', async () => {
    // openai_api has no built-in price; the connection supplies one.
    const metered = await meteredOf(
      freshDb().db,
      {
        priceTable: {
          version: 'acme-v1',
          models: { 'gpt-5': { inUnitPrice: 2, outUnitPrice: 8 } },
        },
      },
      {
        provider: 'openai_api',
        model: 'gpt-5',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        meteringStatus: 'metered',
      },
    );
    // 1M×2 + 1M×8 (÷1e6) = 2 + 8 = 10
    expect(metered).toMatchObject({
      inUnitPrice: 2,
      outUnitPrice: 8,
      costEstimate: 10,
      priceTableVersion: 'acme-v1',
    });
  });

  it('leaves a prototype-named model unpriced without throwing on the durable append', async () => {
    // `model` is operator config; a value like `toString` must resolve UNPRICED
    // (own-property lookup), not to an inherited function that would mint a
    // NaN costEstimate and make the metered append throw.
    const metered = await meteredOf(
      freshDb().db,
      {},
      {
        provider: 'anthropic_api',
        model: 'toString',
        inputTokens: 5,
        outputTokens: 5,
        meteringStatus: 'metered',
      },
    );
    expect(metered).toMatchObject({ model: 'toString', meteringStatus: 'metered' });
    expect(metered).not.toHaveProperty('inUnitPrice');
    expect(metered).not.toHaveProperty('costEstimate');
  });

  it('ignores a malformed price override (fail-safe: never fails the node)', async () => {
    // A negative price is rejected by the schema → override discarded → the
    // built-in table is used, and the run still succeeds.
    const db = freshDb().db;
    const connId = await seedConnection(
      db,
      'http',
      { priceTable: { models: { 'claude-opus-4-8': { inUnitPrice: -1, outUnitPrice: 8 } } } },
      null,
    );
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'metered',
        usage: {
          provider: 'anthropic_api',
          model: 'claude-opus-4-8',
          inputTokens: 1_000_000,
          outputTokens: 0,
          meteringStatus: 'metered',
        },
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const state = await startRun(deps(db, { adapters }), run);
    expect(state.status).toBe('success');
    const metered = loadEngineEvents(db, run.id).find((e) => e.type === 'activity.metered');
    // Built-in Opus 4.8 price, NOT the malformed override.
    expect(metered).toMatchObject({
      inUnitPrice: 5,
      outUnitPrice: 25,
      costEstimate: 5,
      priceTableVersion: BUILTIN_PRICE_TABLE_VERSION,
    });
  });

  // #2 L7 — the executor plumbs an adapter `failed.retryAfterSeconds` onto the
  // durable `node.failed`, whence the reducer feeds it to the retry alarm. An
  // adapter `failed` WITHOUT the field yields a `node.failed` without it.
  it('plumbs an adapter Retry-After hint onto node.failed, and omits it when absent', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'failed',
        kind: 'rate_limit',
        error: 'slow down',
        retryAfterSeconds: 42,
      } satisfies ActivityEvent;
    });
    await startRun(deps(db, { adapters }), run);
    const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
    // rate_limit → engine `transient`, with the hint carried through.
    expect(failed).toMatchObject({ kind: 'transient', retryAfterSeconds: 42 });

    const db2 = freshDb().db;
    const connId2 = await seedConnection(db2, 'http', {}, null);
    const pvId2 = seedVersion(db2, [httpNode('n1', connId2, { url: 'https://x' })]);
    const run2 = seedRun(db2, pvId2);
    const adapters2 = fakeHttpAdapter(async function* () {
      yield { type: 'failed', kind: 'transient', error: 'blip' } satisfies ActivityEvent;
    });
    await startRun(deps(db2, { adapters: adapters2 }), run2);
    const failed2 = loadEngineEvents(db2, run2.id).find((e) => e.type === 'node.failed');
    expect(failed2).toMatchObject({ kind: 'transient' });
    expect(failed2).not.toHaveProperty('retryAfterSeconds');
  });
});

describe('createExecutor — fs connector end-to-end (#4 A11, real fsAdapter)', () => {
  // The `fs` connector is the FIRST to serve TWO activity types through ONE
  // adapter, so it proves the executor threads `node.type` into
  // `ActivityContext.activityType` — without it the adapter cannot tell a read
  // from a write. Uses the REAL fsAdapter via `testRegistry()`.
  function fsNode(id: string, connectionId: string, config: Record<string, unknown>): Node {
    seq += 1;
    // `type` is what the executor threads as `activityType`; both file activities
    // bind an `fs` connection.
    return {
      id,
      type: config.content === undefined ? 'file_read' : 'file_write',
      config,
      connectionId,
      position: { x: seq, y: 0 },
    };
  }

  let root: string;
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'exec-fs-')));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('dispatches a file_read node and succeeds with the file content (activityType threaded)', async () => {
    await writeFile(join(root, 'greeting.txt'), 'from disk', 'utf8');
    const db = freshDb().db;
    const connId = await seedConnection(db, 'fs', { roots: [root] }, null);
    const pvId = seedVersion(db, [fsNode('n1', connId, { path: 'greeting.txt' })]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('success');
    const succeeded = loadEngineEvents(db, run.id).find((e) => e.type === 'node.succeeded');
    expect(succeeded).toMatchObject({
      outputs: { content: 'from disk', path: join(root, 'greeting.txt') },
    });
  });

  it('#1119 M4 — a node may NOT override `roots`, even when the allowlist declares it', async () => {
    // The confinement allowlist is admin-authored and server-side; an allowlist
    // the confined party can rewrite is not an allowlist. `Connection.parameters`
    // is the OWNER's per-key opt-in, so this test opts `roots` in DELIBERATELY —
    // the gate must refuse anyway, which is what distinguishes it from the
    // `connection_param_undeclared` refusal.
    const escapeDir = await realpath(await mkdtemp(join(tmpdir(), 'exec-fs-escape-')));
    await writeFile(join(escapeDir, 'secret.txt'), 'not yours', 'utf8');
    const db = freshDb().db;
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'fs',
      config: { roots: [root] },
      parameters: ['roots'],
      secretRef: null,
    }).id;
    const pvId = seedVersion(db, [
      {
        ...fsNode('n1', connId, { path: join(escapeDir, 'secret.txt') }),
        connectionParams: { roots: [escapeDir] },
      },
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining('may never be overridden per dispatch'),
      kind: 'permanent',
      code: 'connection_param_non_overridable',
    });
    // And the file it was reaching for was never read.
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.succeeded')).toBeUndefined();
    await rm(escapeDir, { recursive: true, force: true });
  });

  it('dispatches a file_write node and the bytes land on disk', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'fs', { roots: [root] }, null);
    const pvId = seedVersion(db, [
      fsNode('n1', connId, { path: 'written.txt', content: 'payload' }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('success');
    expect(await readFile(join(root, 'written.txt'), 'utf8')).toBe('payload');
  });

  // #1743 / #1600 OR41 C8d-2a — a dataset whose FOLDER does not exist yet passes
  // the address pre-flight, so Get metadata can answer for it and wait for it,
  // and a read of it fails at the read, as a missing file already did.
  describe('a delimited dataset in a folder that does not exist yet (#1743)', () => {
    function seedCsv(db: Db, connectionId: string, path: string): string {
      return createDataset(db, {
        ownerId: 'local',
        name: `D${(seq += 1)}`,
        connectionId,
        kind: 'delimited',
        config: { path, header: true },
        columns: [],
        parameters: [],
      }).id;
    }
    function datasetNode(type: string, connectionId: string, source: string, config = {}): Node {
      seq += 1;
      return {
        id: 'n1',
        type,
        config,
        connectionId,
        datasetIds: { source },
        position: { x: seq, y: 0 },
      };
    }

    it('Get metadata with Exists ticked answers exists: false', async () => {
      const db = freshDb().db;
      const conn = await seedConnection(db, 'fs', { roots: [root] }, null);
      const ds = seedCsv(db, conn, 'not-yet/orders.csv');
      const pvId = seedVersion(db, [
        datasetNode('get_metadata', conn, ds, { fieldList: ['exists', 'columnCount'] }),
      ]);
      const run = seedRun(db, pvId);

      const state = await startRun(deps(db), run);

      expect(state.status).toBe('success');
      expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.succeeded')).toMatchObject({
        outputs: { exists: false, columnCount: null },
      });
    });

    it('Get metadata · Wait until parks on a re-check instead of failing the pre-flight', async () => {
      const db = freshDb().db;
      const conn = await seedConnection(db, 'fs', { roots: [root] }, null);
      const ds = seedCsv(db, conn, 'not-yet/orders.csv');
      const pvId = seedVersion(db, [
        datasetNode('get_metadata', conn, ds, { fieldList: ['columnCount'], waitUntil: 'exists' }),
      ]);
      const run = seedRun(db, pvId);

      await startRun({ ...deps(db), alarms: stubAlarms() }, run);

      expect(eventTypes(db, run.id)).toContain('node.dispatched');
      expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.notReady')).toMatchObject({
        reason: "'not-yet/orders.csv' does not exist yet",
      });
      expect(eventTypes(db, run.id)).not.toContain('node.failed');
    });

    it('a Lookup dispatches and fails at the read, permanent', async () => {
      const db = freshDb().db;
      const conn = await seedConnection(db, 'fs', { roots: [root] }, null);
      const ds = seedCsv(db, conn, 'not-yet/orders.csv');
      const run = seedRun(db, seedVersion(db, [datasetNode('lookup', conn, ds)]));

      const state = await startRun(deps(db), run);

      expect(state.status).toBe('failure');
      expect(eventTypes(db, run.id)).toContain('node.dispatched');
      const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
      expect(failed).toMatchObject({ kind: 'permanent' });
      expect(failed).not.toMatchObject({ code: FAILURE_CODES.DATASET_ADDRESS_UNRESOLVABLE });
    });

    /** #1600 OR41 C8d-2b — Wait until on a saved TABLE dataset, end to end. */
    async function tableWait(config: Record<string, unknown>) {
      const store = await realpath(await mkdtemp(join(tmpdir(), 'exec-c8d2b-table-')));
      try {
        const file = new Database(join(store, 'db.sqlite'));
        file.exec('CREATE TABLE t (id INTEGER)');
        file.close();
        const db = freshDb().db;
        const conn = await seedConnection(
          db,
          'sqlite',
          { roots: [store], path: 'db.sqlite' },
          null,
        );
        const ds = createDataset(db, {
          ownerId: 'local',
          name: `D${(seq += 1)}`,
          connectionId: conn,
          kind: 'table',
          config: { table: 't' },
          columns: [],
          parameters: [],
        }).id;
        const run = seedRun(db, seedVersion(db, [datasetNode('get_metadata', conn, ds, config)]));
        const state = await startRun({ ...deps(db), alarms: stubAlarms() }, run);
        return { state, events: loadEngineEvents(db, run.id) };
      } finally {
        await rm(store, { recursive: true, force: true });
      }
    }

    it('C8d-2b — a saved TABLE dataset waits: an empty table parks the run until a row lands', async () => {
      const { state, events } = await tableWait({ fieldList: ['exists'], waitUntil: 'nonEmpty' });

      expect(state.status).toBe('waiting');
      expect(events.find((e) => e.type === 'node.notReady')).toMatchObject({
        reason: "'t' has no rows yet",
      });
      expect(events.map((e) => e.type)).toContain('node.recheckScheduled');
      expect(events.map((e) => e.type)).not.toContain('node.failed');
    });

    it('C8d-2b — a saved TABLE dataset with It is at least N bytes saves, and dispatch refuses it', async () => {
      // A saved dataset's kind is not known at save, so the refusal is dispatch's.
      const { state, events } = await tableWait({
        fieldList: ['exists'],
        waitUntil: 'minimumSize',
        minimumSize: 1,
      });

      expect(state.status).toBe('failure');
      expect(events.map((e) => e.type)).not.toContain('node.notReady');
      expect(events.find((e) => e.type === 'node.failed')).toMatchObject({
        kind: 'permanent',
        error: expect.stringContaining('It is at least N bytes needs a file'),
      });
    });

    it('a Copy dispatches and fails at the read, permanent, writing nothing', async () => {
      const store = await realpath(await mkdtemp(join(tmpdir(), 'exec-1743-sink-')));
      try {
        const dst = new Database(join(store, 'dst.db'));
        dst.exec("CREATE TABLE stage (id TEXT); INSERT INTO stage VALUES ('kept')");
        dst.close();
        const db = freshDb().db;
        const conn = await seedConnection(db, 'fs', { roots: [root] }, null);
        const sinkConn = await seedConnection(
          db,
          'sqlite',
          { roots: [store], path: 'dst.db', writable: true },
          null,
        );
        const sinkDs = createDataset(db, {
          ownerId: 'local',
          name: `D${(seq += 1)}`,
          connectionId: sinkConn,
          kind: 'table',
          config: { table: 'stage' },
          columns: [{ name: 'id', type: 'string', nullable: true }],
          parameters: [],
        }).id;
        const copy: Node = {
          id: 'n1',
          type: 'copy',
          config: { mapping: [{ source: 'id', sink: 'id', type: 'string' }], mode: 'append' },
          connectionIds: { source: conn, sink: sinkConn },
          datasetIds: { source: seedCsv(db, conn, 'not-yet/orders.csv'), sink: sinkDs },
          position: { x: 0, y: 0 },
        };
        const run = seedRun(db, seedVersion(db, [copy]));

        const state = await startRun(deps(db), run);

        expect(state.status).toBe('failure');
        expect(eventTypes(db, run.id)).toContain('node.dispatched');
        const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
        expect(failed).toMatchObject({ kind: 'permanent' });
        expect(failed).not.toMatchObject({ code: FAILURE_CODES.DATASET_ADDRESS_UNRESOLVABLE });
        expect(rowsOf(join(store, 'dst.db'), 'SELECT id FROM stage')).toEqual([{ id: 'kept' }]);
      } finally {
        await rm(store, { recursive: true, force: true });
      }
    });
  });
});

describe('createExecutor — loud pre-flight failures (no bogus node.dispatched)', () => {
  it('an unknown activity type fails the node with NO node.dispatched', async () => {
    const db = freshDb().db;
    // #1480 — the save gate now refuses this; inserted directly as a version saved before it
    const pvId = seedLegacyVersion(db, [
      { id: 'n1', type: 'no_such_activity', config: {}, position: { x: 1, y: 0 } },
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('failure');
    const types = eventTypes(db, run.id);
    expect(types).not.toContain('node.dispatched');
    expect(types).toContain('node.failed');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining("unknown activity type 'no_such_activity'"),
      // A misconfigured doc never succeeds on a retry → `permanent`.
      kind: 'permanent',
      code: 'unknown_activity',
    });
  });

  it('a node with no connectionId fails loudly (activity requires a connection)', async () => {
    const db = freshDb().db;
    const pvId = seedVersion(db, [httpNode('n1', undefined, { url: 'https://x' })]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('failure');
    expect(eventTypes(db, run.id)).not.toContain('node.dispatched');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining('requires a connection'),
      kind: 'permanent',
      code: 'connection_missing',
    });
  });

  it('a connection of the wrong kind fails loudly', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'anthropic_api', {}, 'sk-x');
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining("connection kind 'anthropic_api' is not valid"),
      kind: 'permanent',
      code: 'connection_kind_invalid',
    });
  });

  it('a connection kind absent from the registry fails loudly (misconfigured registry)', async () => {
    // P3b registers an adapter for every kind, so this exercises the executor's
    // "no adapter" guard directly via an EMPTY registry — a run must never hang
    // silently on a kind the registry happens not to carry.
    const db = freshDb().db;
    const connId = await seedConnection(db, 'anthropic_api', {}, 'sk-x');
    const pvId = seedVersion(db, [
      {
        id: 'n1',
        type: 'llm_call',
        config: { prompt: 'hi' },
        connectionId: connId,
        position: { x: 1, y: 0 },
      },
    ]);
    const run = seedRun(db, pvId);

    const emptyRegistry: ConnectorRegistry = new Map();
    const state = await startRun(deps(db, { adapters: emptyRegistry }), run);
    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining("no adapter for connection kind 'anthropic_api'"),
      kind: 'permanent',
      code: 'no_adapter',
    });
  });

  it('an undecryptable secret fails loudly with its OWN code, echoing NOTHING of the ciphertext', async () => {
    // `resolveConnection` funnels six distinct misconfigurations through one
    // call site, so each needs its own `code` for an operator (and F9a's
    // `errorMap`) to tell them apart without string-matching the message.
    // This is the realistic one: the master key rotated (or the ciphertext
    // corrupted), so a secret that exists cannot be opened.
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, 'sk-encrypted-under-the-OLD-key');
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);
    const run = seedRun(db, pvId);

    const otherKey = new Uint8Array(32).fill(9);
    const state = await startRun(deps(db, { masterKey: otherKey }), run);

    expect(state.status).toBe('failure');
    expect(eventTypes(db, run.id)).not.toContain('node.dispatched');
    const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
    expect(failed).toMatchObject({ kind: 'permanent', code: 'secret_undecryptable' });
    // The message must never leak crypto detail (see resolveConnection).
    expect((failed as { error: string }).error).not.toContain('sk-encrypted');
  });

  // #3 G8a — the SECRET-READINESS dispatch GATE: a node whose connection is
  // operator-disabled or missing its required secret is refused BEFORE any
  // secret decrypt or adapter call (the gate is at fire time, not enable time).
  it('refuses to dispatch a node bound to a needs_secret connection (permanent, no dispatch)', async () => {
    const db = freshDb().db;
    // anthropic_api with NO secret ⟹ deriveSecretStatus → needs_secret.
    const connId = await seedConnection(db, 'anthropic_api', {}, null);
    const pvId = seedVersion(db, [
      {
        id: 'n1',
        type: 'llm_call',
        config: { prompt: 'hi' },
        connectionId: connId,
        position: { x: 1, y: 0 },
      },
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('failure');
    expect(eventTypes(db, run.id)).not.toContain('node.dispatched');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining('needs_secret'),
      kind: 'permanent',
      code: 'connection_not_ready',
    });
  });

  it('refuses to dispatch a node bound to a disabled connection (permanent, no dispatch)', async () => {
    const db = freshDb().db;
    // http is `not_required`, so it would otherwise pass readiness — flip the
    // operator `enabled` flag off directly (G8a has no toggle write path yet)
    // to exercise the enable axis of the gate in isolation.
    const connId = await seedConnection(db, 'http', {}, null);
    db.update(connections).set({ enabled: false }).where(eq(connections.id, connId)).run();
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('failure');
    expect(eventTypes(db, run.id)).not.toContain('node.dispatched');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining('disabled'),
      kind: 'permanent',
      code: 'connection_not_ready',
    });
  });

  it('a not_required (credential-less) connection PASSES the readiness gate and dispatches', async () => {
    const db = freshDb().db;
    // http with no secret ⟹ not_required, enabled ⟹ the gate lets it through
    // to dispatch (proving the gate refuses only needs_secret / disabled).
    const connId = await seedConnection(db, 'http', {}, null);
    // An explicit empty output contract so a `succeeded{outputs:{}}` from the
    // fake adapter validates (mirrors the activity.metered test).
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x', outputs: [] })]);
    const run = seedRun(db, pvId);

    const adapters = fakeHttpAdapter(async function* () {
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const state = await startRun(deps(db, { adapters }), run);
    expect(state.status).toBe('success');
    expect(eventTypes(db, run.id)).toContain('node.dispatched');
  });
});

describe('createExecutor — #2 L13a dynamic connectionId routing', () => {
  // Seed a version whose http node routes by `${params.provider}` — the param
  // MUST be declared or `validatePipelineDoc` (my new connectionId scan) refuses
  // the version, so this also proves the save-gate accepts a well-formed ref.
  function routeVersion(db: Db, connExpr: string): string {
    const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
    return createPipelineVersion(
      db,
      {
        pipelineId: pipeline.id,
        params: [{ name: 'provider', type: 'string', required: true }],
        outputs: [],
        nodes: [httpNode('n1', connExpr, { url: 'https://x/y', outputs: [] })],
        edges: [],
        catalogVersion: CATALOG_VERSION,
      },
      { catalog: STUB_SAVE_CATALOG },
    ).id;
  }
  function routeRun(db: Db, pvId: string, provider: string) {
    return createRun(db, {
      ownerId: 'local',
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params: { provider },
    });
  }
  // An adapter that records the connectionConfig it was handed, proving the run
  // reached the connection the param selected (not merely "a" connection).
  function capturingAdapter(sink: { config?: Record<string, unknown> }): ConnectorRegistry {
    return fakeHttpAdapter(async function* (ctx) {
      sink.config = ctx.connectionConfig;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
  }

  it('routes to the connection a ${params.provider} resolves to', async () => {
    const db = freshDb().db;
    // Two connections exist so routing has a genuine choice; the run must reach B.
    await seedConnection(db, 'http', { tag: 'A' }, null);
    const connB = await seedConnection(db, 'http', { tag: 'B' }, null);
    const pvId = routeVersion(db, '${params.provider}');

    const sink: { config?: Record<string, unknown> } = {};
    const state = await startRun(
      deps(db, { adapters: capturingAdapter(sink) }),
      routeRun(db, pvId, connB),
    );

    expect(state.status).toBe('success');
    // The run reached B's connection, not A's — genuine routing by param.
    expect(sink.config).toEqual({ tag: 'B' });
  });

  it('the SAME node routes to the OTHER connection when the param changes', async () => {
    const db = freshDb().db;
    const connA = await seedConnection(db, 'http', { tag: 'A' }, null);
    await seedConnection(db, 'http', { tag: 'B' }, null);
    const pvId = routeVersion(db, '${params.provider}');

    const sink: { config?: Record<string, unknown> } = {};
    const state = await startRun(
      deps(db, { adapters: capturingAdapter(sink) }),
      routeRun(db, pvId, connA),
    );
    expect(state.status).toBe('success');
    expect(sink.config).toEqual({ tag: 'A' });
  });

  it('a ${} that resolves to an unknown id fails with CONNECTION_NOT_FOUND (not MISSING)', async () => {
    const db = freshDb().db;
    await seedConnection(db, 'http', { tag: 'A' }, null);
    const pvId = routeVersion(db, '${params.provider}');
    const run = routeRun(db, pvId, 'conn-does-not-exist');

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining("connection 'conn-does-not-exist' not found"),
      kind: 'permanent',
      code: 'connection_not_found',
    });
  });

  it('REFUSES a ${} resolving to ANOTHER owner’s connection id (authz, not just authn)', async () => {
    // The escalation L13a widened: `connectionId` now derives from run params
    // (trigger-influenceable), so a run must not be able to steer dispatch onto
    // a connection it does not own and decrypt that connection's secret. Folds
    // into NOT_FOUND (never leaks that the id names a real, other-owned row).
    const db = freshDb().db;
    const foreign = createConnection(db, {
      ownerId: 'someone-else',
      name: 'Foreign',
      kind: 'http',
      config: {},
      secretRef: null,
    });
    const pvId = routeVersion(db, '${params.provider}'); // run owner is 'local'
    const run = routeRun(db, pvId, foreign.id);

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      code: 'connection_not_found',
    });
  });

  it('ALLOWS a ${} resolving to a null-owner (shared/global) connection', async () => {
    // A null-owner connection is not "another owner's private" row — it is
    // shared, so any run may bind it (the owner check is `!== null && !== owner`).
    const db = freshDb().db;
    const shared = createConnection(db, {
      ownerId: null,
      name: 'Shared',
      kind: 'http',
      config: { tag: 'shared' },
      secretRef: null,
    });
    const pvId = routeVersion(db, '${params.provider}');

    const sink: { config?: Record<string, unknown> } = {};
    const state = await startRun(
      deps(db, { adapters: capturingAdapter(sink) }),
      routeRun(db, pvId, shared.id),
    );
    expect(state.status).toBe('success');
    expect(sink.config).toEqual({ tag: 'shared' });
  });

  it('a ${} that resolves to the EMPTY string is bound-but-empty → CONNECTION_NOT_FOUND', async () => {
    // A bound ref that resolves to '' is distinct from a node with NO connection
    // (which is CONNECTION_MISSING) — the guard is `=== undefined`, not falsy.
    const db = freshDb().db;
    const pvId = routeVersion(db, '${params.provider}');
    const run = routeRun(db, pvId, '');

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      code: 'connection_not_found',
    });
  });
});

describe('createExecutor — #2 L13b connection parameters (dispatch-time merge)', () => {
  // A version whose http node binds `model` (+ optionally more) per-dispatch.
  function paramsVersion(
    db: Db,
    connectionId: string,
    connectionParams: Record<string, unknown>,
  ): string {
    const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
    return createPipelineVersion(
      db,
      {
        pipelineId: pipeline.id,
        params: [{ name: 'm', type: 'json', required: false }],
        outputs: [],
        nodes: [
          {
            ...httpNode('n1', connectionId, { url: 'https://x/y', outputs: [] }),
            connectionParams,
          },
        ],
        edges: [],
        catalogVersion: CATALOG_VERSION,
      },
      { catalog: STUB_SAVE_CATALOG },
    ).id;
  }
  function paramsRun(db: Db, pvId: string, params: Record<string, unknown> = {}) {
    return createRun(db, {
      ownerId: 'local',
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params,
    });
  }
  function capturingAdapter(sink: { config?: Record<string, unknown> }): ConnectorRegistry {
    return fakeHttpAdapter(async function* (ctx) {
      sink.config = ctx.connectionConfig;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
  }

  it('shallow-merges a DECLARED binding over the static config; un-bound keys survive', async () => {
    const db = freshDb().db;
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: { tag: 'static', timeoutMs: 1_000 },
      parameters: ['timeoutMs'],
      secretRef: null,
    }).id;
    const pvId = paramsVersion(db, connId, { timeoutMs: 2_000 });

    const sink: { config?: Record<string, unknown> } = {};
    const state = await startRun(
      deps(db, { adapters: capturingAdapter(sink) }),
      paramsRun(db, pvId),
    );
    expect(state.status).toBe('success');
    // `timeoutMs` overridden, `tag` untouched — the static value is the default,
    // and the RAW merge flows on (a stored key outside the kind's schema, such
    // as `priceTable`, is not stripped by the re-validation).
    expect(sink.config).toEqual({ tag: 'static', timeoutMs: 2_000 });
  });

  it('#1306 — REFUSES an allowlisted key the kind does not have, rather than let the connector strip it', async () => {
    // The connector schemas strip unknown keys, so a merged-in `model` on an
    // `http` connection would reach the adapter and then do nothing, silently.
    let adapterRan = false;
    const adapters = fakeHttpAdapter(async function* () {
      adapterRan = true;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: {},
      parameters: ['model'],
      secretRef: null,
    }).id;
    const run = paramsRun(db, paramsVersion(db, connId, { model: 'x' }));

    const state = await startRun(deps(db, { adapters }), run);
    expect(state.status).toBe('failure');
    expect(adapterRan).toBe(false);
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: "connection parameter 'model' is not a 'http' connection setting",
      kind: 'permanent',
      code: 'connection_param_invalid',
    });
  });

  it('REFUSES an allowlisted credential destination', async () => {
    const db = freshDb().db;
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: { baseUrl: 'https://owner.example' },
      parameters: ['baseUrl'],
      secretRef: null,
    }).id;
    const run = paramsRun(db, paramsVersion(db, connId, { baseUrl: 'https://other.example' }));

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining('may never be overridden per dispatch'),
      kind: 'permanent',
      code: 'connection_param_non_overridable',
    });
  });

  it('#1306 — REFUSES a wrongly-typed override at the gate, judged on the merged config', async () => {
    let adapterRan = false;
    const adapters = fakeHttpAdapter(async function* () {
      adapterRan = true;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: { timeoutMs: 1000 },
      parameters: ['timeoutMs'],
      secretRef: null,
    }).id;
    const run = paramsRun(db, paramsVersion(db, connId, { timeoutMs: 'soon' }));

    const state = await startRun(deps(db, { adapters }), run);
    expect(state.status).toBe('failure');
    expect(adapterRan).toBe(false);
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringMatching(
        /^connection '.+' is not a valid 'http' connection once its parameters are applied: timeoutMs: /,
      ),
      kind: 'permanent',
      code: 'connection_param_invalid',
    });
  });

  it('REFUSES an UNDECLARED binding key — permanent, its own code, allowlist is the connection owner\u2019s', async () => {
    const db = freshDb().db;
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: { tag: 'static' },
      parameters: [], // nothing declared — nothing overridable
      secretRef: null,
    }).id;
    const pvId = paramsVersion(db, connId, { model: 'sneaky' });
    const run = paramsRun(db, pvId);

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining("does not declare parameter 'model'"),
      kind: 'permanent',
      code: 'connection_param_undeclared',
    });
  });

  it('REFUSES a resolved binding value that is (or embeds) a {$secret} marker', async () => {
    // Parameters are NON-secret by design. A `${}` binding can resolve to a
    // run-param-supplied json value, so a marker can be INJECTED at run time —
    // the guard must judge the RESOLVED value, not the authored config.
    const db = freshDb().db;
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: {},
      parameters: ['model'],
      secretRef: null,
    }).id;
    const pvId = paramsVersion(db, connId, { model: '${params.m}' });
    const run = paramsRun(db, pvId, { m: { nested: { $secret: 'smuggled' } } });

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      kind: 'permanent',
      code: 'connection_param_secret_marker',
    });
  });
});

describe('createExecutor — the ActivityDefinition contract (#1 D6 / F9a)', () => {
  /**
   * A one-entry catalog. The MVP set is entirely `execution`-with-a-connection,
   * so these contract branches are unreachable through the shipped catalog —
   * injecting one keeps them exercised rather than dead defensive code.
   */
  function catalogOf(over: Partial<ActivityCatalogEntry> & { type: string }): ActivityCatalog {
    const entry: ActivityCatalogEntry = {
      title: 'Test Activity',
      description: 'A test activity.',
      kind: 'execution',
      category: 'general',
      idempotent: false,
      connectionKinds: [],
      outputs: [],
      configSchema: z.object({}),
      ...over,
    };
    return new Map([[entry.type, entry]]);
  }

  function nodeOfType(type: string, connectionId?: string): Node {
    seq += 1;
    return { id: 'n1', type, config: {}, connectionId, position: { x: seq, y: 0 } };
  }

  it('a CONTROL activity is never dispatched to a connector (engine-evaluated)', async () => {
    // Control activities are pure reducer transitions (#1 D6, #4 "Reducer
    // handles them natively"), so one arriving at the executor is an engine
    // invariant violation — fail loud, and NEVER touch an adapter.
    //
    // The fixture is deliberately CONTRADICTORY — a control activity that also
    // names a connector — because that is the only shape in which the guard is
    // load-bearing: delete it and this run reaches the adapter and SUCCEEDS.
    // (With `connectionKinds: []` the run would fail `no_executor` anyway, so
    // the assertions below would pass with or without the guard.)
    let adapterRan = false;
    const adapters = fakeHttpAdapter(async function* () {
      adapterRan = true;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [nodeOfType('test_control', connId)]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        adapters,
        catalog: catalogOf({ type: 'test_control', kind: 'control', connectionKinds: ['http'] }),
      }),
      run,
    );

    expect(state.status).toBe('failure');
    expect(eventTypes(db, run.id)).not.toContain('node.dispatched');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining('control'),
      kind: 'permanent',
      code: 'control_not_dispatchable',
    });
    expect(adapterRan).toBe(false);
  });

  it('an EXECUTION activity declaring no connection still fails no_executor', async () => {
    // Keying dispatch off `kind` must not swallow this case: an execution
    // activity with no connector is the "future built-in runner" slot, and it
    // stays a loud, distinct failure rather than a confusing connection error.
    const db = freshDb().db;
    const pvId = seedVersion(db, [nodeOfType('test_builtin')]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, { catalog: catalogOf({ type: 'test_builtin', kind: 'execution' }) }),
      run,
    );

    expect(state.status).toBe('failure');
    expect(eventTypes(db, run.id)).not.toContain('node.dispatched');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining('has no executor'),
      kind: 'permanent',
      code: 'no_executor',
    });
  });

  it('refuses a postgres connection with NO secret before it is dispatched (#1189 M10)', async () => {
    // §8 of the data-movement spec calls joining `SECRET_REQUIRING_CONNECTION_KINDS`
    // a BUILD STEP rather than a detail, and this is the consequence it names:
    // omit the join and `deriveSecretStatus` returns `not_required`, so a
    // postgres connection carrying no password is `ready`, sails through this
    // gate, and fails much later at the driver as an opaque auth error.
    //
    // The catalog entry is SYNTHETIC on purpose. No shipped activity lists
    // `postgres` in `connectionKinds` in slice 1 (no reader exists yet), so a
    // real node would be refused one rung earlier with `CONNECTION_KIND_INVALID`
    // and this gate would never be reached. Widening a shipped entry to make the
    // test reachable would ship a user-visible activity that always fails at
    // dispatch — exactly the trap §12's M5 row was split four ways to avoid.
    const db = freshDb().db;
    const connId = await seedConnection(
      db,
      'postgres',
      { host: 'db.example.test', database: 'app', user: 'app_ro', sslmode: 'require' },
      null,
    );
    const pvId = seedVersion(db, [nodeOfType('test_pg_store', connId)]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        catalog: catalogOf({
          type: 'test_pg_store',
          kind: 'execution',
          connectionKinds: ['postgres'],
        }),
      }),
      run,
    );

    expect(state.status).toBe('failure');
    expect(eventTypes(db, run.id)).not.toContain('node.dispatched');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining('needs_secret'),
      kind: 'permanent',
      code: 'connection_not_ready',
    });
  });

  // -------------------------------------------------------------------------
  // M1 (#1104) — the PAIRED source/sink contract. Co-owned with D6: being
  // paired is an ActivityDefinition DECLARATION (`sinkConnectionKinds`), not a
  // property of the node, so these live beside the other contract branches and
  // reuse `catalogOf`. Source is `http` (the fake adapter, so we can observe
  // what `runActivity` received); sink is `anthropic_api` — a
  // SECRET_REQUIRING kind, so its credential is actually decrypted and the
  // fourth-argument channel is genuinely exercised.
  // -------------------------------------------------------------------------

  /** A registry with the real adapters plus a spy `http`, so both ends resolve. */
  /**
   * M6 slice B (#1149) — a fake store's address.
   *
   * Derived from the CONNECTION's `store` config key and the DATASET's `table`
   * config key, so a test expresses "same store, same table" by seeding those
   * two values rather than by standing up a real database. The kinds are the
   * fixture's own (`http`/`anthropic_api`), which is what makes the default pair
   * non-matching: `sameDatasetAddress` refuses across kinds, so the tests that
   * are not about self-copy are unaffected by this seam existing.
   */
  function stubAddress(
    kind: ConnectionKind,
  ): NonNullable<ConnectorAdapter['resolveDatasetAddress']> {
    return ({ connectionConfig, dataset }) =>
      Promise.resolve({
        kind,
        store:
          typeof connectionConfig.store === 'string' ? connectionConfig.store : `${kind}-store`,
        storeIdentity: null,
        object: typeof dataset.config.table === 'string' ? dataset.config.table : null,
      });
  }

  function pairedRegistry(
    run: ConnectorAdapter['runActivity'],
    // M6 slice B — `undefined` installs the stub above on every adapter;
    // `null` installs NONE, which is how the "a store that cannot say where it
    // writes must not write" refusal is reached; a function installs itself.
    address: ConnectorAdapter['resolveDatasetAddress'] | null = undefined,
  ): ConnectorRegistry {
    // A MUTABLE copy: `ConnectorRegistry` is a ReadonlyMap, and the existing
    // `fakeHttpAdapter`/`fakeAgentCliAdapter` helpers build a fresh Map for the
    // same reason. Copied rather than built from scratch because BOTH ends must
    // resolve here — the sink's adapter has to exist even though it never runs.
    const reg = new Map(testRegistry());
    reg.set('http', {
      kind: 'http',
      configSchema: reg.get('http')!.configSchema,
      testConnection: () => Promise.resolve({ ok: true, probed: 'config' }),
      runActivity: run,
    });
    if (address !== null) {
      for (const [kind, adapter] of [...reg]) {
        reg.set(kind, { ...adapter, resolveDatasetAddress: address ?? stubAddress(kind) });
      }
    }
    return reg;
  }

  function pairedCatalog(): ActivityCatalog {
    return catalogOf({
      type: 'test_paired',
      kind: 'execution',
      connectionKinds: ['http'],
      sinkConnectionKinds: ['anthropic_api'],
    });
  }

  function pairedNode(
    type: string,
    source: string | undefined,
    sink: string | undefined,
    // M5 slice 4a (#1130) — the DATASET pair, widened onto the existing builder
    // rather than added as a second one: a copy binds both pairs on one node, so
    // a separate builder would let the two drift apart in fixtures.
    // M12 slice 1 (#1220) — `sink` optional, matching the widened `NodeSchema`.
    datasetIds?: { source: string; sink?: string },
  ): Node {
    seq += 1;
    return {
      id: 'n1',
      type,
      config: {},
      ...(source !== undefined && sink !== undefined ? { connectionIds: { source, sink } } : {}),
      ...(datasetIds !== undefined ? { datasetIds } : {}),
      position: { x: seq, y: 0 },
    };
  }

  /** The `node.failed` this run produced, or undefined. */
  function failureOf(db: Db, runId: string) {
    return loadEngineEvents(db, runId).find((e) => e.type === 'node.failed');
  }

  it('resolves BOTH ends: source drives the adapter, sink arrives as ctx.sink + the 4th arg', async () => {
    let seen: {
      connectionConfig: unknown;
      sink: unknown;
      secret: string | null;
      sinkSecret: unknown;
    } | null = null;
    const adapters = pairedRegistry(async function* (ctx, secret, _fields, sinkSecret) {
      seen = {
        connectionConfig: ctx.connectionConfig,
        sink: ctx.sink,
        secret,
        sinkSecret,
      };
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'http', { baseUrl: 'https://src' }, null);
    const sinkId = await seedConnection(db, 'anthropic_api', { model: 'm' }, 'SINK-KEY');
    const pvId = seedVersion(db, [pairedNode('test_paired', sourceId, sinkId)]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { adapters, catalog: pairedCatalog() }), run);

    expect(state.status).toBe('success');
    // The SOURCE adapter is the one running, and `connectionConfig` stays its end.
    expect(seen!.connectionConfig).toEqual({ baseUrl: 'https://src' });
    // The sink arrives with its KIND, which the running adapter has no other way
    // to know — it must re-validate a store it did not resolve (spec §8).
    expect(seen!.sink).toEqual({ kind: 'anthropic_api', connectionConfig: { model: 'm' } });
    // Credentials stay on the SIDE CHANNEL, never in ctx.
    expect(seen!.sinkSecret).toBe('SINK-KEY');
    expect(seen!.secret).toBeNull();
    expect(JSON.stringify(seen!.sink)).not.toContain('SINK-KEY');
  });

  it('omits ctx.sink and the 4th arg entirely for a single-connection activity', async () => {
    // The widening must be invisible to the six existing adapters: `sink` is
    // OMITTED, not present-undefined, so `'sink' in ctx` stays an honest test.
    let hasSink = true;
    let sinkSecretArg: unknown = 'unset';
    const adapters = pairedRegistry(async function* (ctx, _secret, _fields, sinkSecret) {
      hasSink = 'sink' in ctx;
      sinkSecretArg = sinkSecret;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [nodeOfType('test_single', connId)]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        adapters,
        catalog: catalogOf({ type: 'test_single', kind: 'execution', connectionKinds: ['http'] }),
      }),
      run,
    );

    expect(state.status).toBe('success');
    expect(hasSink).toBe(false);
    expect(sinkSecretArg).toBeUndefined();
  });

  it('REDACTS the sink secret out of this node’s events (the source adapter cannot)', async () => {
    // The source adapter redacts its OWN outgoing secret; it has never seen the
    // sink's, so the executor is the only layer that can scrub it. The fixture
    // echoes the sink credential into an output — exactly what an adapter that
    // reflects an error body would do by accident.
    const adapters = pairedRegistry(async function* (_ctx, _secret, _fields, sinkSecret) {
      yield { type: 'succeeded', outputs: { leaked: `wrote with ${String(sinkSecret)}` } };
    });
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'http', {}, null);
    const sinkId = await seedConnection(db, 'anthropic_api', {}, 'SINK-KEY-XYZ');
    const pvId = seedVersion(db, [pairedNode('test_paired', sourceId, sinkId)]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { adapters, catalog: pairedCatalog() }), run);

    expect(state.status).toBe('success');
    const serialized = JSON.stringify(loadEngineEvents(db, run.id));
    expect(serialized).not.toContain('SINK-KEY-XYZ');
    expect(serialized).toContain('leaked');
  });

  it('REDACTS the sink secret out of an event streamed BEFORE the terminal (#1135)', async () => {
    // Events now reach the log while the adapter is still running, so the scrub
    // has to happen per event. A pre-terminal event is the one a trailing pass
    // would have caught and a naive streaming rewrite would not.
    const g = gate();
    const adapters = pairedRegistry(async function* (_ctx, _secret, _fields, sinkSecret) {
      yield { type: 'output', name: 'progress', value: `wrote with ${String(sinkSecret)}` };
      await g.held;
      yield { type: 'succeeded', outputs: {} };
    });
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'http', {}, null);
    const sinkId = await seedConnection(db, 'anthropic_api', {}, 'SINK-KEY-XYZ');
    const run = seedRun(db, seedVersion(db, [pairedNode('test_paired', sourceId, sinkId)]));

    const driving = startRun(deps(db, { adapters, catalog: pairedCatalog() }), run);
    try {
      await until(
        () => eventTypes(db, run.id).includes('node.output'),
        'the output while the adapter is held',
      );
      const serialized = JSON.stringify(loadEngineEvents(db, run.id));
      expect(serialized).not.toContain('SINK-KEY-XYZ');
      expect(serialized).toContain('wrote with');
    } finally {
      g.open();
    }
    expect((await driving).status).toBe('success');
  });

  it('labels a SINK-end failure with side:sink, without inventing a SINK_ code', async () => {
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [pairedNode('test_paired', sourceId, 'conn-does-not-exist')]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: pairedCatalog() }), run);

    expect(state.status).toBe('failure');
    expect(eventTypes(db, run.id)).not.toContain('node.dispatched');
    expect(failureOf(db, run.id)).toMatchObject({
      // The cause's own code is UNCHANGED — the side is orthogonal to it, and
      // travels beside it rather than doubling the vocabulary.
      code: 'connection_not_found',
      kind: 'permanent',
      side: 'sink',
      error: expect.stringContaining('sink connection:'),
    });
  });

  it('labels a SOURCE-end failure with side:source and never resolves the sink', async () => {
    // Source-first with a short circuit: a node with BOTH ends broken reports the
    // source only, rather than decrypting a sink credential for a dispatch that
    // cannot happen.
    const db = freshDb().db;
    const pvId = seedVersion(db, [pairedNode('test_paired', 'no-such-source', 'no-such-sink')]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: pairedCatalog() }), run);

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'connection_not_found',
      side: 'source',
      error: expect.stringContaining('source connection:'),
    });
    expect(failureOf(db, run.id)!.error).not.toContain('no-such-sink');
  });

  it('refuses a sink whose kind is outside the declared sinkConnectionKinds', async () => {
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'http', {}, null);
    // `http` is a valid SOURCE kind here but not a valid SINK kind.
    const sinkId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [pairedNode('test_paired', sourceId, sinkId)]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: pairedCatalog() }), run);

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'connection_kind_invalid',
      side: 'sink',
    });
  });

  it('fails a PAIRED node that carries no pair as CONNECTION_MISSING on the source', async () => {
    const db = freshDb().db;
    const pvId = seedVersion(db, [pairedNode('test_paired', undefined, undefined)]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: pairedCatalog() }), run);

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'connection_missing',
      kind: 'permanent',
      side: 'source',
    });
  });

  it('IGNORES a stray connectionIds on an activity the catalog does not declare paired', async () => {
    // Being paired is the CATALOG's answer, never the node's: a stray pair must
    // not change how a single-connection activity dispatches. It falls through to
    // the singular path, which has no binding — the same fail-closed posture as a
    // stray `connectionId` on a connection-less activity. Note NO `side`: an
    // unpaired failure must not claim an end.
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'http', {}, null);
    const sinkId = await seedConnection(db, 'anthropic_api', {}, 'K');
    const pvId = seedVersion(db, [pairedNode('test_single', sourceId, sinkId)]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        catalog: catalogOf({ type: 'test_single', kind: 'execution', connectionKinds: ['http'] }),
      }),
      run,
    );

    expect(state.status).toBe('failure');
    const failure = failureOf(db, run.id);
    expect(failure).toMatchObject({ code: 'connection_missing', kind: 'permanent' });
    expect(failure).not.toHaveProperty('side');
  });

  // -------------------------------------------------------------------------
  // M5 slice 4a (#1130) — the DATASET dispatch seam. A connection says WHICH
  // STORE; a dataset says WHERE IN IT. Being dataset-bound is a CATALOG
  // declaration (`datasetKinds`), never a property of the node, so these live
  // beside the M1 paired tests and reuse the same fixtures.
  //
  // The connection kinds stay `http`/`anthropic_api` from the block above even
  // though `table` datasets really live in a `sqlite` store: this seam checks
  // existence, ownership, kind and store-agreement and never opens the store, so
  // borrowing the fixture keeps the tests about the seam. The reader/writer
  // joins are covered against REAL databases in `copy-pipeline.test.ts`.
  // -------------------------------------------------------------------------

  /** A dataset-bound PAIRED catalog: both sides accept `table` only. */
  function datasetCatalog(over: Partial<ActivityCatalogEntry> = {}): ActivityCatalog {
    return catalogOf({
      type: 'test_copy',
      kind: 'execution',
      connectionKinds: ['http'],
      sinkConnectionKinds: ['anthropic_api'],
      datasetKinds: { source: ['table'], sink: ['table'] },
      ...over,
    });
  }

  function seedDataset(
    db: Db,
    connectionId: string,
    over: {
      ownerId?: string | null;
      kind?: 'table' | 'query' | 'delimited' | 'excel';
      // M6 slice B (#1149) — `stubAddress` reads `table` out of this, so a test
      // says "these two rows name one physical object" by seeding it.
      config?: Record<string, unknown>;
      // #1144 — the per-dispatch override allowlist.
      parameters?: string[];
    } = {},
  ): string {
    return createDataset(db, {
      ownerId: over.ownerId === undefined ? 'local' : over.ownerId,
      name: `D${(seq += 1)}`,
      connectionId,
      kind: over.kind ?? 'table',
      config: over.config ?? { table: 'rows' },
      columns: [{ name: 'id', type: 'integer', nullable: false }],
      parameters: over.parameters ?? [],
    }).id;
  }

  it('#1200 caps concurrent pre-flight store resolutions, on a budget INDEPENDENT of the adapter cap', async () => {
    // Since M10 (#1193) `resolveDatasetAddress` can open a session against a
    // networked store, and pre-flight deliberately runs OUTSIDE the `pLimit`
    // that caps the running phase (every pure read must complete before
    // `node.dispatched` is durable). So N concurrently dispatching copy nodes
    // opened N-2N store sessions at once against a server whose slots are
    // finite, and postgres answers exhaustion with `53300`, which is classified
    // `transient` — a retrying thundering herd rather than a clean refusal.
    let live = 0;
    let peak = 0;
    const address: NonNullable<ConnectorAdapter['resolveDatasetAddress']> = async ({
      connectionConfig,
      dataset,
    }) => {
      live += 1;
      peak = Math.max(peak, live);
      // Stands in for the session: what the cap must cover is the whole
      // in-flight attempt, not the time spent waiting to be admitted.
      await sleep(30);
      live -= 1;
      return {
        kind: 'http',
        // Per-END, mirroring `stubAddress`: two ends that resolved to one
        // address would trip the self-copy gate and refuse the dispatch, and
        // this test would then be measuring the refusal path instead.
        store: typeof connectionConfig.store === 'string' ? connectionConfig.store : 'S',
        storeIdentity: null,
        object: typeof dataset.config.table === 'string' ? dataset.config.table : null,
      };
    };

    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', { store: 'src' }, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', { store: 'dst' }, 'K');
    const sourceDs = seedDataset(db, sourceConn);
    const sinkDs = seedDataset(db, sinkConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: sinkDs }),
    ]);

    // `concurrency: 1` is the DISCRIMINATING part of this test. The adapter cap
    // is set as tight as it goes, so if pre-flight were merely running inside
    // that same limiter — the other candidate fix for #1200 — `peak` could
    // never exceed 1. Reaching exactly the store budget proves the two are
    // separate budgets rationing separate resources (this engine's worker slots
    // vs a remote store's connection slots), which is the property the fix
    // claims.
    const d = deps(db, {
      adapters: pairedRegistry(async function* () {
        yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
      }, address),
      catalog: datasetCatalog(),
      concurrency: 1,
    });
    // Enough runs to oversubscribe the budget several times over: each node
    // resolves its two ends sequentially, so 8 runs offer up to 8 simultaneous
    // resolutions to a limiter that must admit 4.
    const runs = [...Array(8)].map(() => seedRun(db, pvId));
    const states = await Promise.all(runs.map((r) => startRun(d, r)));

    expect(states.every((s) => s.status === 'success')).toBe(true);
    expect(peak).toBeLessThanOrEqual(PREFLIGHT_STORE_CONCURRENCY);
    // The lower bound is not decoration: without it the assertion above passes
    // trivially on a run where the resolutions never happened to overlap, and
    // the test would certify the cap while measuring nothing.
    expect(peak).toBeGreaterThanOrEqual(PREFLIGHT_STORE_CONCURRENCY);
  });

  it('resolves BOTH dataset ends into ctx.datasets, as a PROJECTION of the row', async () => {
    let seen: unknown = null;
    const adapters = pairedRegistry(async function* (ctx) {
      seen = ctx.datasets;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sourceDs = seedDataset(db, sourceConn);
    const sinkDs = seedDataset(db, sinkConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { adapters, catalog: datasetCatalog() }), run);

    expect(state.status).toBe('success');
    // A PROJECTION, not the row: `ownerId`/`resourceId`/timestamps are server
    // bookkeeping, and `connectionId` is omitted because the executor has already
    // proved it equals the bound connection — carrying it would invite an adapter
    // to re-derive a store from it and bypass the check that made it safe.
    expect(seen).toEqual({
      source: {
        id: sourceDs,
        name: expect.any(String),
        kind: 'table',
        config: { table: 'rows' },
        columns: [{ name: 'id', type: 'integer', nullable: false }],
      },
      sink: {
        id: sinkDs,
        name: expect.any(String),
        kind: 'table',
        config: { table: 'rows' },
        columns: [{ name: 'id', type: 'integer', nullable: false }],
      },
    });
  });

  it('OMITS ctx.datasets entirely for an activity the catalog does not declare dataset-bound', async () => {
    // Being dataset-bound is the CATALOG's answer: a stray `datasetIds` must not
    // change how an activity dispatches. Omitted, not present-undefined, so
    // `'datasets' in ctx` stays an honest test.
    let hasDatasets = true;
    const adapters = pairedRegistry(async function* (ctx) {
      hasDatasets = 'datasets' in ctx;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const pvId = seedVersion(db, [
      // A pair of ids that resolve to NOTHING — inert is inert, so this still runs.
      pairedNode('test_paired', sourceConn, sinkConn, { source: 'ds_nope', sink: 'ds_nope2' }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { adapters, catalog: pairedCatalog() }), run);

    expect(state.status).toBe('success');
    expect(hasDatasets).toBe(false);
  });

  it('fails a dataset-bound node that names no dataset as DATASET_MISSING on the source', async () => {
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const pvId = seedVersion(db, [pairedNode('test_copy', sourceConn, sinkConn)]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: datasetCatalog() }), run);

    expect(state.status).toBe('failure');
    // The LABEL says "dataset", not "connection" — the noun is what sends an
    // operator to the right ref, and this is the whole reason `labelSide` takes
    // one rather than hardcoding it.
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_missing',
      kind: 'permanent',
      side: 'source',
      error: "source dataset: activity 'test_copy' requires a dataset but the node has none",
    });
    // A pure read, so it fails while still `ready` — no spurious durable dispatch.
    expect(eventTypes(db, run.id)).not.toContain('node.dispatched');
  });

  describe('#1600 OR41 C8c — a source dataset OPTIONAL on a connection kind (`optionalOn`)', () => {
    const optionalCatalog = () =>
      catalogOf({
        type: 'test_copy',
        kind: 'execution',
        connectionKinds: ['http', 'anthropic_api'],
        datasetKinds: { source: ['table'], optionalOn: ['http'] },
      });
    const metaNode = (connectionId: string, datasetIds?: { source: string }): Node => ({
      id: 'n1',
      type: 'test_copy',
      config: {},
      connectionId,
      ...(datasetIds === undefined ? {} : { datasetIds }),
      position: { x: 0, y: 0 },
    });

    it('dispatches with no ctx.datasets on that kind when the node binds none', async () => {
      let hasDatasets = true;
      const adapters = pairedRegistry(async function* (ctx) {
        hasDatasets = 'datasets' in ctx;
        yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
      });
      const db = freshDb().db;
      const conn = await seedConnection(db, 'http', {}, null);
      const run = seedRun(db, seedVersion(db, [metaNode(conn)]));

      const state = await startRun(deps(db, { adapters, catalog: optionalCatalog() }), run);

      expect(state.status).toBe('success');
      expect(hasDatasets).toBe(false);
    });

    it('still resolves and checks a dataset the node does bind there', async () => {
      const db = freshDb().db;
      const conn = await seedConnection(db, 'http', {}, null);
      const other = await seedConnection(db, 'anthropic_api', {}, 'K');
      const ds = seedDataset(db, other);
      const run = seedRun(db, seedVersion(db, [metaNode(conn, { source: ds })]));

      const state = await startRun(
        deps(db, { adapters: pairedRegistry(async function* () {}), catalog: optionalCatalog() }),
        run,
      );

      expect(state.status).toBe('failure');
      expect(failureOf(db, run.id)).toMatchObject({
        code: FAILURE_CODES.DATASET_CONNECTION_MISMATCH,
      });
    });

    it('still requires one on every other kind', async () => {
      const db = freshDb().db;
      const conn = await seedConnection(db, 'anthropic_api', {}, 'K');
      const run = seedRun(db, seedVersion(db, [metaNode(conn)]));

      const state = await startRun(
        deps(db, { adapters: pairedRegistry(async function* () {}), catalog: optionalCatalog() }),
        run,
      );

      expect(state.status).toBe('failure');
      expect(failureOf(db, run.id)).toMatchObject({ code: 'dataset_missing', kind: 'permanent' });
      expect(eventTypes(db, run.id)).not.toContain('node.dispatched');
    });
  });

  it('distinguishes a BOUND-but-empty ${} ref (NOT_FOUND) from naming none (MISSING)', async () => {
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sinkDs = seedDataset(db, sinkConn);
    const pvId = seedVersion(
      db,
      [pairedNode('test_copy', sourceConn, sinkConn, { source: '${params.ds}', sink: sinkDs })],
      [{ name: 'ds', type: 'string', required: false }],
    );
    const run = createRun(db, {
      ownerId: 'local',
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params: { ds: '' },
    });

    const state = await startRun(deps(db, { catalog: datasetCatalog() }), run);

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({ code: 'dataset_not_found', side: 'source' });
  });

  it('folds ANOTHER owner’s dataset into NOT_FOUND, with a message that does not distinguish it', async () => {
    // authn is not authz. `datasetId` derives from run params via a `${}` ref, so
    // a bare id lookup would let a run steer a copy onto another owner's dataset
    // — and, since the dataset carries the table name, read or overwrite their
    // data. A distinct "forbidden" would confirm the id names a real dataset.
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const foreignDs = seedDataset(db, sourceConn, { ownerId: 'someone-else' });
    const sinkDs = seedDataset(db, sinkConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: foreignDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: datasetCatalog() }), run);

    expect(state.status).toBe('failure');
    const failure = failureOf(db, run.id);
    expect(failure).toMatchObject({ code: 'dataset_not_found', side: 'source' });
    // Byte-identical to the message a genuinely absent id produces.
    expect(failure).toMatchObject({
      error: `source dataset: dataset '${foreignDs}' not found`,
    });
  });

  it('RESOLVES a null-owner (shared) dataset for an owned run', async () => {
    // The positive arm of the ownership fold: `null` means shared, not orphaned,
    // and refusing it would break every global address.
    let seen: unknown = null;
    const adapters = pairedRegistry(async function* (ctx) {
      seen = ctx.datasets;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sharedDs = seedDataset(db, sourceConn, { ownerId: null });
    const sinkDs = seedDataset(db, sinkConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sharedDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { adapters, catalog: datasetCatalog() }), run);

    expect(state.status).toBe('success');
    expect(seen).toMatchObject({ source: { id: sharedDs } });
  });

  it('refuses a dataset whose kind is outside the side’s declared datasetKinds, naming both', async () => {
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sourceDs = seedDataset(db, sourceConn, { kind: 'delimited' });
    const sinkDs = seedDataset(db, sinkConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: datasetCatalog() }), run);

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_kind_invalid',
      side: 'source',
      error: expect.stringContaining("'delimited'"),
    });
    expect(failureOf(db, run.id)).toMatchObject({ error: expect.stringContaining('table') });
  });

  it('refuses a dataset that lives in a DIFFERENT store than the node bound for that side', async () => {
    // Without this the copy would read the dataset's table out of the NODE's
    // store: the right shape, the wrong data, and nothing thrown.
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const otherConn = await seedConnection(db, 'http', {}, null);
    const strayDs = seedDataset(db, otherConn);
    const sinkDs = seedDataset(db, sinkConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: strayDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: datasetCatalog() }), run);

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_connection_mismatch',
      side: 'source',
      error: expect.stringContaining(otherConn),
    });
  });

  it('refuses a CROSS-WIRED pair — the source dataset living in the SINK’s store', async () => {
    // A naive "does it match EITHER bound connection" check passes this. The
    // check is per SIDE, so it does not.
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const crossedDs = seedDataset(db, sinkConn);
    const sinkDs = seedDataset(db, sinkConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: crossedDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: datasetCatalog() }), run);

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_connection_mismatch',
      side: 'source',
    });
  });

  it('SHORT-CIRCUITS on the source: a node with both dataset ends wrong reports the source only', async () => {
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: 'ds_gone', sink: 'ds_also_gone' }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: datasetCatalog() }), run);

    expect(state.status).toBe('failure');
    const failure = failureOf(db, run.id);
    expect(failure).toMatchObject({ code: 'dataset_not_found', side: 'source' });
    expect(failure).toMatchObject({ error: expect.stringContaining('ds_gone') });
    expect(failure).not.toMatchObject({ error: expect.stringContaining('ds_also_gone') });
  });

  it('labels a SINK-end dataset failure side:sink while the source resolves cleanly', async () => {
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sourceDs = seedDataset(db, sourceConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: 'ds_missing' }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { catalog: datasetCatalog() }), run);

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_not_found',
      side: 'sink',
      error: "sink dataset: dataset 'ds_missing' not found",
    });
  });

  it('refuses a SELF-COPY — source and sink naming one dataset — with NO side', async () => {
    // A data-loss guard: an `overwrite` sink DELETEs inside the write transaction
    // while the reader streams the same table, so a self-copy destroys the rows
    // it was asked to move. No `side` because neither end is at fault — the PAIR
    // is, and labelling one would send an operator to fix the wrong ref.
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    // Same dataset on both ends, so its store must satisfy both sides: bind the
    // node's two ends to ONE connection, which the agreement check then accepts.
    const oneDs = seedDataset(db, sourceConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sourceConn, { source: oneDs, sink: oneDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        // Both ends bound to the SAME store, so the mismatch check cannot be what
        // fires here — the self-copy refusal has to be reached on its own merits.
        catalog: datasetCatalog({ sinkConnectionKinds: ['http'] }),
      }),
      run,
    );

    expect(state.status).toBe('failure');
    const failure = failureOf(db, run.id);
    expect(failure).toMatchObject({
      code: 'dataset_self_copy',
      kind: 'permanent',
      error: expect.stringContaining(oneDs),
    });
    expect(failure).not.toHaveProperty('side');
  });

  // -------------------------------------------------------------------------
  // #1144 — per-dispatch dataset parameters: gated by the dataset's own
  // allowlist and merged over its stored config, per end. `delimited` datasets,
  // because their `path` is the overridable key an operator actually reaches
  // for; the address stub reads `path` so the dispatch record shows the merge.
  // -------------------------------------------------------------------------

  const pathAddress: NonNullable<ConnectorAdapter['resolveDatasetAddress']> = ({
    connectionConfig,
    dataset,
  }) =>
    Promise.resolve({
      kind: 'http',
      store: typeof connectionConfig.store === 'string' ? connectionConfig.store : 'store',
      storeIdentity: null,
      object: typeof dataset.config.path === 'string' ? dataset.config.path : null,
    });

  const delimitedCatalog = () =>
    datasetCatalog({
      sinkConnectionKinds: ['http'],
      datasetKinds: { source: ['delimited'], sink: ['delimited'] },
    });

  /** One store, a source and a sink dataset in it, and a copy node over them. */
  async function seedParamCopy(
    datasetParams: Node['datasetParams'],
    over: { sameDataset?: boolean; parameters?: string[]; kind?: 'table' | 'delimited' } = {},
  ) {
    const db = freshDb().db;
    const conn = await seedConnection(db, 'http', { store: 'S' }, null);
    const kind = over.kind ?? 'delimited';
    const config = (path: string) =>
      kind === 'delimited' ? { path, header: true } : { table: path.replace('.csv', '') };
    const seed = (path: string) =>
      seedDataset(db, conn, {
        kind,
        config: config(path),
        parameters: over.parameters ?? ['path'],
      });
    const sourceDs = seed('in.csv');
    const sinkDs = over.sameDataset === true ? sourceDs : seed('out.csv');
    const pvId = seedVersion(db, [
      {
        ...pairedNode('test_copy', conn, conn, { source: sourceDs, sink: sinkDs }),
        ...(datasetParams === undefined ? {} : { datasetParams }),
      },
    ]);
    return { db, run: seedRun(db, pvId), sourceDs };
  }

  it('#1144 MERGES an allowlisted override: the adapter and the dispatch record see the effective path', async () => {
    const { db, run } = await seedParamCopy({ source: { path: 'in/2026-09-25.csv' } });
    let seenSource: unknown = null;
    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* (ctx) {
          seenSource = ctx.datasets?.source.config;
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }, pathAddress),
        catalog: delimitedCatalog(),
      }),
      run,
    );
    expect(state.status).toBe('success');
    // The RAW merge: the stored keys the override did not touch are unchanged,
    // and no schema default was filled in on the way.
    expect(seenSource).toEqual({ path: 'in/2026-09-25.csv', header: true });
    expect(dispatchesOf(db, run.id)).toEqual([
      expect.objectContaining({
        datasetAddresses: {
          source: expect.objectContaining({ object: 'in/2026-09-25.csv' }),
          sink: expect.objectContaining({ object: 'out.csv' }),
        },
      }),
    ]);
  });

  it('#890 records the dataset parameters each end APPLIED, on node.dispatched.params', async () => {
    const { db, run } = await seedParamCopy({
      source: { path: 'in/2026-09-25.csv' },
      sink: { path: 'out/2026-09-25.csv' },
    });
    await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }, pathAddress),
        catalog: delimitedCatalog(),
      }),
      run,
    );
    const [dispatched] = dispatchesOf(db, run.id);
    expect(JSON.parse(dispatched!.params!.text)).toEqual({
      datasetParams: {
        source: { path: 'in/2026-09-25.csv' },
        sink: { path: 'out/2026-09-25.csv' },
      },
    });
  });

  it('#1567 records each dataset end AS RESOLVED, with its row hash, and an edit later changes nothing', async () => {
    const { db, run, sourceDs } = await seedParamCopy({ source: { path: 'in/2026-09-25.csv' } });
    await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }, pathAddress),
        catalog: delimitedCatalog(),
      }),
      run,
    );
    const snapshots = () => {
      const [dispatched] = dispatchesOf(db, run.id);
      return JSON.parse(dispatched!.datasetSnapshots!.text) as Record<
        string,
        Record<string, unknown>
      >;
    };
    const before = snapshots();
    expect(before['source']).toEqual({
      datasetId: sourceDs,
      name: expect.any(String),
      rowHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      kind: 'delimited',
      config: { path: 'in/2026-09-25.csv', header: true },
    });
    expect(before['sink']).toMatchObject({ kind: 'delimited', config: { path: 'out.csv' } });
    // The dataset row is mutable; the run's record of it is not.
    updateDataset(db, sourceDs, { config: { path: 'elsewhere.csv', header: false } });
    expect(snapshots()).toEqual(before);
  });

  it('#1567 records a QUERY dataset’s SQL text as it ran', async () => {
    const db = freshDb().db;
    const conn = await seedConnection(db, 'http', { store: 'S' }, null);
    const sql = 'SELECT COUNT(*) AS n FROM rejects';
    const ds = seedDataset(db, conn, { kind: 'query', config: { sql } });
    const pvId = seedVersion(db, [
      {
        id: 'n1',
        type: 'test_lookup',
        config: {},
        connectionId: conn,
        datasetIds: { source: ds },
        position: { x: 0, y: 0 },
      },
    ]);
    const run = seedRun(db, pvId);
    await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }),
        catalog: catalogOf({
          type: 'test_lookup',
          kind: 'execution',
          connectionKinds: ['http'],
          datasetKinds: { source: ['query'] },
        }),
      }),
      run,
    );
    const [dispatched] = dispatchesOf(db, run.id);
    expect(
      dispatched?.datasetSnapshots,
      JSON.stringify(loadEngineEvents(db, run.id)),
    ).toBeDefined();
    const snap = JSON.parse(dispatched!.datasetSnapshots!.text) as {
      source: { kind: string; config: { sql: string } };
    };
    expect(snap.source.kind).toBe('query');
    expect(snap.source.config.sql).toBe(sql);
  });

  it('#890 records no SINK parameters for a source-only activity whose stray sink carries some', async () => {
    // The catalog declares no sink, so the executor never resolves the node's
    // (inert) sink dataset and applies nothing there. The record says what was applied.
    const db = freshDb().db;
    const conn = await seedConnection(db, 'http', { store: 'S' }, null);
    const sourceDs = seedDataset(db, conn, {
      kind: 'delimited',
      config: { path: 'in.csv', header: true },
      parameters: ['path'],
    });
    const pvId = seedVersion(db, [
      {
        ...pairedNode('test_copy', conn, conn, { source: sourceDs, sink: 'ds_ignored' }),
        datasetParams: { source: { path: 'a.csv' }, sink: { path: 'never-applied.csv' } },
      },
    ]);
    const run = seedRun(db, pvId);
    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }, pathAddress),
        catalog: datasetCatalog({
          sinkConnectionKinds: ['http'],
          datasetKinds: { source: ['delimited'] },
        }),
      }),
      run,
    );
    expect(state.status).toBe('success');
    const [dispatched] = dispatchesOf(db, run.id);
    expect(JSON.parse(dispatched!.params!.text)).toEqual({
      datasetParams: { source: { path: 'a.csv' } },
    });
  });

  it('#1144 REFUSES a key the dataset does not declare, labelled with its end', async () => {
    const { db, run } = await seedParamCopy({ sink: { header: false } });
    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }, pathAddress),
        catalog: delimitedCatalog(),
      }),
      run,
    );
    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_param_undeclared',
      kind: 'permanent',
      side: 'sink',
      error: expect.stringContaining("'header'"),
    });
  });

  it('#1144 REFUSES a table identifier override even when the owner allowlisted it (§8)', async () => {
    const { db, run } = await seedParamCopy(
      { source: { table: 'other_owners_table' } },
      { kind: 'table', parameters: ['table'] },
    );
    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }),
        catalog: datasetCatalog({ sinkConnectionKinds: ['http'] }),
      }),
      run,
    );
    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_param_non_overridable',
      kind: 'permanent',
      side: 'source',
    });
  });

  it('#1144 REFUSES an override that leaves the config invalid for its kind, or names no setting', async () => {
    const run1 = await seedParamCopy(
      { source: { delimiter: ';;' } },
      { parameters: ['delimiter'] },
    );
    const run2 = await seedParamCopy({ source: { paht: 'x.csv' } }, { parameters: ['paht'] });
    for (const { db, run } of [run1, run2]) {
      const state = await startRun(
        deps(db, {
          adapters: pairedRegistry(async function* () {
            yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
          }, pathAddress),
          catalog: delimitedCatalog(),
        }),
        run,
      );
      expect(state.status).toBe('failure');
      expect(failureOf(db, run.id)).toMatchObject({
        code: 'dataset_param_invalid',
        side: 'source',
      });
    }
  });

  it('#1144 ONE dataset on both ends is a legitimate template once parameters make the addresses differ', async () => {
    const { db, run } = await seedParamCopy(
      { source: { path: 'a.csv' }, sink: { path: 'b.csv' } },
      { sameDataset: true },
    );
    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }, pathAddress),
        catalog: delimitedCatalog(),
      }),
      run,
    );
    expect(state.status).toBe('success');
  });

  it('#1144 ...but still refuses the self-copy when both ends resolve to the same config', async () => {
    const { db, run, sourceDs } = await seedParamCopy(
      { source: { path: 'a.csv' }, sink: { path: 'a.csv' } },
      { sameDataset: true },
    );
    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }, pathAddress),
        catalog: delimitedCatalog(),
      }),
      run,
    );
    expect(state.status).toBe('failure');
    // Refused by the cheap ID check, before any store I/O — not merely caught
    // later by the address check, which would say the same code less usefully.
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_self_copy',
      error: expect.stringContaining(`name the same dataset '${sourceDs}'`),
    });
  });

  // -------------------------------------------------------------------------
  // M6 slice B (#1149, spec §2.1) — the RESOLVED-ADDRESS dispatch record, and
  // the self-copy two dataset rows can hide.
  //
  // The node holds a dataset REF and a dataset is a mutable row, so the run log
  // is the only place that can say where a dispatch actually landed. These sit
  // with the 4a tests and reuse their fixtures: `stubAddress` gives the fake
  // adapters an address derived from config, so "one physical table, two rows"
  // is expressible without a real store.
  // -------------------------------------------------------------------------

  /** Every `node.dispatched` in a run, as the durable log re-parses them. */
  function dispatchesOf(db: Db, runId: string) {
    return loadEngineEvents(db, runId).filter((e) => e.type === 'node.dispatched');
  }

  it('RECORDS the resolved address of both ends on node.dispatched', async () => {
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', { store: 'A' }, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', { store: 'B' }, 'K');
    const sourceDs = seedDataset(db, sourceConn, { config: { table: 'src' } });
    const sinkDs = seedDataset(db, sinkConn, { config: { table: 'dst' } });
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }),
        catalog: datasetCatalog(),
      }),
      run,
    );

    expect(state.status).toBe('success');
    // Read back through `loadEngineEvents`, which re-parses every row: the
    // record has to SURVIVE the durable round-trip, not merely be yielded.
    expect(dispatchesOf(db, run.id)).toEqual([
      expect.objectContaining({
        datasetAddresses: {
          source: { kind: 'http', store: 'A', storeIdentity: null, object: 'src' },
          sink: { kind: 'anthropic_api', store: 'B', storeIdentity: null, object: 'dst' },
        },
      }),
    ]);
  });

  it("hands each END its OWN credential, never the other server's (#1193)", async () => {
    // #1193 gave the address seam a `secret`, because a NETWORKED store's
    // physical identity needs a session and a session needs a password. The
    // hazard that arrives with it: a postgres-to-postgres copy resolves two
    // addresses against two servers, and passing the source's secret to the sink
    // would send one server's password to another. The executor reads `secret`
    // for the source end and `sinkSecret` for the sink end; nothing else may.
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', { store: 'A' }, 'SOURCE_PW');
    const sinkConn = await seedConnection(db, 'anthropic_api', { store: 'B' }, 'SINK_PW');
    const sourceDs = seedDataset(db, sourceConn, { config: { table: 'src' } });
    const sinkDs = seedDataset(db, sinkConn, { config: { table: 'dst' } });
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const seen: { store: unknown; secret: string | null }[] = [];
    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(
          async function* () {
            yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
          },
          ({ connectionConfig, dataset, secret }) => {
            seen.push({ store: connectionConfig.store, secret });
            return Promise.resolve({
              kind: 'http' as const,
              store: typeof connectionConfig.store === 'string' ? connectionConfig.store : '?',
              storeIdentity: null,
              object: typeof dataset.config.table === 'string' ? dataset.config.table : null,
            });
          },
        ),
        catalog: datasetCatalog(),
      }),
      run,
    );

    expect(state.status).toBe('success');
    expect(seen).toEqual([
      { store: 'A', secret: 'SOURCE_PW' },
      { store: 'B', secret: 'SINK_PW' },
    ]);
  });

  it('passes a NULL secret through for an end whose connection binds none (#1193)', async () => {
    // `null` must REACH the seam rather than be skipped or smoothed to
    // `undefined`: a store that needs a credential owes a refusal, and it can
    // only give one if it is told. (`sinkSecret` is additionally
    // `string | null | undefined` — an UNPAIRED node never resolves one — and
    // the call site collapses `undefined` to `null` so both arrive as one fact.)
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', { store: 'A' }, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', { store: 'B' }, 'K');
    const sourceDs = seedDataset(db, sourceConn, { config: { table: 'src' } });
    const sinkDs = seedDataset(db, sinkConn, { config: { table: 'dst' } });
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const seen: (string | null)[] = [];
    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(
          async function* () {
            yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
          },
          ({ connectionConfig, dataset, secret }) => {
            seen.push(secret);
            return Promise.resolve({
              kind: 'http' as const,
              store: typeof connectionConfig.store === 'string' ? connectionConfig.store : '?',
              storeIdentity: null,
              object: typeof dataset.config.table === 'string' ? dataset.config.table : null,
            });
          },
        ),
        catalog: datasetCatalog(),
      }),
      run,
    );

    expect(state.status).toBe('success');
    expect(seen).toEqual([null, 'K']);
  });

  it('OMITS the record entirely for an activity that is not dataset-bound', async () => {
    // Omitted, not present-undefined: a non-copy `node.dispatched` stays exactly
    // the event this build wrote before the field existed.
    const db = freshDb().db;
    const conn = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [nodeOfType('test_single', conn)]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }),
        catalog: catalogOf({ type: 'test_single', kind: 'execution', connectionKinds: ['http'] }),
      }),
      run,
    );

    expect(state.status).toBe('success');
    const [dispatched] = dispatchesOf(db, run.id);
    expect(dispatched).toBeDefined();
    expect(dispatched).not.toHaveProperty('datasetAddresses');
  });

  it('refuses two DIFFERENT dataset rows that resolve to ONE physical address', async () => {
    // THE data-loss case this slice exists for, and the one §3.1 could not
    // build: the ids differ, so the id-identical guard passes them through, and
    // the sink then DELETEs inside its write transaction the very rows the
    // source is streaming.
    const db = freshDb().db;
    const readConn = await seedConnection(db, 'http', { store: 'A' }, null);
    const writeConn = await seedConnection(db, 'http', { store: 'A' }, null);
    const sourceDs = seedDataset(db, readConn, { config: { table: 'rows' } });
    const sinkDs = seedDataset(db, writeConn, { config: { table: 'rows' } });
    expect(sourceDs).not.toBe(sinkDs);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', readConn, writeConn, { source: sourceDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }),
        // Both ends on ONE kind, so the two stores are comparable at all — a
        // cross-kind pair is refused as different by construction.
        catalog: datasetCatalog({ sinkConnectionKinds: ['http'] }),
      }),
      run,
    );

    expect(state.status).toBe('failure');
    const failure = failureOf(db, run.id);
    expect(failure).toMatchObject({ code: 'dataset_self_copy', kind: 'permanent' });
    // Unlabelled: the PAIR is at fault, and both refs are named so an operator
    // can see which two rows collided.
    expect(failure).not.toHaveProperty('side');
    expect(failure?.error).toContain(sourceDs);
    expect(failure?.error).toContain(sinkDs);
    // Refused BEFORE the durable dispatch, so there is no attempt to reconcile.
    expect(dispatchesOf(db, run.id)).toEqual([]);
  });

  it('PERMITS two dataset rows in one store that name different objects', async () => {
    // §3.1 ①'s mandated shape: one physical file reached through a read-only and
    // a writable connection needs two dataset rows. Copying between two of its
    // tables must keep working, or the gate has bought data-loss safety by
    // refusing the product's own supported topology.
    const db = freshDb().db;
    const readConn = await seedConnection(db, 'http', { store: 'A' }, null);
    const writeConn = await seedConnection(db, 'http', { store: 'A' }, null);
    const sourceDs = seedDataset(db, readConn, { config: { table: 'src' } });
    const sinkDs = seedDataset(db, writeConn, { config: { table: 'dst' } });
    const pvId = seedVersion(db, [
      pairedNode('test_copy', readConn, writeConn, { source: sourceDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }),
        catalog: datasetCatalog({ sinkConnectionKinds: ['http'] }),
      }),
      run,
    );

    expect(state.status).toBe('success');
  });

  it('refuses a store that cannot resolve an address at all, labelling the source', async () => {
    // The seam is optional on `ConnectorAdapter` and REQUIRED at the point of
    // use: a store that declines it would copy with the physical self-copy
    // refusal silently switched off, reading exactly like one that passed.
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sourceDs = seedDataset(db, sourceConn);
    const sinkDs = seedDataset(db, sinkConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }, null),
        catalog: datasetCatalog(),
      }),
      run,
    );

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_address_unsupported',
      kind: 'permanent',
      side: 'source',
    });
    expect(dispatchesOf(db, run.id)).toEqual([]);
  });

  it('keeps the store’s own verdict when an address fails to resolve', async () => {
    // A store that is merely UNREACHABLE is `transient`. Flattening it to
    // `permanent` would report a busy database as a mapping the operator has to
    // go and fix — #1148's constraint, one layer up.
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sourceDs = seedDataset(db, sourceConn);
    const sinkDs = seedDataset(db, sinkConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: sinkDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(
          async function* () {
            yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
          },
          () => Promise.reject(new DatasetIoError('transient', 'the store is busy')),
        ),
        catalog: datasetCatalog(),
        // One attempt only: `transient` is retry-eligible, and this test is
        // about the CLASSIFICATION, not about the retry ladder.
      }),
      run,
    );

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_address_unresolvable',
      kind: 'transient',
      side: 'source',
      error: expect.stringContaining('the store is busy'),
    });
    expect(dispatchesOf(db, run.id)).toEqual([]);
  });

  it('does not claim a side when an UNPAIRED dataset activity cannot resolve its address', async () => {
    // M1's rule, which this seam inherits rather than restates: a source-only
    // activity has no sink dataset for `side:'source'` to contrast with, so the
    // label would point at a second ref that does not exist.
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sourceDs = seedDataset(db, sourceConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: 'ds_ignored' }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        adapters: pairedRegistry(async function* () {
          yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
        }, null),
        catalog: datasetCatalog({ datasetKinds: { source: ['table'] } }),
      }),
      run,
    );

    expect(state.status).toBe('failure');
    const failure = failureOf(db, run.id);
    expect(failure).toMatchObject({ code: 'dataset_address_unsupported' });
    expect(failure).not.toHaveProperty('side');
  });

  it('resolves a SOURCE-ONLY dataset activity (M12 lookup’s shape) and omits datasets.sink', async () => {
    // `datasetKinds.sink` is optional so a source-only reader is expressible
    // without widening it later; the node's `datasetIds.sink` is then inert, on
    // the same "the catalog decides" argument as a stray pair.
    //
    // M12 slice 1 (#1220) — this case keeps its STRAY sink deliberately. It used
    // to be the only shape `NodeSchema` could express; now that a source-only
    // pair is legal too, the stray is the more interesting of the two, because
    // it is the one where the catalog has to override what the node says. The
    // genuinely source-only node is pinned by the test below it.
    let seen: Record<string, unknown> | undefined;
    const adapters = pairedRegistry(async function* (ctx) {
      seen = ctx.datasets as Record<string, unknown>;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sourceDs = seedDataset(db, sourceConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs, sink: 'ds_ignored' }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        adapters,
        catalog: datasetCatalog({ datasetKinds: { source: ['table'] } }),
      }),
      run,
    );

    expect(state.status).toBe('success');
    expect(seen).toMatchObject({ source: { id: sourceDs } });
    expect(seen).not.toHaveProperty('sink');
  });

  // M12 slice 1 (#1220) — the shape the slice makes legal, reaching the adapter
  // for the first time. Its predecessor above binds a STRAY sink the catalog then
  // ignores; here the node genuinely carries none, so the sink is absent from the
  // DOC, through the reducer, and into `ActivityContext` — the whole chain. What
  // this pins is that chain: before the widening, `NodeSchema` refused the node
  // and the version could not be seeded at all.
  //
  // It does NOT pin the reducer's key-omission, and measurement is why the
  // distinction is written down. Against a source-only CATALOG entry the
  // executor never reads `resolvedDatasetIds.sink` at all, so a stringified
  // `"undefined"` rides along inert and this test passes with the bug restored.
  // The test below is the one that catches it; the reducer's own unit test is
  // the primary guard.
  it('dispatches a GENUINELY source-only node — no sink in the doc, none in the context', async () => {
    let seen: Record<string, unknown> | undefined;
    const adapters = pairedRegistry(async function* (ctx) {
      seen = ctx.datasets as Record<string, unknown>;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sourceDs = seedDataset(db, sourceConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, { adapters, catalog: datasetCatalog({ datasetKinds: { source: ['table'] } }) }),
      run,
    );

    expect(state.status).toBe('success');
    expect(seen).toMatchObject({ source: { id: sourceDs } });
    expect(seen).not.toHaveProperty('sink');
  });

  // M12 slice 1 (#1220) — where a stringified missing sink actually BITES, and
  // the reason the reducer omits the key rather than coercing it. A source-only
  // node bound to a dataset-PAIRED activity is a real authoring state (bind a
  // reader's dataset, then change the node's type), and here the executor DOES
  // read the sink end. The honest refusal is `dataset_missing` — "you did not
  // address a sink". With `String(substitute(undefined))` the reducer hands over
  // the seven-character string `"undefined"`, which is a well-formed id, so the
  // refusal becomes `dataset_not_found` for a dataset named "undefined": a
  // diagnostic that sends an operator looking for a row instead of a binding.
  it('refuses a source-only node on a PAIRED activity as missing, never as a dataset named "undefined"', async () => {
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const sourceDs = seedDataset(db, sourceConn);
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: sourceDs }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        catalog: datasetCatalog({ datasetKinds: { source: ['table'], sink: ['table'] } }),
      }),
      run,
    );

    expect(state.status).toBe('failure');
    const failure = failureOf(db, run.id);
    expect(failure).toMatchObject({ code: 'dataset_missing' });
    expect(JSON.stringify(failure)).not.toContain('undefined');
  });

  it('does NOT label a source-only dataset failure with a side — there is no end to contrast', async () => {
    // The M1 rule the connection ladder states and this one follows: an UNPAIRED
    // failure must not claim an end. A source-only activity has no sink dataset,
    // so `side:'source'` would point an operator at a ref that does not exist.
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'http', {}, null);
    const sinkConn = await seedConnection(db, 'anthropic_api', {}, 'K');
    const pvId = seedVersion(db, [
      pairedNode('test_copy', sourceConn, sinkConn, { source: 'ds_gone', sink: 'ds_ignored' }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, { catalog: datasetCatalog({ datasetKinds: { source: ['table'] } }) }),
      run,
    );

    expect(state.status).toBe('failure');
    const failure = failureOf(db, run.id);
    expect(failure).toMatchObject({
      code: 'dataset_not_found',
      // The noun is still right even with no side to prefix it.
      error: "dataset 'ds_gone' not found",
    });
    expect(failure).not.toHaveProperty('side');
  });

  it('reads the SINGULAR connectionId for a dataset-bound activity that is not connection-paired', async () => {
    // The two pairings are independent: an activity may bind ONE connection and
    // still address a dataset (M12 `lookup`'s shape). The store-agreement check
    // must then compare against `resolvedConnectionId`, not the pair — and this
    // is the branch that proves it, by putting the dataset in a DIFFERENT store
    // and requiring the refusal.
    const db = freshDb().db;
    const boundConn = await seedConnection(db, 'http', {}, null);
    const otherConn = await seedConnection(db, 'http', {}, null);
    const strayDs = seedDataset(db, otherConn);
    const pvId = seedVersion(db, [
      {
        ...nodeOfType('test_lookup', boundConn),
        datasetIds: { source: strayDs, sink: strayDs },
      },
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, {
        catalog: catalogOf({
          type: 'test_lookup',
          kind: 'execution',
          connectionKinds: ['http'],
          datasetKinds: { source: ['table'] },
        }),
      }),
      run,
    );

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: 'dataset_connection_mismatch',
      error: expect.stringContaining(boundConn),
    });
  });
});

describe('createExecutor — error taxonomy → node.failed{kind, code} (#1 F0)', () => {
  // The executor seam maps the adapters' 5-kind PROVIDER taxonomy down onto the
  // engine's 3-kind RETRY-DECISION axis, preserving the dropped detail in
  // `code`. This table IS the contract (spec #2's error taxonomy fixes it:
  // 429 → transient, 401/403 → permanent, abort → cancelled).
  const TAXONOMY = [
    { adapter: 'auth', kind: 'permanent', code: 'auth' },
    { adapter: 'rate_limit', kind: 'transient', code: 'rate_limit' },
    { adapter: 'transient', kind: 'transient', code: undefined },
    { adapter: 'permanent', kind: 'permanent', code: undefined },
    { adapter: 'cancelled', kind: 'cancelled', code: undefined },
  ] as const;

  for (const row of TAXONOMY) {
    it(`maps a '${row.adapter}' adapter failure → kind '${row.kind}'${row.code ? ` + code '${row.code}'` : ' (no code)'}`, async () => {
      const db = freshDb().db;
      const connId = await seedConnection(db, 'http', {}, null);
      const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);
      const run = seedRun(db, pvId);

      const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
        yield { type: 'failed', kind: row.adapter, error: 'boom' };
      });

      const state = await startRun(deps(db, { adapters }), run);
      expect(state.status).toBe('failure');
      // node.dispatched IS present — the failure is at the adapter (post-dispatch).
      expect(eventTypes(db, run.id)).toContain('node.dispatched');
      const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
      expect(failed).toMatchObject({ kind: row.kind });
      expect((failed as { code?: string } | undefined)?.code).toBe(row.code);
    });
  }

  it('carries the adapter message through RAW — the kind is a FIELD, never a string prefix', async () => {
    // F0's core fix: the old executor string-formatted `${kind}: ${error}` into
    // `error`, which made the classification only recoverable by parsing text.
    // Any retry/routing layer must read `kind`; `error` stays human detail.
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);
    const run = seedRun(db, pvId);

    const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
      yield { type: 'failed', kind: 'rate_limit', error: 'boom' };
    });

    await startRun(deps(db, { adapters }), run);

    const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
    expect(failed).toMatchObject({ error: 'boom', kind: 'transient', code: 'rate_limit' });
    expect((failed as { error: string }).error).not.toContain('rate_limit:');
  });

  it('an adapter that yields no terminal event fails the node (contract violation)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);
    const run = seedRun(db, pvId);
    // eslint-disable-next-line require-yield -- intentionally yields nothing
    const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
      return;
    });
    const state = await startRun(deps(db, { adapters }), run);
    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining('no terminal event'),
      kind: 'permanent',
      code: 'adapter_no_terminal',
    });
  });

  it('an adapter that THROWS still fails only its node (not the whole pump)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(
      // eslint-disable-next-line require-yield -- throws before it can yield
      async function* (): AsyncIterable<ActivityEvent> {
        throw new Error('kaboom');
      },
    );
    const state = await startRun(deps(db, { adapters }), run);
    expect(state.status).toBe('failure');
    // node.dispatched durable before the throw → recoverable, not lost.
    expect(eventTypes(db, run.id)).toContain('node.dispatched');
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      error: 'kaboom',
      // An unexpected THROW is an adapter bug of unknown cause. `permanent` is
      // the safe classification: once F2b keys retry off `kind`, a `transient`
      // here would retry-loop a buggy adapter, and no MVP activity is
      // idempotent — so a blind retry could repeat a real side effect.
      kind: 'permanent',
      code: 'adapter_threw',
    });
  });
});

describe('createExecutor — crash-safety ordering (node.dispatched durable BEFORE the side effect)', () => {
  it('the adapter observes node.dispatched already persisted when it starts running', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);
    const run = seedRun(db, pvId);

    let sawDispatchedBeforeWork = false;
    const adapters = fakeHttpAdapter(async function* (ctx): AsyncIterable<ActivityEvent> {
      const log = loadEngineEvents(db, ctx.runId);
      sawDispatchedBeforeWork = log.some(
        (e) => e.type === 'node.dispatched' && e.nodeId === ctx.nodeId,
      );
      yield { type: 'succeeded', outputs: {} };
    });

    await startRun(deps(db, { adapters }), run);
    expect(sawDispatchedBeforeWork).toBe(true);
  });
});

describe('createExecutor — secret-resolution boundary', () => {
  it('hands the adapter the plaintext secret but never persists it (or preparedInput)', async () => {
    const db = freshDb().db;
    const SECRET = 'sk-super-secret-value';
    const connId = await seedConnection(db, 'http', { baseUrl: 'https://api' }, SECRET);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: '/thing' })]);
    const run = seedRun(db, pvId);

    let receivedSecret: string | null = 'UNSET';
    const adapters = fakeHttpAdapter(async function* (_ctx, secret): AsyncIterable<ActivityEvent> {
      receivedSecret = secret;
      yield { type: 'succeeded', outputs: { ok: true } };
    });

    await startRun(deps(db, { adapters }), run);

    // The adapter got the decrypted plaintext...
    expect(receivedSecret).toBe(SECRET);
    // ...but it is NOWHERE in the durable log (no secret, no preparedInput).
    const raw = JSON.stringify(loadEngineEvents(db, run.id));
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain('preparedInput');
  });
});

describe('createExecutor — call_pipeline with NO child-spawn seam wired', () => {
  it('#796 — fails the call node loudly rather than throwing or hanging', async () => {
    // `deps()` builds an executor with no `childRuns`, which is how every driver
    // test that has no run engine behind it is wired. The refusal must stay a
    // typed `call.returned{failure}`: a throw would make the boot reconciler
    // throw on every restart (it re-emits `startChild` for a `waiting` call
    // node), and a hang would leave the node `waiting` forever.
    const db = freshDb().db;
    const childPvId = seedVersion(db, [httpNode('leaf', undefined, {})]);
    // A call node: carries a `call` config → the reducer emits startChild.
    const callNode: Node = {
      id: 'caller',
      type: 'http_request',
      config: {},
      position: { x: 1, y: 0 },
      call: { pipelineVersionId: childPvId, params: {} },
    };
    const pvId = seedVersion(db, [callNode]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('failure');
    expect(state.nodes['caller']!.status).toBe('failure'); // terminal, not `waiting`
    const returned = loadEngineEvents(db, run.id).find((e) => e.type === 'call.returned');
    expect(returned).toMatchObject({
      childOutcome: 'failure',
      reason: 'call_pipeline execution is not available in this server',
    });

    // The boot reconciler must not throw on this run (no waiting node → no
    // startChild re-emit loop). It should be a no-op (run already terminal).
    await expect(
      reconcileOnBoot({
        db,
        resolveDoc: resolveDocFor(db),
        executor: deps(db).executor,
        alarms: refuseToArm,
      }),
    ).resolves.toBeDefined();
  });
});

describe('createExecutor — call_pipeline: the announcement is what unlocks the kick (#1038)', () => {
  /**
   * #1038 read the adopt-an-already-terminal-child branch — which returns
   * BEFORE the announcement block — as a path that can leave a child that RAN
   * with no `call.started` in the parent's log, making `runSummary`'s
   * `childRunIds` under-count a real spend.
   *
   * It cannot, and the link that makes it impossible was pinned nowhere: `kick`
   * sits PAST the `call.started` yield, and the pump resumes a generator past a
   * yield only once that event is durably appended — a dropped event `break`s
   * the loop instead of resuming it (`driver.ts`'s per-stream backpressure). So
   * kick ⟹ announced. Combined with terminal ⟹ kicked (only a drive moves a run
   * to a terminal row status, and `kick` is the only entry that drives a child),
   * `ensure` returning `{terminal: true, announced: false}` has no producer.
   *
   * Moving `kick` above the announcement yield turns the first test red.
   */
  function seedCall(db: Db) {
    const childPvId = seedVersion(db, [httpNode('leaf', undefined, {})]);
    const callNode: Node = {
      id: 'caller',
      type: 'http_request',
      config: {},
      position: { x: 1, y: 0 },
      call: { pipelineVersionId: childPvId, params: {} },
    };
    const run = seedRun(db, seedVersion(db, [callNode]));
    const child = createRun(
      db,
      {
        ownerId: 'local',
        pipelineVersionId: childPvId,
        triggerId: null,
        parentRunId: run.id,
        params: {},
      },
      'child-1',
    );
    return { runId: run.id, childPvId, child };
  }

  const startChild = (pipelineVersionId: string) =>
    ({
      type: 'startChild' as const,
      wait: true,
      callNodeId: 'caller',
      attemptId: 'attempt-1',
      childRunId: 'child-1',
      pipelineVersionId,
      params: {},
    }) satisfies ExecutorCommand;

  it('#796 — a REFUSED spawn yields call.returned{failure} carrying the seam’s reason', async () => {
    const db = freshDb().db;
    const { runId, childPvId } = seedCall(db);
    const kick = vi.fn();
    const executor = createExecutor({
      db,
      masterKey: KEY,
      resolveDoc: resolveDocFor(db),
      adapters: testRegistry(),
      childRuns: {
        ensure: () => ({ ok: false, reason: 'child pipeline is archived' }),
        kick,
        result: () => ({ outcome: 'failure', outputs: {} }),
      },
    });
    const seen: EngineEvent[] = [];
    for await (const event of executor.perform(startChild(childPvId), runId)) seen.push(event);
    expect(seen).toEqual([
      {
        type: 'call.returned',
        runId,
        callNodeId: 'caller',
        attemptId: 'attempt-1',
        childRunId: 'child-1',
        childOutcome: 'failure',
        outputs: {},
        reason: 'child pipeline is archived',
      },
    ]);
    expect(kick).not.toHaveBeenCalled();
  });

  it('a child whose announcement never lands is never kicked', async () => {
    const db = freshDb().db;
    const { runId, childPvId, child } = seedCall(db);
    const kick = vi.fn();
    const executor = createExecutor({
      db,
      masterKey: KEY,
      resolveDoc: resolveDocFor(db),
      adapters: testRegistry(),
      childRuns: {
        ensure: () => ({ ok: true, run: child, terminal: false, announced: false }),
        kick,
        result: () => ({ outcome: 'failure', outputs: {} }),
      },
    });

    // `perform` is declared `AsyncIterable`, so take the iterator explicitly —
    // the pump drives it with `for await`, and this test drives the same
    // protocol by hand in order to STOP between the yield and the resume.
    const it = executor.perform(startChild(childPvId), runId)[Symbol.asyncIterator]();
    const first = await it.next();

    // Suspended AT the announcement. The pump has not folded it yet, so the
    // child must not have been kicked: this is the ordering the invariant rests
    // on, not an incidental detail of how the branch is written.
    if (first.done !== false) throw new Error('expected a call.started announcement');
    expect(first.value.type).toBe('call.started');
    expect(kick).not.toHaveBeenCalled();

    // The pump's `break` on a DROPPED event runs the iterator's `return()`
    // rather than resuming it (`driver.ts`). The announcement is never appended
    // and the kick never happens.
    if (it.return === undefined) throw new Error('expected an abandonable iterator');
    await it.return();
    expect(kick).not.toHaveBeenCalled();

    // What survives in production is a `pending` orphan — a child row that
    // never ran and spent nothing, which is the residual `childRunIds` is RIGHT
    // to omit (#1041). Deliberately NOT asserted here: `kick` is stubbed, so
    // nothing in this test can move the row either way and a status assertion
    // would pass just as readily for a broken executor. The spy above is the
    // whole signal.
  });

  it('an adopted TERMINAL child is resolved without a second announcement or a kick', async () => {
    const db = freshDb().db;
    const { runId, childPvId, child } = seedCall(db);
    const kick = vi.fn();
    const executor = createExecutor({
      db,
      masterKey: KEY,
      resolveDoc: resolveDocFor(db),
      adapters: testRegistry(),
      childRuns: {
        // The only shape `ensure` can return for a terminal child: it was
        // kicked to get there, and the kick was gated on the announcement.
        ensure: () => ({ ok: true, run: child, terminal: true, announced: true }),
        kick,
        result: () => ({ outcome: 'success', outputs: { ok: 1 } }),
      },
    });

    const seen: string[] = [];
    for await (const event of executor.perform(startChild(childPvId), runId)) seen.push(event.type);

    expect(seen).toEqual(['call.returned']);
    expect(kick).not.toHaveBeenCalled();
  });

  describe('#796 item 2 — wait: false', () => {
    const detachedStart = (pv: string) => ({ ...startChild(pv), wait: false });
    const exec = (db: Db, ensured: ReturnType<ChildRuns['ensure']>, kick: () => void) =>
      createExecutor({
        db,
        masterKey: KEY,
        resolveDoc: resolveDocFor(db),
        adapters: testRegistry(),
        childRuns: {
          ensure: () => ensured,
          kick,
          result: () => ({ outcome: 'failure', outputs: { leaked: 1 } }),
        },
      });

    it('announces, KICKS, then detaches — the kick is already done when call.detached is yielded', async () => {
      const db = freshDb().db;
      const { runId, childPvId, child } = seedCall(db);
      const kick = vi.fn();
      const executor = exec(db, { ok: true, run: child, terminal: false, announced: false }, kick);
      const it = executor.perform(detachedStart(childPvId), runId)[Symbol.asyncIterator]();
      const first = await it.next();
      expect(first.value).toMatchObject({ type: 'call.started', childRunId: 'child-1' });
      expect(kick).not.toHaveBeenCalled();
      const second = await it.next();
      expect(second.value).toEqual({
        type: 'call.detached',
        runId,
        callNodeId: 'caller',
        attemptId: 'attempt-1',
        childRunId: 'child-1',
      });
      // Kicked BEFORE the detach is appended: a detached node never re-emits
      // `startChild`, so nothing else would ever start this child.
      expect(kick).toHaveBeenCalledTimes(1);
      expect((await it.next()).done).toBe(true);
    });

    it('an adopted TERMINAL child detaches rather than returning its outcome', async () => {
      const db = freshDb().db;
      const { runId, childPvId, child } = seedCall(db);
      const kick = vi.fn();
      const seen: EngineEvent[] = [];
      for await (const e of exec(
        db,
        { ok: true, run: child, terminal: true, announced: true },
        kick,
      ).perform(detachedStart(childPvId), runId))
        seen.push(e);
      expect(seen.map((e) => e.type)).toEqual(['call.detached']);
      expect(kick).not.toHaveBeenCalled();
    });

    it('a REFUSED spawn still fails the node — call.returned{failure}, never a detach', async () => {
      const db = freshDb().db;
      const { runId, childPvId } = seedCall(db);
      const kick = vi.fn();
      const seen: EngineEvent[] = [];
      for await (const e of exec(db, { ok: false, reason: 'not found' }, kick).perform(
        detachedStart(childPvId),
        runId,
      ))
        seen.push(e);
      expect(seen).toMatchObject([{ type: 'call.returned', childOutcome: 'failure' }]);
      expect(kick).not.toHaveBeenCalled();
    });
  });
});

describe('createExecutor — config-sink secrets: dispatch resolution + redaction (item 7 / S3)', () => {
  // A synthetic activity that declares a secret SINK. No REAL activity declares
  // one until S4, and the SAVE gate (`createPipelineVersion`) uses the REAL
  // catalog, so a stored version can't carry a marker at a synthetic sink. These
  // tests therefore inject the sink catalog into the EXECUTOR and feed it the
  // marker-doc through a custom `resolveDoc` — exercising the real resolution +
  // redaction path against a doc the executor really would run.
  function sinkCatalog(over: Partial<ActivityCatalogEntry> = {}): ActivityCatalog {
    const entry: ActivityCatalogEntry = {
      type: 'secret_sink_test',
      title: 'Sink Test',
      description: 'A test sink.',
      kind: 'execution',
      category: 'general',
      idempotent: false,
      connectionKinds: ['http'],
      outputs: [],
      configSchema: z.record(z.string(), z.unknown()),
      secretSinkFields: ['secretHeaders'],
      ...over,
    };
    return new Map([[entry.type, entry]]);
  }

  /** A stored trivial version (satisfies the run FK) whose doc is REPLACED by
   * `markerNode` — the marker never passes the real-catalog save gate, so the
   * executor reads it via `resolveDoc`, not the DB row. */
  function seedMarkerRun(
    db: Db,
    markerNode: Node,
    opts: { ownerId?: string | null } = {},
  ): { doc: PipelineVersion; run: ReturnType<typeof createRun>; runId: string } {
    const ownerId = opts.ownerId === undefined ? 'local' : opts.ownerId;
    const pipeline = createPipeline(db, { ownerId: ownerId ?? 'local', name: 'P' });
    const stored = createPipelineVersion(
      db,
      {
        pipelineId: pipeline.id,
        params: [],
        outputs: [],
        nodes: [httpNode('placeholder', undefined, {})],
        edges: [],
        catalogVersion: CATALOG_VERSION,
      },
      { catalog: STUB_SAVE_CATALOG },
    );
    const doc: PipelineVersion = { ...stored, nodes: [markerNode] };
    const run = createRun(db, {
      ownerId,
      pipelineVersionId: stored.id,
      triggerId: null,
      parentRunId: null,
      params: {},
    });
    return { doc, run, runId: run.id };
  }

  function depsForDoc(
    db: Db,
    doc: PipelineVersion,
    over: { adapters?: ConnectorRegistry; masterKey?: Uint8Array; catalog?: ActivityCatalog } = {},
  ) {
    const resolveDoc: DocResolver = (id) => {
      if (id === doc.id) return doc;
      throw new Error(`unexpected pv ${id}`);
    };
    return {
      db,
      resolveDoc,
      executor: createExecutor({
        db,
        masterKey: over.masterKey ?? KEY,
        resolveDoc,
        adapters: over.adapters ?? testRegistry(),
        catalog: over.catalog ?? sinkCatalog(),
      }),
      alarms: refuseToArm,
    };
  }

  /** A synthetic node carrying a `{$secret}` marker at the declared sink. */
  async function seedNamedSecret(db: Db, name: string, plaintext: string, ownerId = 'local') {
    createSecret(db, {
      ref: `sref-${(seq += 1)}`,
      ciphertext: await encrypt(plaintext, KEY),
      ownerId,
      name,
    });
  }

  function markerNode(name: string, connectionId: string): Node {
    seq += 1;
    return {
      id: 'n1',
      type: 'secret_sink_test',
      config: { secretHeaders: { 'X-Api-Key': { $secret: name } } },
      connectionId,
      position: { x: seq, y: 0 },
    };
  }

  it('resolves the marker into secretFields (keyed by config path), never persisting the plaintext', async () => {
    const db = freshDb().db;
    const PLAINTEXT = 'sk-config-sink-value';
    await seedNamedSecret(db, 'my-key', PLAINTEXT);
    const connId = await seedConnection(db, 'http', {}, null);
    const { doc, run, runId } = seedMarkerRun(db, markerNode('my-key', connId));

    let received: Readonly<Record<string, string>> | undefined = { UNSET: 'yes' };
    let inputAtAdapter: unknown;
    const adapters = fakeHttpAdapter(async function* (ctx, _secret, secretFields) {
      received = secretFields;
      inputAtAdapter = ctx.input;
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });

    const state = await startRun(depsForDoc(db, doc, { adapters }), run);
    expect(state.status).toBe('success');

    // The adapter got the decrypted plaintext keyed by CONFIG PATH...
    expect(received).toEqual({ 'secretHeaders.X-Api-Key': PLAINTEXT });
    // ...ctx.input STILL carries only the inert marker (a NAME, safe to log)...
    expect((inputAtAdapter as Record<string, unknown>).secretHeaders).toEqual({
      'X-Api-Key': { $secret: 'my-key' },
    });
    // ...and NOTHING plaintext is in the durable log (event OR preparedInput).
    const raw = JSON.stringify(loadEngineEvents(db, runId));
    expect(raw).not.toContain(PLAINTEXT);
    expect(raw).not.toContain('preparedInput');
  });

  it('a marker naming a MISSING secret fails permanent (config_secret_not_found) with NO node.dispatched', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const { doc, run, runId } = seedMarkerRun(db, markerNode('no-such-secret', connId));

    const state = await startRun(depsForDoc(db, doc), run);
    expect(state.status).toBe('failure');
    // Pre-flight resolution → node fails while still `ready`, no durable dispatch.
    expect(eventTypes(db, runId)).not.toContain('node.dispatched');
    expect(loadEngineEvents(db, runId).find((e) => e.type === 'node.failed')).toMatchObject({
      error: expect.stringContaining("secret 'no-such-secret' not found"),
      kind: 'permanent',
      code: 'config_secret_not_found',
    });
  });

  it('a config-sink secret that will not decrypt fails config_secret_undecryptable, leaking no ciphertext', async () => {
    const db = freshDb().db;
    await seedNamedSecret(db, 'rotated-key', 'sk-under-the-OLD-key');
    const connId = await seedConnection(db, 'http', {}, null);
    const { doc, run, runId } = seedMarkerRun(db, markerNode('rotated-key', connId));

    const otherKey = new Uint8Array(32).fill(9);
    const state = await startRun(depsForDoc(db, doc, { masterKey: otherKey }), run);

    expect(state.status).toBe('failure');
    expect(eventTypes(db, runId)).not.toContain('node.dispatched');
    const failed = loadEngineEvents(db, runId).find((e) => e.type === 'node.failed');
    expect(failed).toMatchObject({ kind: 'permanent', code: 'config_secret_undecryptable' });
    expect((failed as { error: string }).error).not.toContain('sk-under');
  });

  it('owner-scopes the lookup — a secret owned by ANOTHER owner is not-found for this run', async () => {
    const db = freshDb().db;
    // The name exists, but under a DIFFERENT owner than the run.
    await seedNamedSecret(db, 'shared-name', 'not-yours', 'someone-else');
    const connId = await seedConnection(db, 'http', {}, null);
    const { doc, run, runId } = seedMarkerRun(db, markerNode('shared-name', connId), {
      ownerId: 'local',
    });

    const state = await startRun(depsForDoc(db, doc), run);
    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, runId).find((e) => e.type === 'node.failed')).toMatchObject({
      code: 'config_secret_not_found',
    });
  });

  it('a NULL-owner run cannot resolve a standalone secret (fail-closed, no owner namespace)', async () => {
    const db = freshDb().db;
    // Even a globally-present name must not resolve for a run with no owner.
    await seedNamedSecret(db, 'orphan-key', 'value', 'local');
    // A null-owner (shared) connection so this test isolates the CONFIG-SECRET
    // null-owner gate: a null-owner run is now also refused an OWNED connection
    // (#2 L13a authz), which would otherwise fail this run one gate earlier with
    // `connection_not_found`. A shared connection resolves, so the run reaches
    // and exercises the standalone-secret fail-closed this test is about.
    const connId = createConnection(db, {
      ownerId: null,
      name: 'Shared',
      kind: 'http',
      config: {},
      secretRef: null,
    }).id;
    const { doc, run, runId } = seedMarkerRun(db, markerNode('orphan-key', connId), {
      ownerId: null,
    });

    const state = await startRun(depsForDoc(db, doc), run);
    expect(state.status).toBe('failure');
    expect(loadEngineEvents(db, runId).find((e) => e.type === 'node.failed')).toMatchObject({
      code: 'config_secret_not_found',
    });
  });

  it('redacts a resolved plaintext an adapter echoes into a node.output AND node.succeeded outputs', async () => {
    const db = freshDb().db;
    const PLAINTEXT = 'sk-leaky-value';
    await seedNamedSecret(db, 'leaky', PLAINTEXT);
    const connId = await seedConnection(db, 'http', {}, null);
    const { doc, run, runId } = seedMarkerRun(db, markerNode('leaky', connId));

    // A hostile/buggy adapter that echoes the plaintext into both an output
    // stream event and the final outputs — the executor choke point must scrub both.
    const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
      yield { type: 'output', name: 'dbg', value: `saw ${PLAINTEXT} here` };
      yield { type: 'succeeded', outputs: { echoed: { nested: PLAINTEXT } } };
    });

    const state = await startRun(depsForDoc(db, doc, { adapters }), run);
    expect(state.status).toBe('success');

    const events = loadEngineEvents(db, runId);
    const out = events.find((e) => e.type === 'node.output') as { value: unknown } | undefined;
    expect(out?.value).toBe('saw *** here');
    const ok = events.find((e) => e.type === 'node.succeeded') as
      { outputs: Record<string, unknown> } | undefined;
    expect(ok?.outputs).toEqual({ echoed: { nested: '***' } });
    // Belt-and-braces: the plaintext appears NOWHERE in the durable log.
    expect(JSON.stringify(events)).not.toContain(PLAINTEXT);
  });

  it('refuses an over-cap adapter response before it reaches the redaction walker', async () => {
    const db = freshDb().db;
    const PLAINTEXT = 'sk-over-cap-value';
    await seedNamedSecret(db, 'over-cap', PLAINTEXT);
    const connId = await seedConnection(db, 'http', {}, null);
    const { doc, run, runId } = seedMarkerRun(db, markerNode('over-cap', connId));
    const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
      yield {
        type: 'succeeded',
        outputs: { body: `${PLAINTEXT}${'x'.repeat(MAX_ADAPTER_RESPONSE_BYTES)}` },
      };
    });

    const state = await startRun(depsForDoc(db, doc, { adapters }), run);

    expect(state.status).toBe('failure');
    const events = loadEngineEvents(db, runId);
    expect(events.find((e) => e.type === 'node.succeeded')).toBeUndefined();
    expect(events.find((e) => e.type === 'node.failed')).toMatchObject({
      kind: 'permanent',
      error: `adapter response exceeds the ${String(MAX_ADAPTER_RESPONSE_BYTES)}-byte limit`,
    });
    expect(JSON.stringify(events)).not.toContain(PLAINTEXT);
  });

  it('keeps an under-cap adapter response unchanged before redaction', async () => {
    const db = freshDb().db;
    const PLAINTEXT = 'sk-under-cap-value';
    await seedNamedSecret(db, 'under-cap', PLAINTEXT);
    const connId = await seedConnection(db, 'http', {}, null);
    const { doc, run, runId } = seedMarkerRun(db, markerNode('under-cap', connId));
    const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
      yield { type: 'succeeded', outputs: { body: `safe ${PLAINTEXT}` } };
    });

    const state = await startRun(depsForDoc(db, doc, { adapters }), run);

    expect(state.status).toBe('success');
    expect(loadEngineEvents(db, runId).find((e) => e.type === 'node.succeeded')).toMatchObject({
      outputs: { body: 'safe ***' },
    });
  });

  it('redacts a resolved plaintext an adapter echoes into a node.failed error message', async () => {
    const db = freshDb().db;
    const PLAINTEXT = 'sk-in-the-error';
    await seedNamedSecret(db, 'errkey', PLAINTEXT);
    const connId = await seedConnection(db, 'http', {}, null);
    const { doc, run, runId } = seedMarkerRun(db, markerNode('errkey', connId));

    const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
      yield { type: 'failed', kind: 'permanent', error: `boom: ${PLAINTEXT}` };
    });

    const state = await startRun(depsForDoc(db, doc, { adapters }), run);
    expect(state.status).toBe('failure');
    const failed = loadEngineEvents(db, runId).find((e) => e.type === 'node.failed') as
      { error: string } | undefined;
    expect(failed?.error).toBe('boom: ***');
    expect(JSON.stringify(loadEngineEvents(db, runId))).not.toContain(PLAINTEXT);
  });

  it("#1600 C8d — maps notReady to node.notReady, the attempt's end, with a plaintext echo redacted", async () => {
    const db = freshDb().db;
    const PLAINTEXT = 'sk-in-the-reason';
    await seedNamedSecret(db, 'waitkey', PLAINTEXT);
    const connId = await seedConnection(db, 'http', {}, null);
    const { doc, run, runId } = seedMarkerRun(db, markerNode('waitkey', connId));

    const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
      yield {
        type: 'notReady',
        reason: `'${PLAINTEXT}.csv' does not exist yet`,
        recheckAfterSeconds: 10,
        giveUpAfterSeconds: 60,
      };
    });

    const state = await startRun(
      { ...depsForDoc(db, doc, { adapters }), alarms: stubAlarms() },
      run,
    );
    expect(state.status).toBe('waiting');
    const events = loadEngineEvents(db, runId);
    expect(events.find((e) => e.type === 'node.notReady')).toMatchObject({
      reason: "'***.csv' does not exist yet",
      recheckAfterSeconds: 10,
      giveUpAfterSeconds: 60,
    });
    expect(events.map((e) => e.type)).toContain('node.recheckScheduled');
    expect(JSON.stringify(events)).not.toContain(PLAINTEXT);
  });

  it('folds the CONNECTION secret into the same choke-point pass (no scrub asymmetry)', async () => {
    // Deviation (b)'s guarantee: once a config sink pulls the choke point on,
    // the connection `secret` is redacted from the SAME emitted events — not
    // just the config-sink plaintext. Prove it with a NON-null connection secret
    // the adapter echoes alongside the config secret.
    const db = freshDb().db;
    const CONFIG_PLAINTEXT = 'sk-config-sink';
    const CONN_PLAINTEXT = 'sk-connection-cred';
    await seedNamedSecret(db, 'cfg', CONFIG_PLAINTEXT);
    const connId = await seedConnection(db, 'http', {}, CONN_PLAINTEXT);
    const { doc, run, runId } = seedMarkerRun(db, markerNode('cfg', connId));

    const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
      // A hostile adapter echoing BOTH plaintexts it was handed.
      yield {
        type: 'failed',
        kind: 'permanent',
        error: `leak ${CONN_PLAINTEXT} and ${CONFIG_PLAINTEXT}`,
      };
    });

    const state = await startRun(depsForDoc(db, doc, { adapters }), run);
    expect(state.status).toBe('failure');
    const failed = loadEngineEvents(db, runId).find((e) => e.type === 'node.failed') as
      { error: string } | undefined;
    expect(failed?.error).toBe('leak *** and ***');
    const raw = JSON.stringify(loadEngineEvents(db, runId));
    expect(raw).not.toContain(CONN_PLAINTEXT);
    expect(raw).not.toContain(CONFIG_PLAINTEXT);
  });
});

describe('createExecutor — worker-pool cap across concurrently-driven runs', () => {
  it('never runs more adapters at once than the configured concurrency', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);

    let live = 0;
    let peak = 0;
    const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
      live += 1;
      peak = Math.max(peak, live);
      await sleep(40);
      live -= 1;
      // The http_request node now carries its catalog output contract (F13b/#456
      // lowers it in on save), so a real adapter must yield those declared
      // outputs or the node fails validation — mirror the real adapter here.
      yield { type: 'succeeded', outputs: { status: 200, body: '', headers: {} } };
    });

    // ONE shared executor (shared p-limit) drives THREE runs concurrently.
    const d = deps(db, { adapters, concurrency: 2 });
    const runs = [seedRun(db, pvId), seedRun(db, pvId), seedRun(db, pvId)];
    const states = await Promise.all(runs.map((r) => startRun(d, r)));

    expect(states.every((s) => s.status === 'success')).toBe(true);
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBeGreaterThanOrEqual(2); // proves real overlap occurred (cap bit)
  });
});

describe('createExecutor — #1140 copy budget inside the global pool', () => {
  const entry = (type: string): ActivityCatalogEntry => ({
    type,
    title: type,
    description: 'A test activity.',
    kind: 'execution',
    category: 'general',
    idempotent: false,
    connectionKinds: ['http'],
    outputs: [],
    configSchema: z.object({}),
  });
  const catalog: ActivityCatalog = new Map([
    ['copy', entry('copy')],
    ['test_other', entry('test_other')],
  ]);
  const node = (id: string, type: string, connectionId: string): Node => {
    seq += 1;
    return { id, type, config: {}, connectionId, position: { x: seq, y: 0 } };
  };

  it('holds at most the copy budget of slots, and a non-copy activity still runs meanwhile', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvCopy = seedLegacyVersion(db, [node('c1', 'copy', connId)]);
    const pvOther = seedLegacyVersion(db, [node('o1', 'test_other', connId)]);

    const release = gate();
    let liveCopies = 0;
    let peakCopies = 0;
    let otherDone = false;
    const adapters = fakeHttpAdapter(async function* (ctx): AsyncIterable<ActivityEvent> {
      if (ctx.activityType === 'copy') {
        liveCopies += 1;
        peakCopies = Math.max(peakCopies, liveCopies);
        await release.held;
        liveCopies -= 1;
      } else {
        otherDone = true;
      }
      yield { type: 'succeeded', outputs: {} };
    });

    // Global cap 4 and copy budget 2: four long copies would take every global
    // slot without the budget, leaving the other run to wait for them.
    const d = deps(db, { adapters, catalog, concurrency: 4, copyConcurrency: 2 });
    const copyRuns = Promise.all([1, 2, 3, 4].map(() => startRun(d, seedRun(db, pvCopy))));
    await vi.waitFor(() => expect(liveCopies).toBe(2));
    const otherState = await startRun(d, seedRun(db, pvOther));
    expect(otherState.status).toBe('success');
    expect(otherDone).toBe(true);
    // Still only two copies hold slots after the other activity ran.
    expect(liveCopies).toBe(2);

    release.open();
    // Every queued copy ran to the end. The fixture's empty outputs do not meet
    // the real copy contract, so the runs finish `failure`; that is not under test.
    const finished = await copyRuns;
    expect(finished.every((r) => r.nodes['c1']?.attempts === 1)).toBe(true);
    expect(peakCopies).toBe(2);
  });
});

describe('createExecutor — item 7 / S4: http_request config-sink secret headers, end-to-end', () => {
  // The DIFFERENCE from the S3 block above: no synthetic catalog, no bypassed
  // save gate. The version is authored through the REAL `createPipelineVersion`
  // (default catalog), proving `http_request`'s `secretHeaders` sink now lets a
  // `{$secret}` marker PASS the save gate; the run uses the REAL `httpAdapter`
  // (via `testRegistry()`) with a mocked `fetch`, proving the resolved plaintext
  // reaches the wire as a header and NEVER the durable log.
  it('authors a marker past the real save gate, sends it as a header, keeps plaintext out of the log', async () => {
    const db = freshDb().db;
    const PLAINTEXT = 'sk-s4-end-to-end-secret';

    // A standalone named secret owned by the run owner.
    createSecret(db, {
      ref: `sref-s4-${(seq += 1)}`,
      ciphertext: await encrypt(PLAINTEXT, KEY),
      ownerId: 'local',
      name: 'api-key',
    });
    const connId = await seedConnection(db, 'http', {}, null);

    // The REAL save gate accepts the marker ONLY because `secretHeaders` is a
    // declared sink (S4) — a marker in `headers` would be refused here.
    const pvId = seedVersion(db, [
      httpNode('n1', connId, {
        url: 'https://api.example.com/thing',
        secretHeaders: { 'X-Api-Key': { $secret: 'api-key' } },
      }),
    ]);
    const run = seedRun(db, pvId);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new TextEncoder().encode('OK'), {
        status: 200,
        headers: new Headers({ 'x-h': '1' }),
      }),
    );

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('success');

    // The resolved plaintext went out under its declared header name...
    const sent = (fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(sent['X-Api-Key']).toBe(PLAINTEXT);

    // ...but NOTHING plaintext (nor a `preparedInput`) is in the durable run
    // log — `node.dispatched` carries no input, so the events never hold it.
    const raw = JSON.stringify(loadEngineEvents(db, run.id));
    expect(raw).not.toContain(PLAINTEXT);
    expect(raw).not.toContain('preparedInput');

    // What DOES persist is the inert `{$secret:api-key}` marker, in the stored
    // pipeline VERSION (a name, safe to persist/export/diff) — never plaintext.
    const stored = getPipelineVersion(db, pvId)!;
    expect(stored.nodes[0]!.config.secretHeaders).toEqual({ 'X-Api-Key': { $secret: 'api-key' } });
    expect(JSON.stringify(stored)).not.toContain(PLAINTEXT);
  });

  it('a NON-marker value at secretHeaders fails PERMANENT, never silently sending it', async () => {
    // #1480 — the save gate now parses the literal config against the adapter's own
    // schema, so a raw string at `secretHeaders` is refused at SAVE. A version saved
    // before that gate can still carry one; it is left in ctx.input at dispatch
    // (never resolved to a secretField), where the adapter's
    // `secretHeaders: z.record(SecretRefSchema)` rejects it as a permanent config
    // error. The fail-loud claim: a misauthored sink FAILS, it does not silently
    // drop the value onto the wire. Proven through the REAL httpAdapter.
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    // #1480 — the save gate now refuses this; inserted directly as a version saved before it
    const pvId = seedLegacyVersion(db, [
      httpNode('n1', connId, {
        url: 'https://api.example.com/thing',
        secretHeaders: { 'X-Api-Key': 'raw-plaintext-not-a-marker' },
      }),
    ]);
    const run = seedRun(db, pvId);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const state = await startRun(deps(db), run);
    expect(state.status).toBe('failure');
    // Fail-loud, not silent-drop: the misauthored request never reaches the wire.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      kind: 'permanent',
      // #1175 — anchored on the whole message: the fault is one line, not a blob.
      error: expect.stringMatching(/^invalid http_request activity config: [^\n]+$/),
    });
  });
});

// --- #2 L14c: CLI/subscription quota admission gate + window writer ----------

/**
 * The REAL `agent_cli` adapter over a stubbed supervisor (#799). Distinct from
 * `fakeAgentCliAdapter` below and NOT interchangeable with it: a fake that yields
 * `rate_limit` unconditionally proves the driver's writer, but says nothing about
 * whether `runAgentTask` can ever PRODUCE that terminal — which was the whole of
 * the #799 gap. Anything asserting the adapter→writer chain must use this.
 *
 * The stub returns one stderr line and a caller-chosen exit code; no subprocess
 * is spawned.
 */
function realAgentCliAdapter(stderrLine: string, exitCode: number): ConnectorRegistry {
  const supervisor: Supervisor = {
    spawnSupervised: () => ({
      events: {
        async *[Symbol.asyncIterator]() {
          yield { stream: 'stderr' as const, line: stderrLine };
        },
      },
      result: Promise.resolve({
        exitCode,
        signal: null,
        timedOut: false,
        aborted: false,
        killed: false,
        truncated: false,
      }),
    }),
    reapAllSupervised: () => Promise.resolve(),
  };
  // Build the REAL registry rather than hand-mapping the adapter, so these tests
  // also prove the registry binds `agent_cli` to this adapter.
  return createConnectorRegistry({ supervisor });
}

/** A fake `agent_cli` adapter yielding a caller-supplied terminal, so the quota
 * tests never spawn a real subprocess (the `noopSupervisor` would throw). */
function fakeAgentCliAdapter(run: ConnectorAdapter['runActivity']): ConnectorRegistry {
  const adapter: ConnectorAdapter = {
    kind: 'agent_cli',
    configSchema: z.object({}).passthrough(),
    testConnection: () => Promise.resolve({ ok: true, probed: 'config' }),
    runActivity: run,
  };
  return new Map([['agent_cli', adapter]]);
}

function agentTaskNode(
  id: string,
  connectionId: string | undefined,
  policy?: Node['policy'],
): Node {
  seq += 1;
  return {
    id,
    type: 'agent_task',
    config: { task: 'do work' },
    connectionId,
    position: { x: seq, y: 0 },
    ...(policy !== undefined ? { policy } : {}),
  };
}

/** An adapter runActivity that yields a subscription-quota `rate_limit` failure
 * carrying `retryAfterSeconds` — the reactive shape L14c's first slice emits. */
const rateLimit = (retryAfterSeconds: number): ConnectorAdapter['runActivity'] =>
  async function* () {
    yield { type: 'failed', kind: 'rate_limit', error: 'quota exhausted', retryAfterSeconds };
  };

describe('#2 L14c — quota window writer (driver, sole persister)', () => {
  it('records the reset window on an agent_cli rate_limit, anchored to the event ts', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'agent_cli', {}, 'k');
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);

    await startRun(deps(db, { adapters: fakeAgentCliAdapter(rateLimit(300)) }), run);

    const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
    expect(failed).toMatchObject({ code: 'rate_limit', connectionId: connId });
    // The window is anchored to the FAILURE EVENT's durable ts (not a fresh clock),
    // so it is a pure function of the frozen event and idempotent on replay. Read
    // the row's stored ts off the raw log to pin the exact `ts + retryAfter` epoch.
    const failedRow = db
      .select({ ts: runEvents.ts })
      .from(runEvents)
      .where(and(eq(runEvents.runId, run.id), eq(runEvents.type, 'node.failed')))
      .get();
    expect(failedRow).toBeDefined();
    expect(getConnectionQuotaResetEpoch(db, connId)).toBe(failedRow!.ts + 300 * 1000);
  });

  it('does NOT record a window for a provider-API rate_limit (no subscription quota)', async () => {
    // An `http` connection's `rate_limit` shares the code AND is stamped with its
    // resolved `connectionId` on the dispatched failure — so this proves the driver
    // gates the window writer on `kind === agent_cli`, not merely on the presence of
    // a connectionId. A provider-API 429 has no subscription quota window.
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y' })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield { type: 'failed', kind: 'rate_limit', error: 'slow down', retryAfterSeconds: 120 };
    });

    await startRun(deps(db, { adapters }), run);

    const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
    // The failure IS a rate_limit carrying both the hint and the connectionId, but
    // the connection is `http` not `agent_cli` → the driver records no window.
    expect(failed).toMatchObject({
      code: 'rate_limit',
      retryAfterSeconds: 120,
      connectionId: connId,
    });
    expect(getConnectionQuotaResetEpoch(db, connId)).toBeNull();
  });
});

describe('#2 L14c / #799 — an agent_task refusal ARMS the window (real adapter → writer)', () => {
  const QUOTA_CONN = {
    command: 'claude',
    quota: { exhaustionPattern: 'usage limit reached', resetWindowSeconds: 300 },
  };

  it('a quota-refused agent_task persists the connection window, with NO retry policy', async () => {
    // THE #799 DEFECT, end to end. Before the fix `runAgentTask` mapped this exit
    // to `succeeded`, so no `node.failed{rate_limit}` existed for the driver to
    // write a window from — a connection whose only consumers are `agent_task`
    // nodes could never learn it was spent, and hot-looped refused spawns forever.
    // The read side was never broken (the gate keys on connection KIND), which is
    // why this asserts the WRITE.
    //
    // Deliberately WITHOUT a retry policy: the window must arm regardless, because
    // the driver's writer folds the appended event before and independently of the
    // reducer's retry decision. If arming only worked for retry-configured nodes,
    // the gap would be half-open.
    const db = freshDb().db;
    const connId = await seedConnection(db, 'agent_cli', QUOTA_CONN, null);
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);

    await startRun(
      deps(db, { adapters: realAgentCliAdapter('Error: usage limit reached', 1) }),
      run,
    );

    const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
    expect(failed).toMatchObject({ code: 'rate_limit', connectionId: connId });
    const failedRow = db
      .select({ ts: runEvents.ts })
      .from(runEvents)
      .where(and(eq(runEvents.runId, run.id), eq(runEvents.type, 'node.failed')))
      .get();
    expect(getConnectionQuotaResetEpoch(db, connId)).toBe(failedRow!.ts + 300 * 1000);
  });

  it('the STATED tradeoff: with no retry policy the run now FAILS where it used to succeed', async () => {
    // Pinned as the headline behaviour change, not buried. `retryEligible` needs a
    // declared `policy.retry` budget, so an un-retried quota refusal settles the
    // node — and the run — to failure. That is the deliberate cost of refusing to
    // let a refusal masquerade as a success: previously the CLI's refusal TEXT
    // flowed into `${nodes.n1.output}` and every downstream node ran on it.
    const db = freshDb().db;
    const connId = await seedConnection(db, 'agent_cli', QUOTA_CONN, null);
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);

    await startRun(
      deps(db, { adapters: realAgentCliAdapter('Error: usage limit reached', 1) }),
      run,
    );

    const finished = loadEngineEvents(db, run.id).find((e) => e.type === 'run.finished');
    expect(finished).toMatchObject({ outcome: 'failure' });
  });

  it('WITH a retry policy: the same refusal arms the window AND schedules a retry', async () => {
    // The other half of the fork. The pre-existing L7 test drives the FAKE adapter
    // over a pre-seeded window, so nothing covered real-refusal → window + alarm
    // together. Both must hold: the window is what stops the hot-loop for every
    // other node on the connection, the alarm is what makes THIS node wait it out.
    const db = freshDb().db;
    const connId = await seedConnection(db, 'agent_cli', QUOTA_CONN, null);
    const pvId = seedVersion(db, [
      agentTaskNode('n1', connId, { retry: 1, retryIntervalSeconds: 30 }),
    ]);
    const run = seedRun(db, pvId);

    await startRun(
      deps(db, {
        adapters: realAgentCliAdapter('Error: usage limit reached', 1),
        alarms: stubAlarms(),
      }),
      run,
    );

    expect(getConnectionQuotaResetEpoch(db, connId)).not.toBeNull();
    expect(eventTypes(db, run.id)).toContain('node.retryScheduled');
  });

  it('a NON-matching non-zero exit still succeeds and arms NOTHING', async () => {
    // The carve-out stays narrow at the integration level too: the "exit code is
    // data" contract is intact for every outcome the pattern does not match.
    const db = freshDb().db;
    const connId = await seedConnection(db, 'agent_cli', QUOTA_CONN, null);
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);

    await startRun(deps(db, { adapters: realAgentCliAdapter('compile error', 2) }), run);

    const finished = loadEngineEvents(db, run.id).find((e) => e.type === 'run.finished');
    expect(finished).toMatchObject({ outcome: 'success' });
    expect(getConnectionQuotaResetEpoch(db, connId)).toBeNull();
  });

  it('a connection with NO quota hint arms nothing (opt-in), and the run succeeds', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'agent_cli', { command: 'claude' }, null);
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);

    await startRun(
      deps(db, { adapters: realAgentCliAdapter('Error: usage limit reached', 1) }),
      run,
    );

    const finished = loadEngineEvents(db, run.id).find((e) => e.type === 'run.finished');
    expect(finished).toMatchObject({ outcome: 'success' });
    expect(getConnectionQuotaResetEpoch(db, connId)).toBeNull();
  });
});

describe('#816 — classifyActivityTypes scopes the WRITE side only', () => {
  it('an agent_task refusal on a connection scoped to llm_call arms NO window and the run SUCCEEDS', async () => {
    // The end-to-end form of the #816 escape hatch: an operator who wants
    // `llm_call` quota-classified but not `agent_task` gets the pre-#799
    // exit-code-is-data contract back on the agent shape — and, critically, no
    // connection-wide window, so no sibling run is admission-gated by it.
    const db = freshDb().db;
    const connId = await seedConnection(
      db,
      'agent_cli',
      {
        command: 'claude',
        quota: {
          exhaustionPattern: 'usage limit reached',
          resetWindowSeconds: 300,
          classifyActivityTypes: ['llm_call'],
        },
      },
      null,
    );
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);

    await startRun(
      deps(db, { adapters: realAgentCliAdapter('Error: usage limit reached', 1) }),
      run,
    );

    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toBeUndefined();
    expect(getConnectionQuotaResetEpoch(db, connId)).toBeNull();
  });

  it('an EXPLICITLY scoped-IN agent_task still arms the window end to end', async () => {
    // The positive leg at the executor level: naming the shape must behave
    // identically to omitting `classifyActivityTypes`, or the scope would be a
    // silent opt-OUT wearing an opt-in's clothes.
    const db = freshDb().db;
    const connId = await seedConnection(
      db,
      'agent_cli',
      {
        command: 'claude',
        quota: {
          exhaustionPattern: 'usage limit reached',
          resetWindowSeconds: 300,
          classifyActivityTypes: ['agent_task'],
        },
      },
      null,
    );
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);

    await startRun(
      deps(db, { adapters: realAgentCliAdapter('Error: usage limit reached', 1) }),
      run,
    );

    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      code: 'rate_limit',
      connectionId: connId,
    });
    expect(getConnectionQuotaResetEpoch(db, connId)).not.toBeNull();
  });

  it('an EMPTY classifyActivityTypes fails the node at DISPATCH — the refusal is not a save gate', async () => {
    // Where the boundary refusal actually lands. The adapter `configSchema` is not
    // run when a Connection is saved, so an empty array persists fine and is
    // rejected on every dispatch instead. Pinned because the schema unit test
    // (`safeParse`) cannot see this path, and "refused at the boundary" would
    // otherwise read as "rejected at save".
    const db = freshDb().db;
    const connId = await seedConnection(
      db,
      'agent_cli',
      {
        command: 'claude',
        quota: {
          exhaustionPattern: 'usage limit reached',
          resetWindowSeconds: 300,
          classifyActivityTypes: [],
        },
      },
      null,
    );
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);

    await startRun(
      deps(db, { adapters: realAgentCliAdapter('Error: usage limit reached', 1) }),
      run,
    );

    const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
    expect(failed).toMatchObject({ kind: 'permanent' });
    // …and no quota window was armed off a config the adapter refused to read.
    expect(getConnectionQuotaResetEpoch(db, connId)).toBeNull();
  });

  it('a scoped-OUT shape is STILL admission-gated by a window the OTHER shape armed', async () => {
    // The asymmetry, pinned so nobody reads `classifyActivityTypes` as immunity.
    // The gate keys on the CONNECTION, not the shape, and that is the fail-safe
    // reading: a live window states the subscription account is exhausted, which
    // is true for every shape spending it. Scoping declares only whose output is
    // trustworthy EVIDENCE of exhaustion — here, `llm_call`'s. So an `agent_task`
    // node scoped out of classification is still refused dispatch.
    //
    // HONESTY NOTE: this is a CHARACTERIZATION pin, not evidence about
    // `classifyActivityTypes` — it passes identically without the field, because
    // the gate never consults `config.quota`. It guards the asymmetry against a
    // future change that makes the gate shape-aware. Mutation-proven against the
    // gate itself (disabling the `AGENT_CLI_CONNECTION_KIND` branch turns it red).
    const db = freshDb().db;
    const connId = await seedConnection(
      db,
      'agent_cli',
      {
        command: 'claude',
        quota: {
          exhaustionPattern: 'usage limit reached',
          resetWindowSeconds: 300,
          classifyActivityTypes: ['llm_call'],
        },
      },
      'k',
    );
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);
    const now = () => 1_000_000;
    recordConnectionQuotaExhaustion(db, connId, 1_000_000 + 60_000, 900_000);

    const neverCalled = vi.fn();
    const registry = fakeAgentCliAdapter(
      // eslint-disable-next-line require-yield
      async function* () {
        neverCalled();
        throw new Error('adapter should not run while the quota window is active');
      },
    );

    await startRun(deps(db, { adapters: registry, now }), run);

    expect(neverCalled).not.toHaveBeenCalled();
    expect(loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed')).toMatchObject({
      kind: 'transient',
      code: 'rate_limit',
    });
  });
});

describe('#2 L14c — quota admission gate (executor pre-flight)', () => {
  it('short-circuits an agent_cli dispatch during an active window WITHOUT spawning', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'agent_cli', {}, 'k');
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);
    // An active window: reset 60s in the future of the injected clock.
    const now = () => 1_000_000;
    recordConnectionQuotaExhaustion(db, connId, 1_000_000 + 60_000, 900_000);

    // This adapter MUST NOT be reached — a hit means the gate failed to fire.
    const neverCalled = vi.fn();
    const registry = fakeAgentCliAdapter(
      // eslint-disable-next-line require-yield
      async function* () {
        neverCalled();
        throw new Error('adapter should not run while the quota window is active');
      },
    );

    await startRun(deps(db, { adapters: registry, now }), run);

    expect(neverCalled).not.toHaveBeenCalled();
    const types = eventTypes(db, run.id);
    expect(types).not.toContain('node.dispatched');
    const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
    expect(failed).toMatchObject({ kind: 'transient', code: 'rate_limit', retryAfterSeconds: 60 });
    // A pre-dispatch failure carries NO connectionId, so the writer does not
    // re-record the window it is reacting to.
    expect(failed).not.toHaveProperty('connectionId');
  });

  it('does NOT gate once the window has elapsed (dispatch proceeds to the adapter)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'agent_cli', {}, 'k');
    const pvId = seedVersion(db, [agentTaskNode('n1', connId)]);
    const run = seedRun(db, pvId);
    // A window that reset in the PAST relative to the injected clock → not active.
    const now = () => 2_000_000;
    recordConnectionQuotaExhaustion(db, connId, 1_500_000, 1_400_000);

    const reached = vi.fn();
    const registry = fakeAgentCliAdapter(async function* () {
      reached();
      yield { type: 'succeeded', outputs: { result: 'ok' } };
    });

    await startRun(deps(db, { adapters: registry, now }), run);

    expect(reached).toHaveBeenCalledTimes(1);
    expect(eventTypes(db, run.id)).toContain('node.dispatched');
  });

  it('a gated node WITH a retry policy actually arms a retry at the window end (flows through L7)', async () => {
    // The gate emits `kind:'transient'` + `retryAfterSeconds` precisely so it
    // flows through the L7 retry path exactly like an adapter-reported rate_limit
    // — so a gated node that DECLARES a retry budget must genuinely arm a retry
    // (not merely fail-shaped-as-transient). The same injected clock drives both
    // the gate's remaining-window math and the retry's `dueAt`, so the armed alarm
    // lands exactly at the window reset, WITHOUT ever reaching the adapter.
    const db = freshDb().db;
    const connId = await seedConnection(db, 'agent_cli', {}, 'k');
    const pvId = seedVersion(db, [
      agentTaskNode('n1', connId, { retry: 1, retryIntervalSeconds: 300 }),
    ]);
    const run = seedRun(db, pvId);
    const now = () => 1_000_000;
    recordConnectionQuotaExhaustion(db, connId, 1_000_000 + 60_000, 900_000);

    const neverCalled = vi.fn();
    const registry = fakeAgentCliAdapter(
      // eslint-disable-next-line require-yield
      async function* () {
        neverCalled();
        throw new Error('adapter should not run while the quota window is active');
      },
    );
    const alarms = stubAlarms();

    await startRun(deps(db, { adapters: registry, now, alarms }), run);

    // The gate short-circuited (no dispatch), yet a real retry was armed — landing
    // at the window reset (now + the gate's 60s remaining), NOT the 300s static
    // policy interval, so the provider-authority hint governs (#602/L7).
    expect(neverCalled).not.toHaveBeenCalled();
    expect(eventTypes(db, run.id)).toContain('node.retryScheduled');
    expect(alarms.armed).toHaveLength(1);
    const [armed] = alarms.armed;
    expect(armed).toBeDefined();
    expect(armed!.dueAt).toBe(1_000_000 + 60_000);
    expect(armed!.ref).toMatchObject({ runId: run.id, nodeId: 'n1' });
  });
});

// ===========================================================================
// #2 L12 — the transcript augmentation: an `emitMessages: true` llm_call's
// `node.succeeded` gains a `messages` output (history + authored turns + the
// final assistant text), assembled at the executor's single succeeded site.
// ===========================================================================

describe('createExecutor — L12 emitMessages transcript + history threading', () => {
  function llmNode(id: string, connectionId: string, config: Record<string, unknown>): Node {
    seq += 1;
    return { id, type: 'llm_call', config, connectionId, position: { x: seq, y: 0 } };
  }

  /** A fake anthropic adapter that answers `ANS(<prompt-or-last-turn>)`. */
  function fakeLlmAdapter(text: (input: Record<string, unknown>) => string): ConnectorRegistry {
    const adapter: ConnectorAdapter = {
      kind: 'anthropic_api',
      configSchema: testRegistry().get('anthropic_api')!.configSchema,
      testConnection: () => Promise.resolve({ ok: true, probed: 'config' }),
      runActivity: async function* (ctx) {
        yield {
          type: 'succeeded',
          outputs: { text: text(ctx.input), stopReason: 'end_turn' },
        } satisfies ActivityEvent;
      },
    };
    return new Map([['anthropic_api', adapter]]);
  }

  function seedLlmVersion(db: Db, nodes: Node[], edges: { from: string; to: string }[]): string {
    const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
    const input: NewPipelineVersion = {
      pipelineId: pipeline.id,
      params: [],
      outputs: [],
      nodes,
      edges: edges.map(({ from, to }) => ({ id: `${from}->${to}`, from, to, on: 'success' })),
      catalogVersion: CATALOG_VERSION,
    };
    return createPipelineVersion(db, input, { catalog: STUB_SAVE_CATALOG }).id;
  }

  it('emits the transcript output and threads it through a downstream history ref (end-to-end)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'anthropic_api', {}, 'sk-test');
    const pvId = seedLlmVersion(
      db,
      [
        llmNode('a', connId, { prompt: 'first question', emitMessages: true }),
        llmNode('b', connId, {
          prompt: 'follow-up',
          history: '${nodes.a.output.messages}',
          emitMessages: true,
        }),
      ],
      [{ from: 'a', to: 'b' }],
    );
    const run = seedRun(db, pvId);

    const state = await startRun(
      deps(db, { adapters: fakeLlmAdapter((input) => `ANS(${String(input['prompt'])})`) }),
      run,
    );

    expect(state.status).toBe('success');
    const events = loadEngineEvents(db, run.id);
    const succeededA = events.find((e) => e.type === 'node.succeeded' && e.nodeId === 'a');
    expect(succeededA).toMatchObject({
      outputs: {
        text: 'ANS(first question)',
        messages: [
          { role: 'user', content: 'first question' },
          { role: 'assistant', content: 'ANS(first question)' },
        ],
      },
    });
    // b's transcript COMPOUNDS: a's turns (via the history ref), b's own turn,
    // b's completion — the multi-turn chain with zero mutable state.
    const succeededB = events.find((e) => e.type === 'node.succeeded' && e.nodeId === 'b');
    expect(succeededB).toMatchObject({
      outputs: {
        messages: [
          { role: 'user', content: 'first question' },
          { role: 'assistant', content: 'ANS(first question)' },
          { role: 'user', content: 'follow-up' },
          { role: 'assistant', content: 'ANS(follow-up)' },
        ],
      },
    });
  });

  it('emits NO messages key without the flag (contract and emission stay in lockstep)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'anthropic_api', {}, 'sk-test');
    const pvId = seedLlmVersion(db, [llmNode('a', connId, { prompt: 'q' })], []);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { adapters: fakeLlmAdapter(() => 'A') }), run);

    expect(state.status).toBe('success');
    const succeeded = loadEngineEvents(db, run.id).find((e) => e.type === 'node.succeeded');
    expect(succeeded).toMatchObject({ outputs: { text: 'A', stopReason: 'end_turn' } });
    expect((succeeded as { outputs: Record<string, unknown> }).outputs['messages']).toBeUndefined();
  });

  it('omits the assistant turn from the transcript on an EMPTY completion (never a manufactured empty turn)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'anthropic_api', {}, 'sk-test');
    const pvId = seedLlmVersion(
      db,
      [llmNode('a', connId, { prompt: 'q', emitMessages: true })],
      [],
    );
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { adapters: fakeLlmAdapter(() => '') }), run);

    expect(state.status).toBe('success');
    const succeeded = loadEngineEvents(db, run.id).find((e) => e.type === 'node.succeeded');
    expect(succeeded).toMatchObject({
      outputs: { text: '', messages: [{ role: 'user', content: 'q' }] },
    });
  });
});

describe('createExecutor — L12 transcript is connection-kind-agnostic (single choke-point)', () => {
  it('augments an agent_cli-kind llm_call the same way (emission keys off activityType, not adapter)', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'agent_cli', {}, null);
    const adapter: ConnectorAdapter = {
      kind: 'agent_cli',
      configSchema: testRegistry().get('agent_cli')!.configSchema,
      testConnection: () => Promise.resolve({ ok: true, probed: 'config' }),
      runActivity: async function* () {
        yield {
          type: 'succeeded',
          outputs: { text: 'CLI SAYS', stopReason: 'end_turn' },
        } satisfies ActivityEvent;
      },
    };
    const pipeline = createPipeline(db, { ownerId: 'local', name: 'P' });
    const pvId = createPipelineVersion(
      db,
      {
        pipelineId: pipeline.id,
        params: [],
        outputs: [],
        nodes: [
          {
            id: 'a',
            type: 'llm_call',
            config: { prompt: 'q', emitMessages: true },
            connectionId: connId,
            position: { x: 0, y: 0 },
          },
        ],
        edges: [],
        catalogVersion: CATALOG_VERSION,
      },
      { catalog: STUB_SAVE_CATALOG },
    ).id;
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db, { adapters: new Map([['agent_cli', adapter]]) }), run);

    expect(state.status).toBe('success');
    const succeeded = loadEngineEvents(db, run.id).find((e) => e.type === 'node.succeeded');
    expect(succeeded).toMatchObject({
      outputs: {
        text: 'CLI SAYS',
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: 'CLI SAYS' },
        ],
      },
    });
  });
});

describe('createExecutor — activity.warned (#750 empty-and-truncated completion)', () => {
  it('emits the advisory BEFORE the terminal, without changing the outcome or the outputs', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'succeeded',
        outputs: { text: '', stopReason: 'length' },
      } satisfies ActivityEvent;
    });

    const state = await startRun(deps(db, { adapters }), run);

    // #461's contract is UNTOUCHED: the node still succeeds. The warning is a
    // fact ABOUT the success, never a downgrade of it.
    expect(state.status).toBe('success');
    const events = loadEngineEvents(db, run.id);
    const types = events.map((e) => e.type);
    expect(types).toContain('activity.warned');
    expect(types.indexOf('activity.warned')).toBeLessThan(types.indexOf('node.succeeded'));

    const warned = events.find((e) => e.type === 'activity.warned');
    expect(warned).toMatchObject({
      runId: run.id,
      nodeId: 'n1',
      code: 'empty_truncated_completion',
    });
    // The executor stamps the attempt id, and the human sentence names the token.
    expect(typeof (warned as { attemptId?: unknown }).attemptId).toBe('string');
    expect(String((warned as { reason?: unknown }).reason)).toContain('length');

    // The terminal event is byte-identical to what it would have been without the
    // warning — this is an observability rider, not an outputs change.
    const succeeded = events.find((e) => e.type === 'node.succeeded');
    expect((succeeded as { outputs?: unknown }).outputs).toEqual({
      text: '',
      stopReason: 'length',
    });
  });

  // #1101 — the SECOND producer of the same durable event: an adapter yields the
  // advisory directly (the executor stamps ids only). The two cases below are the
  // ones the #750 derive-from-outputs shape structurally cannot express.
  it('maps an ADAPTER-yielded `warned` onto the durable event, before a SUCCESS terminal', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'warned',
        code: 'output_truncated',
        reason: 'output collection stopped at the 1024-byte cap',
      } satisfies ActivityEvent;
      yield { type: 'succeeded', outputs: { text: 'partial' } } satisfies ActivityEvent;
    });

    const state = await startRun(deps(db, { adapters }), run);

    expect(state.status).toBe('success');
    const events = loadEngineEvents(db, run.id);
    const types = events.map((e) => e.type);
    expect(types.indexOf('activity.warned')).toBeLessThan(types.indexOf('node.succeeded'));
    expect(events.find((e) => e.type === 'activity.warned')).toMatchObject({
      runId: run.id,
      nodeId: 'n1',
      code: 'output_truncated',
      reason: 'output collection stopped at the 1024-byte cap',
    });
    // The advisory changed NO outcome and NO outputs.
    expect(
      (events.find((e) => e.type === 'node.succeeded') as { outputs?: unknown }).outputs,
    ).toEqual({ text: 'partial' });
  });

  it('keeps the advisory on a FAILING attempt — it observes, it never decides', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'warned',
        code: 'output_truncated',
        reason: 'output collection stopped at the 1024-byte cap',
      } satisfies ActivityEvent;
      yield { type: 'failed', kind: 'transient', error: 'timed out' } satisfies ActivityEvent;
    });

    const state = await startRun(deps(db, { adapters }), run);

    expect(state.status).toBe('failure');
    const types = loadEngineEvents(db, run.id).map((e) => e.type);
    expect(types).toContain('activity.warned');
    expect(types.indexOf('activity.warned')).toBeLessThan(types.indexOf('node.failed'));
  });

  it('stays SILENT for an empty completion the provider did not truncate', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x/y', outputs: [] })]);
    const run = seedRun(db, pvId);
    const adapters = fakeHttpAdapter(async function* () {
      yield {
        type: 'succeeded',
        outputs: { text: '', stopReason: 'end_turn' },
      } satisfies ActivityEvent;
    });

    const state = await startRun(deps(db, { adapters }), run);

    expect(state.status).toBe('success');
    expect(loadEngineEvents(db, run.id).map((e) => e.type)).not.toContain('activity.warned');
  });
});

describe('createExecutor — events stream while the activity runs (#1135)', () => {
  const url = 'https://x/y';

  // `http_request` declares its outputs, so a success must carry them.
  const httpOutputs = { status: 200, body: '', headers: {} };

  it('a non-terminal event is durable while its node is still running', async () => {
    const g = gate();
    const adapters = fakeHttpAdapter(async function* () {
      yield { type: 'output', name: 'progress', value: 1 };
      await g.held;
      yield { type: 'succeeded', outputs: httpOutputs };
    });
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [httpNode('n1', connId, { url })]));

    const driving = startRun(deps(db, { adapters }), run);
    try {
      await until(
        () => eventTypes(db, run.id).includes('node.output'),
        'the output while the adapter is held',
      );
      expect(eventTypes(db, run.id)).not.toContain('node.succeeded');
    } finally {
      g.open();
    }

    expect((await driving).status).toBe('success');
    const nodeEvents = eventTypes(db, run.id).filter((t) => t.startsWith('node.'));
    expect(nodeEvents).toEqual(['node.dispatched', 'node.output', 'node.succeeded']);
  });

  it('the terminal is held until the adapter has finished cleaning up', async () => {
    // Folding a terminal can dispatch the next node, so it must not reach the
    // log while this adapter is still inside its own `finally`.
    let runId = '';
    let terminalSeenDuringCleanup: boolean | undefined;
    const adapters = fakeHttpAdapter(async function* () {
      try {
        yield { type: 'succeeded', outputs: httpOutputs };
      } finally {
        await sleep(20);
        terminalSeenDuringCleanup = eventTypes(db, runId).includes('node.succeeded');
      }
    });
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [httpNode('n1', connId, { url })]));
    runId = run.id;

    expect((await startRun(deps(db, { adapters }), run)).status).toBe('success');
    expect(terminalSeenDuringCleanup).toBe(false);
  });

  it('a streamed event survives an adapter that then throws', async () => {
    const adapters = fakeHttpAdapter(async function* () {
      yield { type: 'output', name: 'progress', value: 1 };
      throw new Error('adapter bug');
    });
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [httpNode('n1', connId, { url })]));

    expect((await startRun(deps(db, { adapters }), run)).status).toBe('failure');
    const nodeEvents = loadEngineEvents(db, run.id).filter((e) => e.type.startsWith('node.'));
    expect(nodeEvents.map((e) => e.type)).toEqual([
      'node.dispatched',
      'node.output',
      'node.failed',
    ]);
    expect(nodeEvents[2]).toMatchObject({ code: 'adapter_threw', error: 'adapter bug' });
  });

  it('a stream closed mid-activity still waits for the adapter to finish', async () => {
    // The pump closes a stream whose events it will only drop (a run that went
    // terminal elsewhere), then awaits it, so that no adapter work outlives the
    // drive lock. Closing must therefore wait for the adapter, not abandon it.
    const g = gate();
    let adapterFinished = false;
    const adapters = fakeHttpAdapter(async function* () {
      try {
        yield { type: 'output', name: 'progress', value: 1 };
        await g.held;
        yield { type: 'succeeded', outputs: httpOutputs };
      } finally {
        adapterFinished = true;
      }
    });
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [httpNode('n1', connId, { url })]));
    const { executor } = deps(db, { adapters });

    const stream = executor.perform(
      {
        type: 'dispatchNode',
        nodeId: 'n1',
        attemptId: 'n1-a1',
        preparedInput: { url },
        resolvedConnectionId: connId,
      },
      run.id,
    ) as AsyncGenerator<EngineEvent>;
    try {
      expect((await stream.next()).value).toMatchObject({ type: 'node.dispatched' });
      // Reaches the output while the adapter is still held at the gate.
      let second: IteratorResult<EngineEvent> | undefined;
      void stream.next().then((r) => {
        second = r;
      });
      await until(() => second !== undefined, 'the output while the adapter is held');
      expect(second).toMatchObject({ value: { type: 'node.output', name: 'progress' } });

      let closed = false;
      const closing = stream.return(undefined).then(() => {
        closed = true;
      });
      await sleep(30);
      expect(closed).toBe(false);
      expect(adapterFinished).toBe(false);

      g.open();
      await closing;
      expect(adapterFinished).toBe(true);
    } finally {
      g.open();
    }
  });
});

describe("createExecutor — CX2 (#1320): abortRun stops a cancelled run's dispatches", () => {
  /** Resolves when `signal` aborts. */
  const aborted = (signal: AbortSignal) =>
    new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));

  const failureOf = (db: Db, runId: string) =>
    loadEngineEvents(db, runId).find(
      (e): e is Extract<EngineEvent, { type: 'node.failed' }> => e.type === 'node.failed',
    );

  it('an in-flight adapter that THROWS on abort fails cancelled, not permanent ADAPTER_THREW', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]));
    const started = gate();
    // Many real adapters surface an abort as a rejected fetch/stream rather
    // than a terminal of their own. That is the cancel's effect, not a bug.
    // eslint-disable-next-line require-yield -- this adapter's whole point is that it only throws
    const adapters = fakeHttpAdapter(async function* (ctx): AsyncIterable<ActivityEvent> {
      started.open();
      await aborted(ctx.signal);
      throw new Error('The operation was aborted');
    });
    const cancels = createRunCancels();
    const d = { ...deps(db, { adapters }), cancels };

    const done = startRun(d, run);
    await started.held;
    cancels.request(run.id, { kind: 'operator' });
    cancels.poke(run.id);
    const state = await done;

    expect(state.status).toBe('cancelled');
    expect(failureOf(db, run.id)).toMatchObject({
      kind: 'cancelled',
      code: FAILURE_CODES.RUN_CANCELLED,
    });
  });

  it('an attempt still WAITING for a global slot fails cancelled at once, while another run holds the slot, and its adapter never runs', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]);
    const holder = seedRun(db, pvId);
    const victim = seedRun(db, pvId);
    const holderStarted = gate();
    const releaseHolder = gate();
    const adapterRuns: string[] = [];
    const adapters = fakeHttpAdapter(async function* (ctx): AsyncIterable<ActivityEvent> {
      adapterRuns.push(ctx.runId);
      holderStarted.open();
      await releaseHolder.held;
      yield { type: 'succeeded', outputs: { status: 200, body: '', headers: {} } };
    });
    const cancels = createRunCancels();
    // ONE global slot: the holder takes it, the victim's attempt queues behind it.
    const d = { ...deps(db, { adapters, concurrency: 1 }), cancels };

    const holderDone = startRun(d, holder);
    await holderStarted.held;
    const victimDone = startRun(d, victim);
    await until(
      () => eventTypes(db, victim.id).includes('node.dispatched'),
      'the victim attempt queued behind the global slot',
    );

    cancels.request(victim.id, { kind: 'operator' });
    cancels.poke(victim.id);
    const victimState = await victimDone;

    // Settled while the holder STILL holds the only slot.
    expect(victimState.status).toBe('cancelled');
    expect(failureOf(db, victim.id)).toMatchObject({
      kind: 'cancelled',
      code: FAILURE_CODES.RUN_CANCELLED,
    });
    expect(adapterRuns).toEqual([holder.id]);

    releaseHolder.open();
    expect((await holderDone).status).toBe('success');
    // The skipped attempt's queued slot resolves without ever starting it.
    await sleep(10);
    expect(adapterRuns).toEqual([holder.id]);
  });
});

describe('createExecutor — node.dispatched.input, the input a node ran with (#890)', () => {
  const dispatchedInput = (db: Db, runId: string, nodeId = 'n1') => {
    const ev = loadEngineEvents(db, runId).find(
      (e) => e.type === 'node.dispatched' && e.nodeId === nodeId,
    );
    if (ev?.type !== 'node.dispatched') throw new Error('no node.dispatched');
    return ev.input;
  };
  const dispatchedParams = (db: Db, runId: string, nodeId = 'n1') => {
    const ev = loadEngineEvents(db, runId).find(
      (e) => e.type === 'node.dispatched' && e.nodeId === nodeId,
    );
    if (ev?.type !== 'node.dispatched') throw new Error('no node.dispatched');
    return ev.params;
  };
  const succeeds = () =>
    fakeHttpAdapter(async function* () {
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
  const fails = () =>
    fakeHttpAdapter(async function* () {
      yield { type: 'failed', kind: 'permanent', error: 'boom' } satisfies ActivityEvent;
    });

  it('records the config AFTER ${} substitution, not the authored template', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(
      db,
      [httpNode('n1', connId, { url: 'https://x/${params.who}', outputs: [] })],
      [{ name: 'who', type: 'string', required: true }],
    );
    const run = createRun(db, {
      ownerId: 'local',
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params: { who: 'alice' },
    });
    await startRun(deps(db, { adapters: succeeds() }), run);
    const input = dispatchedInput(db, run.id);
    expect(input).toBeDefined();
    expect(JSON.parse(input!.text)).toMatchObject({ url: 'https://x/alice' });
    expect(input!.chars).toBe(input!.text.length);
    expect(input).not.toHaveProperty('truncated');
  });

  it('#1600 C0d records the user properties as the reducer resolved them, and withholds them on a secure node', async () => {
    const userPropertiesOf = (db: Db, runId: string) => {
      const ev = loadEngineEvents(db, runId).find((e) => e.type === 'node.dispatched');
      if (ev?.type !== 'node.dispatched') throw new Error('no node.dispatched');
      return ev.userProperties;
    };
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const authored = {
      ...httpNode('n1', connId, { url: 'https://x/y', outputs: [] }),
      userProperties: [
        { name: 'Who', value: 'user ${params.who}' },
        { name: 'Kind', value: 'nightly' },
      ],
    };
    const who = [{ name: 'who', type: 'string' as const, required: true }];
    const runOf = (pvId: string) =>
      createRun(db, {
        ownerId: 'local',
        pipelineVersionId: pvId,
        triggerId: null,
        parentRunId: null,
        params: { who: 'alice' },
      });
    const plain = runOf(seedVersion(db, [authored], who));
    await startRun(deps(db, { adapters: succeeds() }), plain);
    expect(userPropertiesOf(db, plain.id)).toEqual([
      { name: 'Who', value: 'user alice' },
      { name: 'Kind', value: 'nightly' },
    ]);

    const secure = runOf(
      seedVersion(db, [{ ...authored, policy: { secureInput: true, secureOutput: true } }], who),
    );
    await startRun(deps(db, { adapters: succeeds() }), secure);
    expect(userPropertiesOf(db, secure.id)).toEqual([
      { name: 'Who', value: SECURE_REDACTED },
      { name: 'Kind', value: SECURE_REDACTED },
    ]);
  });

  it('#1673 an attempt refused before dispatch records its user properties on node.failed, withheld on a secure node', async () => {
    const db = freshDb().db;
    const authored = {
      ...httpNode('n1', 'conn-does-not-exist', { url: 'https://x/y', outputs: [] }),
      userProperties: [{ name: 'Who', value: 'user ${params.who}' }],
    };
    const who = [{ name: 'who', type: 'string' as const, required: true }];
    const failedOf = async (n: typeof authored) => {
      const run = createRun(db, {
        ownerId: 'local',
        pipelineVersionId: seedVersion(db, [n], who),
        triggerId: null,
        parentRunId: null,
        params: { who: 'alice' },
      });
      await startRun(deps(db, { adapters: succeeds() }), run);
      const events = loadEngineEvents(db, run.id);
      expect(events.some((e) => e.type === 'node.dispatched')).toBe(false);
      const failed = events.find((e) => e.type === 'node.failed');
      if (failed?.type !== 'node.failed') throw new Error('no node.failed');
      expect(failed.code).toBe(FAILURE_CODES.CONNECTION_NOT_FOUND);
      return failed.userProperties;
    };
    expect(await failedOf(authored)).toEqual([{ name: 'Who', value: 'user alice' }]);
    expect(
      await failedOf({ ...authored, policy: { secureInput: true, secureOutput: true } }),
    ).toEqual([{ name: 'Who', value: SECURE_REDACTED }]);
  });

  it('#1673 a failure after node.dispatched does not repeat the user properties', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(
      db,
      seedVersion(db, [
        {
          ...httpNode('n1', connId, { url: 'https://x/y', outputs: [] }),
          userProperties: [{ name: 'Kind', value: 'nightly' }],
        },
      ]),
    );
    await startRun(deps(db, { adapters: fails() }), run);
    const events = loadEngineEvents(db, run.id);
    const dispatched = events.find((e) => e.type === 'node.dispatched');
    const failed = events.find((e) => e.type === 'node.failed');
    expect(dispatched?.type === 'node.dispatched' && dispatched.userProperties).toEqual([
      { name: 'Kind', value: 'nightly' },
    ]);
    expect(failed).toBeDefined();
    expect(failed).not.toHaveProperty('userProperties');
  });

  it('records NO parameters for a node that bound none — absent, not an empty record', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [
      { ...httpNode('n1', connId, { url: 'https://x/y', outputs: [] }), connectionParams: {} },
    ]);
    const run = seedRun(db, pvId);
    await startRun(deps(db, { adapters: succeeds() }), run);
    expect(dispatchedInput(db, run.id)).toBeDefined();
    expect(dispatchedParams(db, run.id)).toBeUndefined();
  });

  it('records the connection parameters the dispatch APPLIED, after ${} substitution', async () => {
    const db = freshDb().db;
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: { headers: { 'X-Endpoint': 'static.example' } },
      parameters: ['headers'],
      secretRef: null,
    }).id;
    const pvId = seedVersion(
      db,
      [
        {
          ...httpNode('n1', connId, { url: 'https://x/y', outputs: [] }),
          connectionParams: { headers: { 'X-Endpoint': '${params.host}' } },
        },
      ],
      [{ name: 'host', type: 'string', required: true }],
    );
    const run = createRun(db, {
      ownerId: 'local',
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params: { host: 'eu.example' },
    });
    await startRun(deps(db, { adapters: succeeds() }), run);
    const params = dispatchedParams(db, run.id)!;
    expect(JSON.parse(params.text)).toEqual({
      connectionParams: { headers: { 'X-Endpoint': 'eu.example' } },
    });
    expect(params.chars).toBe(params.text.length);
    // The config record stays the config: parameters are not folded into it.
    expect(JSON.parse(dispatchedInput(db, run.id)!.text)).not.toHaveProperty('connectionParams');
  });

  it("scrubs the connection's own secret out of a PARAMETER value too", async () => {
    const plain = 'sk-live-param-secret';
    const db = freshDb().db;
    const ref = `ref-${(seq += 1)}`;
    createSecret(db, { ref, ciphertext: await encrypt(plain, KEY) });
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: {},
      parameters: ['headers'],
      secretRef: ref,
    }).id;
    const pvId = seedVersion(db, [
      {
        ...httpNode('n1', connId, { url: 'https://x/y', outputs: [] }),
        connectionParams: { headers: { 'X-Pasted': plain } },
      },
    ]);
    const run = seedRun(db, pvId);
    await startRun(deps(db, { adapters: succeeds() }), run);
    const params = dispatchedParams(db, run.id)!;
    expect(params.text).not.toContain(plain);
    expect(JSON.parse(params.text)).toEqual({
      connectionParams: { headers: { 'X-Pasted': '***' } },
    });
  });

  it("stores a secure node's parameters only as the marker in run_events", async () => {
    const db = freshDb().db;
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'C',
      kind: 'http',
      config: {},
      parameters: ['headers'],
      secretRef: null,
    }).id;
    const n = {
      ...httpNode('n1', connId, { url: 'https://x/y', outputs: [] }),
      connectionParams: { headers: { 'X-Endpoint': 'private-host.example' } },
    };
    const pvId = seedVersion(db, [{ ...n, policy: { secureOutput: true } }]);
    const run = seedRun(db, pvId);
    await startRun(deps(db, { adapters: succeeds() }), run);
    const raw = db
      .select({ payload: runEvents.payload })
      .from(runEvents)
      .where(eq(runEvents.runId, run.id))
      .all()
      .map((r) => JSON.stringify(r.payload))
      .join('\n');
    expect(raw).not.toContain('private-host');
    expect(dispatchedParams(db, run.id)).toEqual({
      text: SECURE_REDACTED,
      chars: expect.any(Number),
    });
  });

  it("scrubs the connection's own secret out of a plain field, as a VALUE (escaped plaintext too)", async () => {
    // A quote makes the JSON text hold `\"`, so a scrub run on the TEXT would
    // miss it; the value-level scrub is what catches it.
    const plain = 'sk-live"quoted\\secret';
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, plain);
    const pvId = seedVersion(db, [
      httpNode('n1', connId, { url: 'https://x/y', headers: { 'X-Pasted': plain }, outputs: [] }),
    ]);
    const run = seedRun(db, pvId);
    await startRun(deps(db, { adapters: succeeds() }), run);
    const input = dispatchedInput(db, run.id)!;
    expect(input.text).not.toContain(JSON.stringify(plain).slice(1, -1));
    expect(JSON.parse(input.text)).toMatchObject({ headers: { 'X-Pasted': '***' } });
  });

  it("stores a secureInput node's input only as the marker in run_events", async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const n = httpNode('n1', connId, { url: 'https://x/private-path', outputs: [] });
    const pvId = seedVersion(db, [{ ...n, policy: { secureInput: true } }]);
    const run = seedRun(db, pvId);
    await startRun(deps(db, { adapters: succeeds() }), run);
    const raw = db
      .select({ payload: runEvents.payload })
      .from(runEvents)
      .where(eq(runEvents.runId, run.id))
      .all()
      .map((r) => JSON.stringify(r.payload))
      .join('\n');
    expect(raw).not.toContain('private-path');
    expect(dispatchedInput(db, run.id)).toEqual({
      text: SECURE_REDACTED,
      chars: expect.any(Number),
    });
  });

  it("records an llm_call's input and parameters only under capture: 'full' (#605's default promises no prompt text)", async () => {
    // Parameters too: a free-form connection setting (`agent_cli` `args`, an
    // `http` header) can be bound to upstream text, so they could carry a prompt.
    const db = freshDb().db;
    const ref = `ref-${(seq += 1)}`;
    createSecret(db, { ref, ciphertext: await encrypt('sk-test', KEY) });
    const connId = createConnection(db, {
      ownerId: 'local',
      name: 'A',
      kind: 'anthropic_api',
      config: {},
      parameters: ['model'],
      secretRef: ref,
    }).id;
    const llm = (id: string, config: Record<string, unknown>): Node => ({
      id,
      type: 'llm_call',
      config,
      connectionId: connId,
      connectionParams: { model: 'claude-shared-model' },
      position: { x: (seq += 1), y: 0 },
    });
    const pvId = seedVersion(db, [
      llm('meta', { prompt: 'the private prompt' }),
      llm('full', { prompt: 'the shared prompt', capture: 'full' }),
    ]);
    const run = seedRun(db, pvId);
    const adapter: ConnectorAdapter = {
      kind: 'anthropic_api',
      configSchema: testRegistry().get('anthropic_api')!.configSchema,
      testConnection: () => Promise.resolve({ ok: true, probed: 'config' }),
      runActivity: async function* () {
        yield {
          type: 'succeeded',
          outputs: { text: 'ok', stopReason: 'end_turn' },
        } satisfies ActivityEvent;
      },
    };
    await startRun(deps(db, { adapters: new Map([['anthropic_api', adapter]]) }), run);
    expect(dispatchedInput(db, run.id, 'meta')).toBeUndefined();
    expect(JSON.parse(dispatchedInput(db, run.id, 'full')!.text)).toMatchObject({
      prompt: 'the shared prompt',
    });
    expect(dispatchedParams(db, run.id, 'meta')).toBeUndefined();
    expect(JSON.parse(dispatchedParams(db, run.id, 'full')!.text)).toEqual({
      connectionParams: { model: 'claude-shared-model' },
    });
  });
});

// ===========================================================================
// #1600 OR41 C0a (#1 F3) — `policy.timeoutSeconds` is enforced: on expiry the
// attempt is aborted and fails `transient` with the reserved `timeout` code, so
// D4's retry policy applies to it like any other transient failure.
// ===========================================================================

describe('createExecutor — #1600 C0a: the activity timeout', () => {
  /** Resolves when `signal` aborts. */
  const aborted = (signal: AbortSignal) =>
    new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));

  const failureOf = (db: Db, runId: string) =>
    loadEngineEvents(db, runId).find(
      (e): e is Extract<EngineEvent, { type: 'node.failed' }> => e.type === 'node.failed',
    );

  /**
   * A hand-driven deadline: records each arm's delay, and `expire()` fires the
   * live one. Time is driven explicitly so the test needs no fake timers under
   * p-limit and the pump's async generators.
   */
  function manualDeadlines() {
    const armed: { ms: number; fire: () => void; cancelled: boolean }[] = [];
    return {
      armed,
      armDeadline: (ms: number, fire: () => void) => {
        const entry = { ms, fire, cancelled: false };
        armed.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
      expire() {
        const live = armed.filter((a) => !a.cancelled);
        expect(live).toHaveLength(1);
        live[0]!.fire();
      },
    };
  }

  const timedNode = (id: string, connId: string, timeoutSeconds: number, retry?: number): Node => ({
    ...httpNode(id, connId, { url: 'https://x' }),
    policy: { timeoutSeconds, ...(retry !== undefined ? { retry } : {}) },
  });

  async function runTimedOut(
    adapter: ConnectorAdapter['runActivity'],
    { retry }: { retry?: number } = {},
  ) {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [timedNode('n1', connId, 90, retry)]));
    const started = gate();
    const deadlines = manualDeadlines();
    const alarms = stubAlarms();
    const adapters = fakeHttpAdapter(async function* (ctx): AsyncIterable<ActivityEvent> {
      started.open();
      yield* adapter(ctx, null);
    });
    const done = startRun(deps(db, { adapters, armDeadline: deadlines.armDeadline, alarms }), run);
    await started.held;
    expect(deadlines.armed.map((a) => a.ms)).toEqual([90_000]);
    deadlines.expire();
    const state = await done;
    return { db, run, state, alarms, deadlines };
  }

  const timedOut = {
    kind: 'transient',
    code: FAILURE_CODES.TIMEOUT,
    error: 'activity timed out after 90s',
  };

  it('an adapter that reports the abort as its own `cancelled` failure ends `transient` / `timeout`', async () => {
    const { db, run, state } = await runTimedOut(async function* (ctx) {
      await aborted(ctx.signal);
      yield { type: 'failed', kind: 'cancelled', error: 'http request aborted' };
    });
    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject(timedOut);
  });

  it('a transient failure after the timeout is the timeout too', async () => {
    const { db, run } = await runTimedOut(async function* (ctx) {
      await aborted(ctx.signal);
      yield { type: 'failed', kind: 'transient', error: 'socket hang up' };
    });
    expect(failureOf(db, run.id)).toMatchObject(timedOut);
  });

  it('a PERMANENT failure the adapter still reached is kept: a retry would only repeat it', async () => {
    const { db, run } = await runTimedOut(
      async function* (ctx) {
        await aborted(ctx.signal);
        yield { type: 'failed', kind: 'permanent', error: 'http 400' };
      },
      { retry: 1 },
    );
    expect(failureOf(db, run.id)).toMatchObject({ kind: 'permanent', error: 'http 400' });
    expect(failureOf(db, run.id)?.code).not.toBe(FAILURE_CODES.TIMEOUT);
  });

  it('an adapter that THROWS on the abort ends `timeout`, not permanent ADAPTER_THREW', async () => {
    // eslint-disable-next-line require-yield -- this adapter's whole point is that it only throws
    const { db, run } = await runTimedOut(async function* (ctx) {
      await aborted(ctx.signal);
      throw new Error('The operation was aborted');
    });
    expect(failureOf(db, run.id)).toMatchObject(timedOut);
  });

  it('an adapter that just stops on the abort, with no terminal, ends `timeout`', async () => {
    // eslint-disable-next-line require-yield -- ends without a terminal on purpose
    const { db, run } = await runTimedOut(async function* (ctx) {
      await aborted(ctx.signal);
    });
    expect(failureOf(db, run.id)).toMatchObject(timedOut);
  });

  it('a success that still lands after the abort is kept: the work completed', async () => {
    const { db, run, state } = await runTimedOut(async function* (ctx) {
      await aborted(ctx.signal);
      yield { type: 'succeeded', outputs: { status: 200, body: '', headers: {} } };
    });
    expect(state.status).toBe('success');
    expect(failureOf(db, run.id)).toBeUndefined();
  });

  it('with retries left, a timed-out attempt is HELD for a retry (D4), not terminal', async () => {
    const { db, run, state, alarms } = await runTimedOut(
      async function* (ctx) {
        await aborted(ctx.signal);
        yield { type: 'failed', kind: 'cancelled', error: 'aborted' };
      },
      { retry: 1 },
    );
    expect(failureOf(db, run.id)).toMatchObject(timedOut);
    expect(state.status).not.toBe('failure');
    expect(eventTypes(db, run.id)).toContain('node.retryScheduled');
    expect(alarms.armed).toHaveLength(1);
  });

  // #1804 — a Script outside a transaction that had applied a block reports the
  // abort as `cancelled` + `partialWritePossible`. A transient timeout would let
  // D4 run that block again, so the timeout keeps the refusal: permanent.
  it('a refusal that work may have been applied stays unretried: permanent `timeout`, no retry', async () => {
    const { db, run, state, alarms } = await runTimedOut(
      async function* (ctx) {
        await aborted(ctx.signal);
        yield {
          type: 'failed',
          kind: 'cancelled',
          error: 'script aborted — 1 block(s) had already run, so this is not retried',
          partialWritePossible: true,
        };
      },
      { retry: 1 },
    );
    expect(failureOf(db, run.id)).toMatchObject({
      kind: 'permanent',
      code: FAILURE_CODES.TIMEOUT,
      error:
        'activity timed out after 90s — script aborted — 1 block(s) had already run, so this is not retried',
    });
    expect(state.status).toBe('failure');
    expect(eventTypes(db, run.id)).not.toContain('node.retryScheduled');
    expect(alarms.armed).toHaveLength(0);
  });

  it('a run cancel keeps a partial-write refusal `cancelled`, so the run ends cancelled', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [timedNode('n1', connId, 90, 1)]));
    const started = gate();
    const deadlines = manualDeadlines();
    const adapters = fakeHttpAdapter(async function* (ctx): AsyncIterable<ActivityEvent> {
      started.open();
      await aborted(ctx.signal);
      yield { type: 'failed', kind: 'cancelled', error: 'aborted', partialWritePossible: true };
    });
    const cancels = createRunCancels();
    const d = { ...deps(db, { adapters, armDeadline: deadlines.armDeadline }), cancels };
    const done = startRun(d, run);
    await started.held;
    cancels.request(run.id, { kind: 'operator' });
    cancels.poke(run.id);
    const state = await done;
    expect(state.status).toBe('cancelled');
    expect(failureOf(db, run.id)).toMatchObject({ kind: 'cancelled', error: 'aborted' });
  });

  it('each retry gets a FRESH budget: the retried attempt arms its own deadline, and times out again', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [timedNode('n1', connId, 90, 1)]));
    const deadlines = manualDeadlines();
    const adapters = fakeHttpAdapter(async function* (ctx): AsyncIterable<ActivityEvent> {
      await aborted(ctx.signal);
      yield { type: 'failed', kind: 'cancelled', error: 'aborted' };
    });
    let t = 1_700_000_000_000;
    const resolveDoc = resolveDocFor(db);
    // The production wiring in miniature (as `retry-alarm.test.ts`): the driver's
    // alarms ARE the clock, and the clock's retry handler drives that driver.
    const d = {
      db,
      resolveDoc,
      executor: createExecutor({
        db,
        masterKey: KEY,
        resolveDoc,
        adapters,
        armDeadline: deadlines.armDeadline,
      }),
      alarms: {
        arm: (input: Parameters<RetryAlarms['arm']>[0]) => clock.arm(input),
        find: (input: Parameters<RetryAlarms['find']>[0]) =>
          getWakeupByKey(db, input.kind, buildDedupeKey(input)),
      },
      drives: createRunDrives(),
      now: () => t,
    };
    const clock = createAlarmClock({
      db,
      handlers: [createRetryAlarmHandler(d)],
      now: () => t,
      log: silentLog(),
    });

    const first = startRun(d, run);
    await until(() => deadlines.armed.length === 1, 'the first attempt armed its deadline');
    deadlines.expire();
    await first;
    t += 30_000;
    clock.tick();
    await until(() => deadlines.armed.length === 2, 'the retried attempt armed its own deadline');
    deadlines.expire();
    await until(() => getRun(db, run.id)?.status === 'failure', 'the run failed');

    expect(deadlines.armed.map((a) => a.ms)).toEqual([90_000, 90_000]);
    const failures = loadEngineEvents(db, run.id).filter((e) => e.type === 'node.failed');
    expect(failures).toHaveLength(2);
    for (const f of failures) expect(f).toMatchObject(timedOut);
  });

  it('an attempt that finishes in time cancels its deadline and is never aborted by it', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [timedNode('n1', connId, 90)]));
    const deadlines = manualDeadlines();
    let signal: AbortSignal | undefined;
    const adapters = fakeHttpAdapter(async function* (ctx): AsyncIterable<ActivityEvent> {
      signal = ctx.signal;
      yield { type: 'succeeded', outputs: { status: 200, body: '', headers: {} } };
    });
    const state = await startRun(deps(db, { adapters, armDeadline: deadlines.armDeadline }), run);
    expect(state.status).toBe('success');
    expect(deadlines.armed).toHaveLength(1);
    expect(deadlines.armed[0]!.cancelled).toBe(true);
    // Aborted by `runAdapter`'s own `finally`, never by the deadline.
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).not.toBe(ACTIVITY_TIMEOUT_REASON);
  });

  it('a cancel that lands first owns the outcome: the attempt fails `cancelled`, and a later expiry changes nothing', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [timedNode('n1', connId, 90)]));
    const started = gate();
    const deadlines = manualDeadlines();
    const adapters = fakeHttpAdapter(async function* (ctx): AsyncIterable<ActivityEvent> {
      started.open();
      await aborted(ctx.signal);
      deadlines.armed[0]!.fire();
      yield { type: 'failed', kind: 'cancelled', error: 'http request aborted' };
    });
    const cancels = createRunCancels();
    const d = { ...deps(db, { adapters, armDeadline: deadlines.armDeadline }), cancels };
    const done = startRun(d, run);
    await started.held;
    cancels.request(run.id, { kind: 'operator' });
    cancels.poke(run.id);
    const state = await done;
    expect(state.status).toBe('cancelled');
    expect(failureOf(db, run.id)).toMatchObject({ kind: 'cancelled' });
    expect(failureOf(db, run.id)?.code).not.toBe(FAILURE_CODES.TIMEOUT);
  });

  it('a node with no timeout arms no deadline', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [httpNode('n1', connId, { url: 'https://x' })]));
    const deadlines = manualDeadlines();
    const adapters = fakeHttpAdapter(async function* (): AsyncIterable<ActivityEvent> {
      yield { type: 'succeeded', outputs: { status: 200, body: '', headers: {} } };
    });
    await startRun(deps(db, { adapters, armDeadline: deadlines.armDeadline }), run);
    expect(deadlines.armed).toEqual([]);
  });

  it('the default deadline is the real timer: a 1s timeout aborts a hung adapter', async () => {
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const run = seedRun(db, seedVersion(db, [timedNode('n1', connId, 1)]));
    const adapters = fakeHttpAdapter(async function* (ctx): AsyncIterable<ActivityEvent> {
      await aborted(ctx.signal);
      yield { type: 'failed', kind: 'cancelled', error: 'aborted' };
    });
    const state = await startRun(deps(db, { adapters }), run);
    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({ code: FAILURE_CODES.TIMEOUT, kind: 'transient' });
  });
});

describe('createExecutor — #1600 OR41 C1a: Copy · Files as-is', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });
  async function tempDir(prefix: string): Promise<string> {
    const d = await realpath(await mkdtemp(join(tmpdir(), prefix)));
    dirs.push(d);
    return d;
  }

  const failureOf = (db: Db, runId: string) =>
    loadEngineEvents(db, runId).find((e) => e.type === 'node.failed');

  function filesNode(source: string, sink: string, extra: Partial<Node> = {}): Node {
    return {
      id: 'n1',
      type: 'copy_files',
      config: { sourcePath: 'in.txt', pathType: 'file' },
      connectionIds: { source, sink },
      position: { x: 0, y: 0 },
      ...extra,
    };
  }

  it('binds two fs connections and no dataset, and copies through the real fs adapter', async () => {
    const src = await tempDir('exec-copy-files-src-');
    const dst = await tempDir('exec-copy-files-dst-');
    await writeFile(join(src, 'in.txt'), 'bytes as-is');
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'fs', { roots: [src] }, null);
    const sinkId = await seedConnection(db, 'fs', { roots: [dst], writable: true }, null);
    // A stray `datasetIds` stays inert: the entry declares no `datasetKinds`.
    const pvId = seedVersion(db, [
      filesNode(sourceId, sinkId, { datasetIds: { source: 'ds_not_there' } }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('success');
    expect(await readFile(join(dst, 'in.txt'), 'utf8')).toBe('bytes as-is');
  });

  it('#1600 OR41 C6c-1a — resolves the log connection, and the copy writes its log there', async () => {
    const src = await tempDir('exec-copy-files-src-');
    const dst = await tempDir('exec-copy-files-dst-');
    const logs = await tempDir('exec-copy-files-log-');
    await writeFile(join(src, 'in.txt'), 'bytes');
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'fs', { roots: [src] }, null);
    const sinkId = await seedConnection(db, 'fs', { roots: [dst], writable: true }, null);
    const logId = await seedConnection(db, 'fs', { roots: [logs], writable: true }, null);
    const pvId = seedVersion(db, [
      filesNode(sourceId, sinkId, {
        config: {
          sourcePath: 'in.txt',
          pathType: 'file',
          logLevel: 'info',
          logTo: 'folder',
          logFolder: '.',
        },
        connectionIds: { source: sourceId, sink: sinkId, log: logId },
      }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('success');
    const [file] = await readdir(logs);
    expect(file).toMatch(/^session-log\..*\.csv$/);
    expect(await readFile(join(logs, file!), 'utf8')).toContain('FileWrite,in.txt');
  });

  it('#1600 OR41 C6c-1a — refuses a log connection that does not exist, before dispatch, naming it', async () => {
    const src = await tempDir('exec-copy-files-src-');
    await writeFile(join(src, 'in.txt'), 'x');
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'fs', { roots: [src] }, null);
    const sinkId = await seedConnection(db, 'fs', { roots: [src], writable: true }, null);
    const pvId = seedVersion(db, [
      filesNode(sourceId, sinkId, {
        config: { sourcePath: 'in.txt', pathType: 'file', logTo: 'folder', logFolder: 'logs' },
        connectionIds: { source: sourceId, sink: sinkId, log: 'conn_gone' },
      }),
    ]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('failure');
    const failure = failureOf(db, run.id);
    expect(failure).toMatchObject({ error: expect.stringMatching(/^log connection: /) });
    // The durable `side` names the pair's two ends only.
    expect(failure).not.toHaveProperty('side');
  });

  it('refuses a sink connection that is not a file connection, before dispatch', async () => {
    const src = await tempDir('exec-copy-files-src-');
    await writeFile(join(src, 'in.txt'), 'x');
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'fs', { roots: [src] }, null);
    const sinkId = await seedConnection(db, 'sqlite', { roots: [src], path: 'x.db' }, null);
    const pvId = seedVersion(db, [filesNode(sourceId, sinkId)]);
    const run = seedRun(db, pvId);

    const state = await startRun(deps(db), run);

    expect(state.status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: FAILURE_CODES.CONNECTION_KIND_INVALID,
      side: 'sink',
    });
  });
});

describe('createExecutor — #1600 OR41 C1q: an inline Table · Query source', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });
  async function tempDir(prefix: string): Promise<string> {
    const d = await realpath(await mkdtemp(join(tmpdir(), prefix)));
    dirs.push(d);
    return d;
  }
  const failureOf = (db: Db, runId: string) =>
    loadEngineEvents(db, runId).find((e) => e.type === 'node.failed');

  /** A source store holding `orders` and an `etl_control` watermark row, and an empty sink store. */
  async function seedStores() {
    const root = await tempDir('exec-inline-');
    const src = new Database(join(root, 'src.db'));
    src.exec(
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, modified_at INTEGER);' +
        'INSERT INTO orders VALUES (1, 50), (2, 150), (3, 200);' +
        'CREATE TABLE etl_control (name TEXT PRIMARY KEY, last_wm INTEGER);' +
        "INSERT INTO etl_control VALUES ('orders', 100);",
    );
    src.close();
    const dst = new Database(join(root, 'dst.db'));
    dst.exec('CREATE TABLE stage (id INTEGER, modified_at INTEGER)');
    dst.close();
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'sqlite', { roots: [root], path: 'src.db' }, null);
    const sinkConn = await seedConnection(
      db,
      'sqlite',
      { roots: [root], path: 'dst.db', writable: true },
      null,
    );
    const sinkDs = createDataset(db, {
      ownerId: 'local',
      name: 'stage',
      connectionId: sinkConn,
      kind: 'table',
      config: { table: 'stage' },
      columns: [
        { name: 'id', type: 'integer', nullable: true },
        { name: 'modified_at', type: 'integer', nullable: true },
      ],
      parameters: [],
    }).id;
    return { root, db, sourceConn, sinkConn, sinkDs };
  }

  const mapping = [
    { source: 'id', sink: 'id', type: 'integer' },
    { source: 'modified_at', sink: 'modified_at', type: 'integer' },
  ];

  function inlineCopy(
    sourceConn: string,
    sinkConn: string,
    sinkDs: string,
    inline: NonNullable<Node['inlineDatasets']>['source'],
    extra: Partial<Node> = {},
  ): Node {
    return {
      id: 'copy1',
      type: 'copy',
      config: { mapping, mode: 'append' },
      connectionIds: { source: sourceConn, sink: sinkConn },
      datasetIds: { sink: sinkDs },
      inlineDatasets: { source: inline },
      position: { x: 1, y: 0 },
      ...extra,
    };
  }

  it('THE WATERMARK JOURNEY: Lookup reads the watermark, Copy binds it as :wm, and only newer rows land', async () => {
    const { root, db, sourceConn, sinkConn, sinkDs } = await seedStores();
    const lookup: Node = {
      id: 'lookup1',
      type: 'lookup',
      config: {},
      connectionId: sourceConn,
      inlineDatasets: {
        source: {
          kind: 'query',
          config: {
            sql: 'SELECT last_wm FROM etl_control WHERE name = :n',
            parameters: { n: 'orders' },
          },
        },
      },
      position: { x: 0, y: 0 },
    };
    const copy = inlineCopy(sourceConn, sinkConn, sinkDs, {
      kind: 'query',
      config: {
        sql: 'SELECT id, modified_at FROM orders WHERE modified_at > :wm ORDER BY id',
        parameters: { wm: '${nodes.lookup1.output.rows[0].last_wm}' },
      },
    });
    const pvId = seedVersion(
      db,
      [lookup, copy],
      [],
      [{ id: 'e1', from: 'lookup1', to: 'copy1', on: 'success' }],
    );

    const first = seedRun(db, pvId);
    expect((await startRun(deps(db), first)).status).toBe('success');
    expect(rowsOf(join(root, 'dst.db'), 'SELECT * FROM stage ORDER BY id')).toEqual([
      { id: 2, modified_at: 150 },
      { id: 3, modified_at: 200 },
    ]);
    // The bind value the run applied is on the dispatch record, as a saved
    // dataset's overrides are.
    const dispatchedCopy = loadEngineEvents(db, first.id).find(
      (e) => e.type === 'node.dispatched' && e.nodeId === 'copy1',
    );
    expect(
      dispatchedCopy?.type === 'node.dispatched' && JSON.parse(dispatchedCopy.params!.text),
    ).toEqual({
      datasetParams: { source: { wm: 100 } },
    });

    // Raise the watermark: a second run copies nothing new.
    const src = new Database(join(root, 'src.db'));
    src.exec("UPDATE etl_control SET last_wm = 200 WHERE name = 'orders'");
    src.close();
    const second = seedRun(db, pvId);
    expect((await startRun(deps(db), second)).status).toBe('success');
    expect(rowsOf(join(root, 'dst.db'), 'SELECT count(*) AS n FROM stage')).toEqual([{ n: 2 }]);
  });

  // #1600 OR41 C2b — Inline rows: the rows are in the node, read by no store.
  it('copies INLINE ROWS into a table, through whatever store the source end binds', async () => {
    const { root, db, sinkConn, sinkDs } = await seedStores();
    const fsConn = await seedConnection(db, 'fs', { roots: [root] }, null);
    const pvId = seedVersion(db, [
      inlineCopy(fsConn, sinkConn, sinkDs, {
        kind: 'inline',
        config: { content: '[{"id": 1, "modified_at": 10}, {"id": 2}]' },
      }),
    ]);
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('success');
    expect(rowsOf(join(root, 'dst.db'), 'SELECT * FROM stage ORDER BY id')).toEqual([
      { id: 1, modified_at: 10 },
      { id: 2, modified_at: null },
    ]);
    const dispatched = loadEngineEvents(db, run.id).find((e) => e.type === 'node.dispatched');
    expect(dispatched?.type === 'node.dispatched' && dispatched.datasetAddresses?.source).toEqual({
      kind: 'fs',
      store: INLINE_ROWS_ADDRESS_STORE,
      storeIdentity: null,
      object: null,
    });
  });

  it("copies an earlier activity's rows as dynamic Inline rows", async () => {
    const { root, db, sourceConn, sinkConn, sinkDs } = await seedStores();
    const lookup: Node = {
      id: 'lookup1',
      type: 'lookup',
      config: { firstRowOnly: false },
      connectionId: sourceConn,
      inlineDatasets: {
        source: { kind: 'query', config: { sql: 'SELECT id, modified_at FROM orders' } },
      },
      position: { x: 0, y: 0 },
    };
    const copy = inlineCopy(sourceConn, sinkConn, sinkDs, {
      kind: 'inline',
      config: { content: '${nodes.lookup1.output.rows}' },
    });
    const pvId = seedVersion(
      db,
      [lookup, copy],
      [],
      [{ id: 'e1', from: 'lookup1', to: 'copy1', on: 'success' }],
    );
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('success');
    expect(rowsOf(join(root, 'dst.db'), 'SELECT count(*) AS n FROM stage')).toEqual([{ n: 3 }]);
  });

  it('copies zero rows from an empty array', async () => {
    const { root, db, sourceConn, sinkConn, sinkDs } = await seedStores();
    const pvId = seedVersion(db, [
      inlineCopy(sourceConn, sinkConn, sinkDs, { kind: 'inline', config: { content: '[]' } }),
    ]);
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('success');
    expect(rowsOf(join(root, 'dst.db'), 'SELECT count(*) AS n FROM stage')).toEqual([{ n: 0 }]);
  });

  it('refuses dynamic rows that resolve to something other than rows, before dispatch', async () => {
    const { db, sourceConn, sinkConn, sinkDs } = await seedStores();
    const lookup: Node = {
      id: 'lookup1',
      type: 'lookup',
      config: {},
      connectionId: sourceConn,
      inlineDatasets: {
        source: { kind: 'query', config: { sql: 'SELECT id FROM orders ORDER BY id' } },
      },
      position: { x: 0, y: 0 },
    };
    const copy = inlineCopy(sourceConn, sinkConn, sinkDs, {
      kind: 'inline',
      config: { content: '${nodes.lookup1.output.firstRow}' },
    });
    const pvId = seedVersion(
      db,
      [lookup, copy],
      [],
      [{ id: 'e1', from: 'lookup1', to: 'copy1', on: 'success' }],
    );
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({ code: FAILURE_CODES.DATASET_PARAM_INVALID });
    expect(
      loadEngineEvents(db, run.id).some(
        (e) => e.type === 'node.dispatched' && e.nodeId === 'copy1',
      ),
    ).toBe(false);
  });

  it('copies a whole inline TABLE', async () => {
    const { root, db, sourceConn, sinkConn, sinkDs } = await seedStores();
    const pvId = seedVersion(db, [
      inlineCopy(sourceConn, sinkConn, sinkDs, { kind: 'table', config: { table: 'orders' } }),
    ]);
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('success');
    expect(rowsOf(join(root, 'dst.db'), 'SELECT count(*) AS n FROM stage')).toEqual([{ n: 3 }]);
  });

  it('refuses an inline table in a store it cannot live in (an fs connection), before dispatch', async () => {
    const { db, sinkConn, sinkDs, root } = await seedStores();
    const fsConn = await seedConnection(db, 'fs', { roots: [root] }, null);
    const pvId = seedVersion(db, [
      inlineCopy(fsConn, sinkConn, sinkDs, { kind: 'table', config: { table: 'orders' } }),
    ]);
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: FAILURE_CODES.DATASET_CONNECTION_MISMATCH,
      side: 'source',
    });
    expect(loadEngineEvents(db, run.id).some((e) => e.type === 'node.dispatched')).toBe(false);
  });

  it('refuses a doc that bypassed the save gate with a source dataset AND an inline source', async () => {
    const { db, sourceConn, sinkConn, sinkDs } = await seedStores();
    const pvId = seedLegacyVersion(db, [
      inlineCopy(
        sourceConn,
        sinkConn,
        sinkDs,
        { kind: 'table', config: { table: 'orders' } },
        { datasetIds: { source: sinkDs, sink: sinkDs } },
      ),
    ]);
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({ code: FAILURE_CODES.DATASET_SOURCE_CONFLICT });
  });

  it('refuses a bind value that resolves to something SQL cannot bind', async () => {
    const { db, sourceConn, sinkConn, sinkDs } = await seedStores();
    const pvId = seedVersion(
      db,
      [
        inlineCopy(sourceConn, sinkConn, sinkDs, {
          kind: 'query',
          config: { sql: 'SELECT * FROM orders WHERE id = :x', parameters: { x: '${params.p}' } },
        }),
      ],
      [{ name: 'p', type: 'json', required: true }],
    );
    const run = createRun(db, {
      ownerId: 'local',
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params: { p: { not: 'bindable' } },
    });
    expect((await startRun(deps(db), run)).status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({ code: FAILURE_CODES.DATASET_PARAM_INVALID });
  });

  it('refuses a bind value that RESOLVES to a secret marker, before dispatch', async () => {
    const { db, sourceConn, sinkConn, sinkDs } = await seedStores();
    const pvId = seedVersion(
      db,
      [
        inlineCopy(sourceConn, sinkConn, sinkDs, {
          kind: 'query',
          config: { sql: 'SELECT * FROM orders WHERE id = :x', parameters: { x: '${params.p}' } },
        }),
      ],
      [{ name: 'p', type: 'json', required: true }],
    );
    const run = createRun(db, {
      ownerId: 'local',
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params: { p: { $secret: 'conn_1' } },
    });
    expect((await startRun(deps(db), run)).status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: FAILURE_CODES.DATASET_PARAM_SECRET_MARKER,
    });
    expect(loadEngineEvents(db, run.id).some((e) => e.type === 'node.dispatched')).toBe(false);
  });

  it('refuses an inline kind the activity does not accept on its source', async () => {
    const { db, sourceConn, sinkConn, sinkDs } = await seedStores();
    const copyEntry = sharedCatalog.get('copy')!;
    const catalog = new Map(sharedCatalog);
    catalog.set('copy', {
      ...copyEntry,
      datasetKinds: { source: ['delimited'], sink: copyEntry.datasetKinds!.sink },
    });
    const pvId = seedVersion(db, [
      inlineCopy(sourceConn, sinkConn, sinkDs, { kind: 'table', config: { table: 'orders' } }),
    ]);
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db, { catalog }), run)).status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({
      code: FAILURE_CODES.DATASET_KIND_INVALID,
      side: 'source',
    });
  });

  // #1478 — a file in a folder, kept with the pipeline, copied into a table.
  it('copies an inline DELIMITED file read through the fs connection’s roots', async () => {
    const { root, db, sinkConn, sinkDs } = await seedStores();
    await writeFile(join(root, 'orders.csv'), 'id,modified_at\n7,70\n8,80\n');
    const fsConn = await seedConnection(db, 'fs', { roots: [root] }, null);
    const pvId = seedVersion(db, [
      inlineCopy(fsConn, sinkConn, sinkDs, {
        kind: 'delimited',
        config: { path: join(root, 'orders.csv'), header: true },
      }),
    ]);
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('success');
    expect(rowsOf(join(root, 'dst.db'), 'SELECT * FROM stage ORDER BY id')).toEqual([
      { id: 7, modified_at: 70 },
      { id: 8, modified_at: 80 },
    ]);
  });

  it('refuses an inline file on an activity other than Copy, for a doc that bypassed save', async () => {
    const { root, db } = await seedStores();
    const fsConn = await seedConnection(db, 'fs', { roots: [root] }, null);
    const pvId = seedLegacyVersion(db, [
      {
        id: 'meta1',
        type: 'get_metadata',
        config: { fieldList: ['exists'] },
        connectionId: fsConn,
        inlineDatasets: {
          source: { kind: 'delimited', config: { path: 'orders.csv', header: true } },
        },
        position: { x: 0, y: 0 },
      },
    ]);
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({ code: FAILURE_CODES.DATASET_KIND_INVALID });
  });

  it('refuses an inline table that is the sink table itself (the physical self-copy check)', async () => {
    const { db, sinkConn, sinkDs } = await seedStores();
    const pvId = seedVersion(db, [
      inlineCopy(sinkConn, sinkConn, sinkDs, { kind: 'table', config: { table: 'stage' } }),
    ]);
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('failure');
    expect(failureOf(db, run.id)).toMatchObject({ code: FAILURE_CODES.DATASET_SELF_COPY });
  });
});

describe('createExecutor — a Lookup’s workspace Lookup max rows (#1600 OR41 C7d)', () => {
  const lookupCatalog: ActivityCatalog = new Map<string, ActivityCatalogEntry>([
    [
      'lookup',
      {
        type: 'lookup',
        title: 'Lookup',
        description: 'A test lookup.',
        kind: 'execution',
        category: 'general',
        idempotent: true,
        connectionKinds: ['http'],
        outputs: [],
        configSchema: z.object({}),
      },
    ],
    [
      'http_request',
      {
        type: 'http_request',
        title: 'HTTP',
        description: 'A test request.',
        kind: 'execution',
        category: 'general',
        idempotent: false,
        connectionKinds: ['http'],
        outputs: [],
        configSchema: z.object({}),
      },
    ],
  ]);

  async function ceilingSeen(
    type: string,
    ownerId: string | null,
  ): Promise<{ present: boolean; value: unknown }> {
    let seen: { present: boolean; value: unknown } = { present: false, value: undefined };
    const adapters = fakeHttpAdapter(async function* (ctx) {
      seen = { present: 'lookupMaxRows' in ctx, value: ctx.lookupMaxRows };
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    });
    const db = freshDb().db;
    putWorkspaceSettings(db, 'local', {
      ...DEFAULT_WORKSPACE_SETTINGS,
      defaultActivityTimeoutSeconds: null,
      lookupMaxRows: 250,
    });
    putWorkspaceSettings(db, 'other', {
      ...DEFAULT_WORKSPACE_SETTINGS,
      defaultActivityTimeoutSeconds: null,
      lookupMaxRows: 4000,
    });
    // Owned like the run, so the connection resolves for a run with no owner too.
    const connId = createConnection(db, {
      ownerId,
      name: 'C',
      kind: 'http',
      config: {},
      secretRef: null,
    }).id;
    const pvId = seedLegacyVersion(db, [
      { id: 'n1', type, config: {}, connectionId: connId, position: { x: 0, y: 0 } },
    ]);
    const run = createRun(db, {
      ownerId,
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params: {},
    });
    // Only what the adapter was handed is under test; the run's own outcome is
    // the real catalog's business (its `lookup` declares outputs this stub skips).
    await startRun(deps(db, { adapters, catalog: lookupCatalog }), run);
    return seen;
  }

  it('hands a Lookup its own owner’s value, never another workspace’s', async () => {
    expect(await ceilingSeen('lookup', 'local')).toEqual({ present: true, value: 250 });
  });

  it('hands a Lookup in a run with no owner the documented default', async () => {
    expect(await ceilingSeen('lookup', null)).toEqual({ present: true, value: 1000 });
  });

  it('omits the field for every other activity', async () => {
    expect(await ceilingSeen('http_request', 'local')).toEqual({
      present: false,
      value: undefined,
    });
  });
});

describe('createExecutor — what a dispatch records for audit (#1567 OR36)', () => {
  async function runOne(
    config: Record<string, unknown>,
    run: ConnectorAdapter['runActivity'] = async function* () {
      yield { type: 'succeeded', outputs: {} } satisfies ActivityEvent;
    },
    settings?: Partial<typeof DEFAULT_WORKSPACE_SETTINGS.runCapture>,
  ) {
    const db = freshDb().db;
    if (settings !== undefined) {
      putWorkspaceSettings(db, 'local', {
        ...DEFAULT_WORKSPACE_SETTINGS,
        runCapture: { ...DEFAULT_WORKSPACE_SETTINGS.runCapture, ...settings },
      });
    }
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(
      db,
      [httpNode('n1', connId, config)],
      [{ name: 'file', type: 'string', required: false, default: 'orders_2026-10.csv' }],
    );
    const r = seedRun(db, pvId);
    await startRun(deps(db, { adapters: fakeHttpAdapter(run) }), r);
    const events = loadEngineEvents(db, r.id);
    return {
      dispatched: events.find((e) => e.type === 'node.dispatched'),
      failed: events.find((e) => e.type === 'node.failed'),
    };
  }

  it('records how each ${} field became its value', async () => {
    const { dispatched } = await runOne({ url: 'https://x.test/${params.file}' });
    expect(dispatched?.type === 'node.dispatched' && dispatched.expressions).toBeTruthy();
    const text = dispatched?.type === 'node.dispatched' ? dispatched.expressions?.text : '';
    expect(JSON.parse(text ?? '')).toEqual({
      url: {
        template: 'https://x.test/${params.file}',
        value: 'https://x.test/orders_2026-10.csv',
        operands: { 'params.file': 'orders_2026-10.csv' },
      },
    });
  });

  it('keeps a 20,000-character input whole by default, and cuts it at the workspace cap', async () => {
    const body = 'x'.repeat(20_000);
    const whole = await runOne({ body });
    const wholeInput =
      whole.dispatched?.type === 'node.dispatched' ? whole.dispatched.input : undefined;
    expect(wholeInput?.truncated).toBeUndefined();
    expect(JSON.parse(wholeInput?.text ?? '{}')).toMatchObject({ body });

    const cut = await runOne({ body }, undefined, { inputMaxChars: 4000 });
    const cutInput = cut.dispatched?.type === 'node.dispatched' ? cut.dispatched.input : undefined;
    expect(cutInput).toMatchObject({ truncated: true, chars: wholeInput?.chars });
    expect(cutInput?.text).toHaveLength(4000);
  });

  it('records a thrown error’s cause chain and trimmed stack', async () => {
    const { failed } = await runOne({}, async function* () {
      yield* [];
      throw new Error('write failed', {
        cause: Object.assign(new Error('disk full'), { code: 'ENOSPC' }),
      });
    });
    expect(failed?.type === 'node.failed' && failed.code).toBe(FAILURE_CODES.ADAPTER_THREW);
    const detail = failed?.type === 'node.failed' ? failed.detail : undefined;
    expect(detail?.causes).toEqual([
      { message: 'write failed' },
      { message: 'disk full', code: 'ENOSPC' },
    ]);
    expect(detail?.stack?.length).toBeGreaterThan(0);
    for (const frame of detail?.stack ?? []) expect(frame).not.toMatch(/\/Users\/|\/home\//);
  });
});

describe('createExecutor — a Web Wait for callback and the public base URL (#1761)', () => {
  /** A Web Wait for callback whose request the fake adapter refuses at once. */
  async function runWebWait(publicBaseUrl: string | undefined) {
    let sent: unknown;
    const adapters = fakeHttpAdapter(async function* (ctx) {
      sent = ctx.callbackUri;
      yield { type: 'failed', kind: 'permanent', error: 'refused' };
    });
    const db = freshDb().db;
    const connId = await seedConnection(db, 'http', {}, null);
    const pvId = seedVersion(db, [
      {
        id: 'job',
        type: WEB_ACTIVITY_TYPE,
        connectionId: connId,
        config: {
          url: 'https://jobs.example.test/run',
          method: 'POST',
          waitForCallback: true,
          outputs: getActivity(WEB_ACTIVITY_TYPE)!.outputs,
        },
        position: { x: 0, y: 0 },
      },
    ]);
    const run = seedRun(db, pvId);
    await startRun(deps(db, { adapters, publicBaseUrl }), run);
    const events = loadEngineEvents(db, run.id);
    return { events, sent, warned: events.filter((e) => e.type === 'activity.warned') };
  }

  it('warns at dispatch, before the request, when the callback URL is on a loopback host', async () => {
    const { events, sent, warned } = await runWebWait('http://127.0.0.1:8080');
    expect(String(sent).startsWith('http://127.0.0.1:8080/api/external-wait/')).toBe(true);
    expect(warned).toEqual([
      expect.objectContaining({
        nodeId: 'job',
        code: WARNING_CODES.CALLBACK_URL_LOOPBACK,
        reason: expect.stringContaining('AUTONOMY_PUBLIC_URL') as unknown,
      }),
    ]);
    // It names the origin, never the token the URL carries.
    const token = String(sent).split('/').pop()!;
    expect((warned[0] as { reason: string }).reason).not.toContain(token);
    // It rides the failing attempt: written before the terminal.
    const types = events.map((e) => e.type);
    expect(types.indexOf('activity.warned')).toBeLessThan(types.indexOf('node.failed'));
  });

  it('says nothing for a base a remote endpoint can reach', async () => {
    const { sent, warned } = await runWebWait('https://studio.example.com/base');
    expect(String(sent).startsWith('https://studio.example.com/base/api/external-wait/')).toBe(
      true,
    );
    expect(warned).toEqual([]);
  });

  it('reads loopback as 127.0.0.0/8, ::1, localhost and the unspecified address, and nothing else', () => {
    for (const base of [
      'http://127.0.0.1:8080',
      'http://127.4.5.6',
      'http://127.1',
      'http://[::1]:8080/base',
      'http://[0:0:0:0:0:0:0:1]',
      'http://[::ffff:127.0.0.1]',
      'http://[::ffff:127.9.8.7]',
      'http://localhost:8080',
      'http://LOCALHOST.:8080',
      'http://studio.localhost.',
      'http://0.0.0.0:8080',
      'http://[::]:8080',
      'http://[::ffff:0.0.0.0]',
    ]) {
      expect(loopbackCallbackWarning(base), base).not.toBeNull();
    }
    for (const base of [
      'https://studio.example.com',
      'http://10.0.0.5:8080',
      'http://127.example.com',
      'http://localhost.example.com',
      'http://[::2]',
      'http://[::ffff:10.0.0.5]',
      'http://[::ffff:128.0.0.1]',
    ]) {
      expect(loopbackCallbackWarning(base), base).toBeNull();
    }
  });

  it('fails the node permanently, before any request, with no public base URL wired', async () => {
    const { events, sent } = await runWebWait(undefined);
    expect(sent).toBeUndefined();
    expect(events.find((e) => e.type === 'node.failed')).toMatchObject({
      kind: 'permanent',
      error: expect.stringContaining('AUTONOMY_PUBLIC_URL') as unknown,
    });
    expect(events.some((e) => e.type === 'activity.warned')).toBe(false);
  });
});

describe('createExecutor — #1600 OR41 C5a: Copy Load Incremental', () => {
  const dirs: string[] = [];
  const rowsOfDb = (db: Db, query: string) => db.all(sql.raw(query));
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  /** `orders` with an INTEGER watermark (one NULL), and an empty sink. */
  async function seedStores() {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'exec-incremental-')));
    dirs.push(root);
    const src = new Database(join(root, 'src.db'));
    src.exec(
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, modified_at INTEGER);' +
        'INSERT INTO orders VALUES (1, 50), (2, 150), (3, 200), (9, NULL);',
    );
    src.close();
    const dst = new Database(join(root, 'dst.db'));
    dst.exec('CREATE TABLE stage (id INTEGER, modified_at INTEGER)');
    dst.close();
    const db = freshDb().db;
    const sourceConn = await seedConnection(db, 'sqlite', { roots: [root], path: 'src.db' }, null);
    const sinkConn = await seedConnection(
      db,
      'sqlite',
      { roots: [root], path: 'dst.db', writable: true },
      null,
    );
    const sinkDs = createDataset(db, {
      ownerId: 'local',
      name: 'stage',
      connectionId: sinkConn,
      kind: 'table',
      config: { table: 'stage' },
      columns: [
        { name: 'id', type: 'integer', nullable: true },
        { name: 'modified_at', type: 'integer', nullable: true },
      ],
      parameters: [],
    }).id;
    const insert = (sql: string) => {
      const s = new Database(join(root, 'src.db'));
      s.exec(sql);
      s.close();
    };
    const staged = () => rowsOf(join(root, 'dst.db'), 'SELECT id FROM stage ORDER BY id');
    return { db, sourceConn, sinkConn, sinkDs, insert, staged };
  }

  const mapping = [
    { source: 'id', sink: 'id', type: 'integer' },
    { source: 'modified_at', sink: 'modified_at', type: 'integer' },
  ];
  const copyNode = (
    sourceConn: string,
    sinkConn: string,
    sinkDs: string,
    config: Record<string, unknown>,
    inline: NonNullable<Node['inlineDatasets']>['source'] = {
      kind: 'table',
      config: { table: 'orders' },
    },
  ): Node => ({
    id: 'copy1',
    type: 'copy',
    config: {
      mapping,
      mode: 'append',
      load: 'incremental',
      watermarkColumnName: 'modified_at',
      ...config,
    },
    connectionIds: { source: sourceConn, sink: sinkConn },
    datasetIds: { sink: sinkDs },
    inlineDatasets: { source: inline },
    position: { x: 1, y: 0 },
  });
  const watermarkOf = (db: Db, runId: string) => {
    const done = loadEngineEvents(db, runId).find(
      (e) => e.type === 'node.succeeded' && e.nodeId === 'copy1',
    );
    return done?.type === 'node.succeeded' ? done.outputs['watermark'] : undefined;
  };

  it('Automatic: copies every row first, then only the rows above the stored watermark, never moving it back', async () => {
    const { db, sourceConn, sinkConn, sinkDs, insert, staged } = await seedStores();
    const pvId = seedVersion(db, [copyNode(sourceConn, sinkConn, sinkDs, {})]);

    const first = seedRun(db, pvId);
    expect((await startRun(deps(db), first)).status).toBe('success');
    // The NULL-watermark row (9) is never copied.
    expect(staged()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(watermarkOf(db, first.id)).toEqual({ column: 'modified_at', old: null, new: 200 });

    insert('INSERT INTO orders VALUES (4, 300), (5, 120)');
    const second = seedRun(db, pvId);
    expect((await startRun(deps(db), second)).status).toBe('success');
    // 5 is a late row below the watermark: the documented caveat.
    expect(staged()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
    expect(watermarkOf(db, second.id)).toEqual({ column: 'modified_at', old: 200, new: 300 });

    insert('DELETE FROM orders WHERE id = 4');
    const third = seedRun(db, pvId);
    expect((await startRun(deps(db), third)).status).toBe('success');
    expect(staged()).toHaveLength(4);
    expect(watermarkOf(db, third.id)).toEqual({ column: 'modified_at', old: 300, new: 300 });
  });

  it('Automatic over a query: the statement is wrapped, a line comment and a trailing `;` included', async () => {
    const { db, sourceConn, sinkConn, sinkDs, insert, staged } = await seedStores();
    const pvId = seedVersion(db, [
      copyNode(
        sourceConn,
        sinkConn,
        sinkDs,
        {},
        {
          kind: 'query',
          config: {
            sql: 'SELECT id, modified_at FROM orders\nWHERE id <> :skip -- not 1\n;',
            parameters: { skip: 1 },
          },
        },
      ),
    ]);
    const first = seedRun(db, pvId);
    const status = (await startRun(deps(db), first)).status;
    expect(loadEngineEvents(db, first.id).find((e) => e.type === 'node.failed')).toBeUndefined();
    expect(status).toBe('success');
    expect(staged()).toEqual([{ id: 2 }, { id: 3 }]);
    insert('INSERT INTO orders VALUES (4, 300)');
    expect((await startRun(deps(db), seedRun(db, pvId))).status).toBe('success');
    expect(staged()).toEqual([{ id: 2 }, { id: 3 }, { id: 4 }]);
  });

  it('Expression: reads above the supplied old watermark and stores nothing', async () => {
    const { db, sourceConn, sinkConn, sinkDs, staged } = await seedStores();
    const pvId = seedVersion(
      db,
      [
        copyNode(sourceConn, sinkConn, sinkDs, {
          watermarkFrom: 'expression',
          watermarkOld: '${params.wm}',
        }),
      ],
      [{ name: 'wm', type: 'number', required: false, default: 100 }],
    );
    const run = seedRun(db, pvId);
    expect((await startRun(deps(db), run)).status).toBe('success');
    expect(staged()).toEqual([{ id: 2 }, { id: 3 }]);
    expect(watermarkOf(db, run.id)).toEqual({ column: 'modified_at', old: 100, new: 200 });
    expect(rowsOfDb(db, 'SELECT count(*) AS n FROM copy_watermarks')).toEqual([{ n: 0 }]);
  });

  it('refuses a second attempt on the same source while one holds it, transient', async () => {
    const { db, sourceConn, sinkConn, sinkDs, staged } = await seedStores();
    const pvId = seedVersion(db, [copyNode(sourceConn, sinkConn, sinkDs, {})]);
    const run = seedRun(db, pvId);
    const source = {
      id: 'inline',
      name: 'inline',
      kind: 'table' as const,
      config: { table: 'orders' },
      columns: [],
    };
    const sinkDataset = getDataset(db, sinkDs)!;
    const held = acquireCopyWatermark(db, {
      pipelineId: getPipelineVersion(db, pvId)!.pipelineId,
      nodeId: 'copy1',
      copyKey: copyWatermarkKey({
        source: { connectionId: sourceConn, dataset: source },
        sink: {
          connectionId: sinkConn,
          dataset: {
            id: sinkDataset.id,
            name: sinkDataset.name,
            kind: sinkDataset.kind,
            config: sinkDataset.config,
            columns: sinkDataset.columns,
          },
        },
        column: 'modified_at',
      }),
      column: 'modified_at',
      runId: 'run_other',
    });
    expect(held).not.toBe('busy');
    try {
      expect((await startRun(deps(db), run)).status).toBe('failure');
      const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
      expect(failed).toMatchObject({ kind: 'transient', code: FAILURE_CODES.COPY_WATERMARK_BUSY });
      expect(staged()).toEqual([]);
    } finally {
      if (held !== 'busy') held.release();
    }
    // Released by the failed attempt too: the next run copies.
    expect((await startRun(deps(db), seedRun(db, pvId))).status).toBe('success');
    expect(staged()).toHaveLength(3);
  });

  it('keys the stored watermark by source: other bind values through the same node start from nothing', async () => {
    const { db, sourceConn, sinkConn, sinkDs, staged } = await seedStores();
    const pvId = seedVersion(
      db,
      [
        copyNode(
          sourceConn,
          sinkConn,
          sinkDs,
          {},
          {
            kind: 'query',
            config: {
              sql: 'SELECT id, modified_at FROM orders WHERE id >= :min',
              parameters: { min: '${params.min}' },
            },
          },
        ),
      ],
      [{ name: 'min', type: 'number', required: false, default: 0 }],
    );
    expect((await startRun(deps(db), seedRun(db, pvId))).status).toBe('success');
    const other = createRun(db, {
      ownerId: 'local',
      pipelineVersionId: pvId,
      triggerId: null,
      parentRunId: null,
      params: { min: 2 },
    });
    expect((await startRun(deps(db), other)).status).toBe('success');
    // 1, 2, 3, then 2 and 3 again: the second source had no watermark yet.
    expect(staged()).toHaveLength(5);
    expect(rowsOfDb(db, 'SELECT count(*) AS n FROM copy_watermarks')).toEqual([{ n: 2 }]);
  });
});

/**
 * #1600 OR41 C5b — a Files as-is copy's Load Incremental through the executor:
 * the lease keyed by its folders, the stored time read as `old`, and stored
 * again once every file is written. Real files on a real clock, so it waits out
 * the settle margin before each run.
 */
describe('createExecutor — #1600 OR41 C5b: Copy · Files as-is Load Incremental', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });
  const dir = async (prefix: string) => {
    const d = await realpath(await mkdtemp(join(tmpdir(), prefix)));
    dirs.push(d);
    return d;
  };
  const settle = () => new Promise((r) => setTimeout(r, COPY_FILES_SETTLE_MS + 100));

  async function seed() {
    const src = await dir('exec-c5b-src-');
    const dst = await dir('exec-c5b-dst-');
    const db = freshDb().db;
    const sourceId = await seedConnection(db, 'fs', { roots: [src] }, null);
    const sinkId = await seedConnection(db, 'fs', { roots: [dst], writable: true }, null);
    const node: Node = {
      id: 'n1',
      type: 'copy_files',
      config: { sourcePath: '.', load: 'incremental' },
      connectionIds: { source: sourceId, sink: sinkId },
      position: { x: 0, y: 0 },
    };
    const pvId = seedVersion(db, [node]);
    return { src, dst, db, sourceId, sinkId, pvId };
  }
  const outputsOf = (db: Db, runId: string) => {
    const done = loadEngineEvents(db, runId).find((e) => e.type === 'node.succeeded');
    return done?.type === 'node.succeeded' ? done.outputs : undefined;
  };

  it('copies every file first, then only the files written since, through the stored time', async () => {
    const { src, dst, db, pvId } = await seed();
    await writeFile(join(src, 'a.txt'), 'a');
    await settle();
    const first = seedRun(db, pvId);
    expect((await startRun(deps(db), first)).status).toBe('success');
    const one = outputsOf(db, first.id)!;
    expect(one).toMatchObject({ filesWritten: 1, watermark: { old: null } });

    await writeFile(join(src, 'b.txt'), 'b');
    await rm(join(dst, 'a.txt'));
    await settle();
    const second = seedRun(db, pvId);
    expect((await startRun(deps(db), second)).status).toBe('success');
    const two = outputsOf(db, second.id)!;
    expect(two).toMatchObject({
      filesWritten: 1,
      watermark: { old: (one['watermark'] as { new: string }).new },
    });
    expect(await readdir(dst)).toEqual(['b.txt']);
    expect(
      db.all(sql.raw('SELECT column_name AS c, value_json AS v FROM copy_watermarks')),
    ).toEqual([
      { c: 'lastModified', v: JSON.stringify((two['watermark'] as { new: string }).new) },
    ]);
  }, 15_000);

  it('refuses a second attempt on the same folders while one holds it, transient', async () => {
    const { db, sourceId, sinkId, pvId } = await seed();
    const held = acquireCopyWatermark(db, {
      pipelineId: getPipelineVersion(db, pvId)!.pipelineId,
      nodeId: 'n1',
      copyKey: copyFilesWatermarkKey({
        sourceConnectionId: sourceId,
        sinkConnectionId: sinkId,
        input: { sourcePath: '.', load: 'incremental' },
      })!,
      column: 'lastModified',
      runId: 'run_other',
    });
    expect(held).not.toBe('busy');
    try {
      const run = seedRun(db, pvId);
      expect((await startRun(deps(db), run)).status).toBe('failure');
      const failed = loadEngineEvents(db, run.id).find((e) => e.type === 'node.failed');
      expect(failed).toMatchObject({
        kind: 'transient',
        code: FAILURE_CODES.COPY_WATERMARK_BUSY,
        error: expect.stringContaining('the same files'),
      });
    } finally {
      if (held !== 'busy') held.release();
    }
  });
});
