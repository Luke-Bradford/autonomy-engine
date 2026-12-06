import { describe, expect, it } from 'vitest';
import {
  ReleaseManifestSchema,
  UpdateRequestSchema,
  UpdateResultSchema,
  UpdateProgressSchema,
  WorkspaceEventSchema,
} from '../../index.js';

const BUILD = {
  version: '2026.12.06',
  commit: 'e93ebf8',
  builtAt: '2026-12-06T09:12:44.000Z',
  arch: 'arm64',
};
const SHA = 'a'.repeat(64);

describe('ReleaseManifestSchema', () => {
  it('is a build identity plus what an updater needs to fetch and trust it', () => {
    const m = ReleaseManifestSchema.parse({
      ...BUILD,
      sha256: SHA,
      url: 'https://example.test/studio-2026.12.06-arm64.tar.gz',
      notes: '- a fix',
    });
    expect(m.sha256).toBe(SHA);
  });

  it('refuses a checksum that is not 64 hex characters', () => {
    expect(
      ReleaseManifestSchema.safeParse({
        ...BUILD,
        sha256: 'abc',
        url: 'https://x.test/a',
        notes: '',
      }).success,
    ).toBe(false);
  });

  it('refuses a non-https artifact url', () => {
    expect(
      ReleaseManifestSchema.safeParse({
        ...BUILD,
        sha256: SHA,
        url: 'file:///etc/passwd',
        notes: '',
      }).success,
    ).toBe(false);
  });
});

describe('update request / result', () => {
  it('a request names the action, the target release and who asked', () => {
    const req = UpdateRequestSchema.parse({
      id: 'upd_1',
      action: 'apply',
      requestedBy: 'local',
      requestedAt: '2026-12-06T10:00:00.000Z',
      from: '2026.12.01',
      to: {
        ...BUILD,
        sha256: SHA,
        url: 'https://example.test/a.tar.gz',
        notes: '',
      },
    });
    expect(req.action).toBe('apply');
  });

  it('a rollback request needs no target release', () => {
    expect(
      UpdateRequestSchema.safeParse({
        id: 'upd_2',
        action: 'rollback',
        requestedBy: 'local',
        requestedAt: '2026-12-06T10:00:00.000Z',
        from: '2026.12.06',
        to: null,
      }).success,
    ).toBe(true);
  });

  it('an apply request without a target release is refused', () => {
    expect(
      UpdateRequestSchema.safeParse({
        id: 'upd_3',
        action: 'apply',
        requestedBy: 'local',
        requestedAt: '2026-12-06T10:00:00.000Z',
        from: '2026.12.06',
        to: null,
      }).success,
    ).toBe(false);
  });

  it('a result carries the outcome and, on failure, how to roll back', () => {
    const r = UpdateResultSchema.parse({
      id: 'upd_1',
      action: 'apply',
      outcome: 'failed',
      from: '2026.12.01',
      to: '2026.12.06',
      finishedAt: '2026-12-06T10:01:00.000Z',
      message: 'the new build did not answer /health; rolled back',
      rolledBack: true,
    });
    expect(r.outcome).toBe('failed');
  });
});

describe('UpdateProgressSchema', () => {
  it('has the phases the UI polls through', () => {
    for (const phase of ['idle', 'pending', 'succeeded', 'failed']) {
      expect(
        UpdateProgressSchema.safeParse({
          managed: true,
          phase,
          request: null,
          result: null,
          rollbackAvailable: false,
        }).success,
      ).toBe(true);
    }
  });
});

describe('update workspace events', () => {
  it('records who asked, from and to which version, and the outcome', () => {
    expect(
      WorkspaceEventSchema.safeParse({
        type: 'update.requested',
        updateId: 'upd_1',
        action: 'apply',
        by: 'local',
        from: '2026.12.01',
        to: '2026.12.06',
      }).success,
    ).toBe(true);
    expect(
      WorkspaceEventSchema.safeParse({
        type: 'update.completed',
        updateId: 'upd_1',
        by: 'local',
        action: 'apply',
        outcome: 'succeeded',
        from: '2026.12.01',
        to: '2026.12.06',
        message: null,
      }).success,
    ).toBe(true);
  });
});
