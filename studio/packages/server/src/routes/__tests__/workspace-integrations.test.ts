import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  INTEGRATION_CONCERNS,
  IntegrationChoicesSchema,
  IntegrationsResponseSchema,
  type IntegrationsResponse,
} from '@autonomy-studio/shared';
import { buildTestAppWithContext } from '../../__tests__/build-test-app.js';
import type { ProbeExec } from '../../integrations/probe.js';
import { getIntegrationChoices, putIntegrationChoices } from '../../repo/index.js';
import { freshDb } from '../../repo/__tests__/helpers.js';

/**
 * #1418 OR25 — `GET/PUT /api/workspace/integrations`: every concern with its
 * default, override and version status; overrides and turned-off options per
 * workspace. Probes and the latest source are stubbed, so the answers do not
 * depend on this machine's tools or the network.
 */
const BANNERS: Record<string, string> = {
  git: 'git version 2.39.5',
  python3: 'Python 3.9.6',
  uv: 'uv 0.4.30',
};
const exec: ProbeExec = async (command) => {
  const banner = BANNERS[command];
  if (banner === undefined) throw new Error('spawn ENOENT');
  return banner;
};

const latestBody = {
  versions: {
    'host_tools/git': { version: '2.47.0', changelogUrl: 'https://example.test/git-notes' },
    'host_tools/uv': { version: '0.4.30' },
  },
};

let app: FastifyInstance;

async function build(latestUrl: string | null) {
  ({ app } = await buildTestAppWithContext({
    integrations: {
      exec,
      latestUrl,
      fetchImpl: async () => new Response(JSON.stringify(latestBody), { status: 200 }),
    },
  }));
}

afterEach(async () => {
  await app.close();
});

async function get(): Promise<IntegrationsResponse> {
  const res = await app.inject({ method: 'GET', url: '/api/workspace/integrations' });
  expect(res.statusCode).toBe(200);
  return IntegrationsResponseSchema.parse(res.json());
}

const option = (body: IntegrationsResponse, concern: string, id: string) =>
  body.concerns.find((c) => c.concern === concern)!.options.find((o) => o.id === id)!;

describe('#1418 workspace integrations routes', () => {
  it('GET lists every concern with its default, before the workspace saves', async () => {
    await build(null);
    const body = await get();
    expect(body.stored).toBe(false);
    expect(body.concerns.map((c) => c.concern)).toEqual([...INTEGRATION_CONCERNS]);
    const formats = body.concerns.find((c) => c.concern === 'dataset_formats')!;
    expect(formats).toMatchObject({ defaultOption: 'delimited', override: null });
    expect(formats.effective).toBe('delimited');
    expect(body.latestSource).toEqual({ configured: false, checkedAt: null });
  });

  it('GET reports each probed version against its range', async () => {
    await build(null);
    const body = await get();
    expect(option(body, 'host_tools', 'git')).toMatchObject({
      installed: '2.39.5',
      supportedRange: '>=2.30',
      latest: null,
      status: 'ok',
    });
    expect(option(body, 'host_tools', 'python')).toMatchObject({
      installed: '3.9.6',
      status: 'unsupported',
    });
    expect(option(body, 'llm_providers', 'ollama')).toMatchObject({
      installed: null,
      status: 'not_installed',
    });
    expect(option(body, 'alert_channels', 'webhook').status).toBe('unknown');
    expect(option(body, 'host_tools', 'node')).toMatchObject({
      installed: process.versions.node,
      status: 'ok',
    });
  });

  it('GET reads update available from a stubbed latest-version source', async () => {
    await build('https://versions.test/latest.json');
    const body = await get();
    expect(body.latestSource.configured).toBe(true);
    expect(body.latestSource.checkedAt).not.toBeNull();
    expect(option(body, 'host_tools', 'git')).toMatchObject({
      installed: '2.39.5',
      latest: '2.47.0',
      status: 'update_available',
      changelogUrl: 'https://example.test/git-notes',
    });
    expect(option(body, 'host_tools', 'uv')).toMatchObject({ latest: '0.4.30', status: 'ok' });
  });

  it('PUT stores an override and a turned-off option; GET reads them back', async () => {
    await build(null);
    const res = await app.inject({
      method: 'PUT',
      url: '/api/workspace/integrations',
      payload: { overrides: { dataset_formats: 'json' }, disabled: { connection_kinds: ['gcs'] } },
    });
    expect(res.statusCode).toBe(200);
    const body = IntegrationsResponseSchema.parse(res.json());
    expect(body.stored).toBe(true);
    const formats = body.concerns.find((c) => c.concern === 'dataset_formats')!;
    expect(formats).toMatchObject({ override: 'json', effective: 'json' });
    expect(option(body, 'connection_kinds', 'gcs').enabled).toBe(false);
    expect(option(body, 'connection_kinds', 's3').enabled).toBe(true);
    expect((await get()).stored).toBe(true);
  });

  it('GET choices returns the stored choices alone, without probing', async () => {
    let probes = 0;
    ({ app } = await buildTestAppWithContext({
      integrations: {
        exec: async () => {
          probes += 1;
          throw new Error('spawn ENOENT');
        },
        latestUrl: null,
      },
    }));
    const empty = await app.inject({ method: 'GET', url: '/api/workspace/integrations/choices' });
    expect(empty.json()).toEqual({ overrides: {}, disabled: {} });
    await app.inject({
      method: 'PUT',
      url: '/api/workspace/integrations',
      payload: { overrides: { dataset_formats: 'json' }, disabled: { connection_kinds: ['gcs'] } },
    });
    probes = 0;
    const res = await app.inject({ method: 'GET', url: '/api/workspace/integrations/choices' });
    expect(IntegrationChoicesSchema.parse(res.json())).toEqual({
      overrides: { dataset_formats: 'json' },
      disabled: { connection_kinds: ['gcs'] },
    });
    expect(probes).toBe(0);
  });

  it.each([
    ['an unknown option', { overrides: { dataset_formats: 'nope' }, disabled: {} }],
    ['an option of another concern', { overrides: { dataset_formats: 'gcs' }, disabled: {} }],
    [
      'an override on a concern with no default',
      { overrides: { host_tools: 'git' }, disabled: {} },
    ],
    ['turning off an option that cannot be', { overrides: {}, disabled: { host_tools: ['git'] } }],
    ['an unknown concern', { overrides: { nope: 'x' }, disabled: {} }],
  ])('PUT refuses %s with 400 and stores nothing', async (_name, payload) => {
    await build(null);
    const res = await app.inject({
      method: 'PUT',
      url: '/api/workspace/integrations',
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect((await get()).stored).toBe(false);
  });
});

describe('#1418 workspace integrations repo', () => {
  it('keeps each owner to its own row', () => {
    const { db } = freshDb();
    putIntegrationChoices(db, 'a', { overrides: { dataset_formats: 'json' }, disabled: {} });
    putIntegrationChoices(db, 'b', { overrides: {}, disabled: { connection_kinds: ['gcs'] } });
    putIntegrationChoices(db, 'a', { overrides: { dataset_formats: 'parquet' }, disabled: {} });
    expect(getIntegrationChoices(db, 'a')).toEqual({
      choices: { overrides: { dataset_formats: 'parquet' }, disabled: {} },
      stored: true,
    });
    expect(getIntegrationChoices(db, 'b').choices.disabled).toEqual({ connection_kinds: ['gcs'] });
    expect(getIntegrationChoices(db, 'c')).toEqual({
      choices: { overrides: {}, disabled: {} },
      stored: false,
    });
  });
});
