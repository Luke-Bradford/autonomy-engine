import { vi } from 'vitest';

/**
 * #1206 — module mocks for the api surfaces EVERY test hits by accident.
 *
 * `vitest.setup.ts` now fails any test that reaches the real `fetch`, and the
 * first thing that guard found was the shell: `VersionBadge` and `UpdateBanner`
 * load on every mount, so every suite that renders the app shell — four of them
 * today, and any written tomorrow — was making two unmocked network attempts.
 * A per-file mock is closed under nothing; this is, which is the whole reason
 * the same retrofit appears four times in `routes.test.tsx`'s comments.
 *
 * Used from a `vi.mock` factory, which is why it is a plain function rather
 * than a value: the factory is hoisted above every import in the test file, so
 * it can only reach this through a lazy `await import(...)`.
 *
 *   vi.mock('./api/version', async () =>
 *     (await import('./testing/apiModuleMocks')).versionModuleMock());
 *
 * No `importActual` is needed: these two functions ARE the module's whole
 * surface, so there is nothing to spread. The return type is checked against
 * the real module through a TYPE-only import, which does not trip the mock.
 */
const TEST_BUILD = {
  version: '0.0.0-test',
  commit: 'testcommit',
  builtAt: '2026-01-01T00:00:00.000Z',
  arch: 'test-arch',
};

export function versionModuleMock(): typeof import('../api/version') {
  return {
    getVersion: vi.fn().mockResolvedValue(TEST_BUILD),
    // `latest: null` + `updateAvailable: false` is the honest quiet default —
    // the schema keeps those two deliberately distinct, so a test about the
    // banner must say which it means rather than inherit it from here.
    getUpdateStatus: vi.fn().mockResolvedValue({
      current: TEST_BUILD,
      latest: null,
      updateAvailable: false,
      notes: null,
    }),
    // Not managed and idle: the banner has nothing to drive, and a test that
    // is about the update flow says otherwise itself.
    getUpdateProgress: vi
      .fn()
      .mockResolvedValue({
        managed: false,
        phase: 'idle',
        request: null,
        result: null,
        rollbackAvailable: false,
      }),
    applyUpdate: vi.fn().mockRejectedValue(new Error('applyUpdate not stubbed')),
    rollbackUpdate: vi.fn().mockRejectedValue(new Error('rollbackUpdate not stubbed')),
  };
}

/**
 * #1481 OR32 — `api/demo` for a test that mounts the Pipelines page or an empty
 * Home without being about the demo: not loaded, and the two acts unreachable
 * (their buttons are the demo panel's own tests' business).
 */
export function demoModuleMock(): typeof import('../api/demo') {
  return {
    getDemoStatus: vi.fn().mockResolvedValue({ loaded: false }),
    loadDemo: vi.fn().mockRejectedValue(new Error('loadDemo not stubbed')),
    removeDemo: vi.fn().mockRejectedValue(new Error('removeDemo not stubbed')),
  };
}

/**
 * #1418 OR25 — `api/integrations` for a test that mounts the Datasets or
 * Connections page without being about integrations: nothing overridden,
 * nothing turned off, and the Integrations page's own calls unreachable.
 */
export function integrationsModuleMock(): typeof import('../api/integrations') {
  return {
    getIntegrationChoices: vi.fn().mockResolvedValue({ overrides: {}, disabled: {} }),
    getIntegrations: vi.fn().mockRejectedValue(new Error('getIntegrations not stubbed')),
    putIntegrations: vi.fn().mockRejectedValue(new Error('putIntegrations not stubbed')),
  };
}

/**
 * #1399 OR8 — `api/home` for a test that mounts Home without being about its
 * tiles: an empty workspace's summary, as the server answers it.
 */
export function homeModuleMock(): typeof import('../api/home') {
  const now = Date.UTC(2026, 0, 1);
  return {
    fetchHomeSummary: vi.fn().mockResolvedValue({
      generatedAt: now,
      runs: { since: '24h', windowStart: now - 86_400_000, total: 0, byStatus: [] },
      attention: { total: 0, items: [] },
      nextFires: [],
      recentPipelines: [],
      setup: { connection: false, pipeline: false, run: false, trigger: false },
    }),
  };
}
