import { describe, expect, it } from 'vitest';
import { ACCOUNT_QUOTA_PROVIDERS } from '@autonomy-studio/shared';
import { buildDisplayAccounts, type AccountQuotaReaders } from '../registry.js';

const CLAUDE = {
  five_hour: { utilization: 0.1, resets_at: 1_786_000_000 },
  seven_day: { utilization: 0.2, resets_at: 1_786_500_000 },
};
const CODEX = {
  seven_day: { utilization: 0.64, resets_at: 1_786_283_144 },
  read_at: 1_786_106_974,
};

const warn = (): void => undefined;

function readers(over: Partial<AccountQuotaReaders> = {}): AccountQuotaReaders {
  return {
    claude: { read: async () => ({ value: CLAUDE, unavailable: null }) },
    codex: { read: async () => ({ value: CODEX, unavailable: null }) },
    ...over,
  };
}

describe('buildDisplayAccounts (#998)', () => {
  it('reads every provider the registry carries', async () => {
    const out = await buildDisplayAccounts(readers(), warn);
    expect(Object.keys(out.account).sort()).toEqual([...ACCOUNT_QUOTA_PROVIDERS].sort());
    expect(out.unavailable).toEqual({});
  });

  it('OMITS a provider whose reader is null — absent is not unreadable', async () => {
    const out = await buildDisplayAccounts(readers({ codex: null }), warn);
    expect('codex' in out.account).toBe(false);
    expect(out.unavailable.codex).toBeUndefined();
  });

  it('reports an unreadable provider as null with its reason', async () => {
    const out = await buildDisplayAccounts(
      readers({ codex: { read: async () => ({ value: null, unavailable: 'no_reading' }) } }),
      warn,
    );
    expect(out.account.codex).toBeNull();
    expect(out.unavailable.codex).toBe('no_reading');
  });

  it('a throwing reader degrades to reader_error without hiding the others', async () => {
    const out = await buildDisplayAccounts(
      readers({
        codex: {
          read: async () => {
            throw new Error('boom');
          },
        },
      }),
      warn,
    );
    expect(out.account.codex).toBeNull();
    expect(out.unavailable.codex).toBe('reader_error');
    expect(out.account.claude).toEqual(CLAUDE);
  });

  it('can skip a provider the caller has already read', async () => {
    let claudeReads = 0;
    const out = await buildDisplayAccounts(
      readers({
        claude: {
          read: async () => {
            claudeReads += 1;
            return { value: CLAUDE, unavailable: null };
          },
        },
      }),
      warn,
      ['claude'],
    );
    expect(claudeReads).toBe(0);
    expect('claude' in out.account).toBe(false);
    expect(out.account.codex).toEqual(CODEX);
  });
});
