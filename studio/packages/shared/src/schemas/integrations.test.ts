import { describe, expect, it } from 'vitest';
import {
  IntegrationChoicesPutBodySchema,
  compareVersions,
  parseVersion,
  satisfiesRange,
  versionStatus,
} from './integrations.js';

describe('#1418 parseVersion', () => {
  it('reads the first dotted number out of a tool banner', () => {
    expect(parseVersion('Python 3.12.4')).toEqual([3, 12, 4]);
    expect(parseVersion('git version 2.39.5 (Apple Git-154)')).toEqual([2, 39, 5]);
    expect(parseVersion('v22.11.0')).toEqual([22, 11, 0]);
    expect(parseVersion('uv 0.4')).toEqual([0, 4, 0]);
  });

  it('is null for text with no version in it', () => {
    expect(parseVersion('command not found')).toBeNull();
  });
});

describe('#1418 compareVersions and satisfiesRange', () => {
  it('compares numerically, not as text', () => {
    expect(compareVersions('3.10.0', '3.9.9')).toBeGreaterThan(0);
    expect(compareVersions('2.0', '2.0.0')).toBe(0);
    expect(compareVersions('1.2.3', '1.10.0')).toBeLessThan(0);
  });

  it('holds every comparator in a space-separated range', () => {
    expect(satisfiesRange('3.12.4', '>=3.10 <4')).toBe(true);
    expect(satisfiesRange('3.9.1', '>=3.10 <4')).toBe(false);
    expect(satisfiesRange('4.0.0', '>=3.10 <4')).toBe(false);
    expect(satisfiesRange('22.1.0', '>=22')).toBe(true);
    expect(satisfiesRange('1.0.0', '=1.0.0')).toBe(true);
    expect(satisfiesRange('1.0.0', '>1.0.0')).toBe(false);
    expect(satisfiesRange('1.0.0', '<=1.0.0')).toBe(true);
  });
});

describe('#1418 versionStatus', () => {
  it('reads not installed when the probe found nothing', () => {
    expect(versionStatus({ installed: null, probed: true, range: '>=1', latest: '2' })).toBe(
      'not_installed',
    );
  });

  it('reads unknown when there was nothing to probe', () => {
    expect(versionStatus({ installed: null, probed: false, range: null, latest: null })).toBe(
      'unknown',
    );
  });

  it('reads unsupported outside the declared range, before any update', () => {
    expect(
      versionStatus({ installed: '3.9.0', probed: true, range: '>=3.10', latest: '3.13.0' }),
    ).toBe('unsupported');
  });

  it('reads update available when the latest is newer', () => {
    expect(
      versionStatus({ installed: '3.12.0', probed: true, range: '>=3.10', latest: '3.13.0' }),
    ).toBe('update_available');
  });

  it('reads ok when current, or when no latest could be checked', () => {
    expect(
      versionStatus({ installed: '3.13.0', probed: true, range: '>=3.10', latest: '3.13.0' }),
    ).toBe('ok');
    expect(versionStatus({ installed: '3.13.0', probed: true, range: null, latest: null })).toBe(
      'ok',
    );
  });
});

describe('#1418 the PUT body', () => {
  it('takes overrides by concern and a list of turned-off options', () => {
    expect(
      IntegrationChoicesPutBodySchema.parse({
        overrides: { dataset_formats: 'json' },
        disabled: { connection_kinds: ['gcs'] },
      }),
    ).toEqual({ overrides: { dataset_formats: 'json' }, disabled: { connection_kinds: ['gcs'] } });
  });

  it('refuses an unknown concern and an unknown key', () => {
    expect(
      IntegrationChoicesPutBodySchema.safeParse({ overrides: { nope: 'x' }, disabled: {} }).success,
    ).toBe(false);
    expect(
      IntegrationChoicesPutBodySchema.safeParse({ overrides: {}, disabled: {}, extra: 1 }).success,
    ).toBe(false);
  });
});
