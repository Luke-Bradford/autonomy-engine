import type {
  AccountQuotaDisplayState,
  AccountQuotaProvider,
  AccountQuotaUnavailableReason,
} from '@autonomy-studio/shared';
import { ACCOUNT_QUOTA_PROVIDERS } from '@autonomy-studio/shared';

/**
 * #998 — the account-quota provider registry.
 *
 * One entry per `AccountQuotaProvider`, built once at boot, so the DISPLAY route
 * iterates it instead of naming each provider. A new provider is a member of the
 * shared enum plus one entry here and in `index.ts`; the mapped type makes a
 * missing entry a typecheck failure.
 *
 * What the registry deliberately does NOT carry: claude's last-known recorder
 * and the guard's `/api/quota` body. Both stay claude-only and are wired
 * separately (`claudeAccountQuota`, `claudeAccountQuotaLastKnown`) — the guard
 * body is a compat contract with `loop/drive.sh`, and a retained stale number
 * fails OPEN, so neither may be flattened into a generic per-provider shape.
 */

/** The wire value a provider's reading takes, from the display schema. */
export type ProviderQuota<P extends AccountQuotaProvider> = NonNullable<
  AccountQuotaDisplayState['account'][P]
>;

/**
 * A reading in the discriminated-union shape both readers already use: a value
 * iff there is no reason. Claude's is all-or-nothing and polled, codex's is
 * scraped and may be single-window — the per-provider `ProviderQuota` absorbs
 * that, so the registry does not have to.
 */
export type ProviderReading<P extends AccountQuotaProvider> =
  | { value: ProviderQuota<P>; unavailable: null }
  | { value: null; unavailable: AccountQuotaUnavailableReason };

export interface ProviderReader<P extends AccountQuotaProvider> {
  read(): Promise<ProviderReading<P>>;
}

/** `null` means the provider is ABSENT from this host: its key is omitted. */
export type AccountQuotaReaders = { [P in AccountQuotaProvider]: ProviderReader<P> | null };

export interface DisplayAccounts {
  account: Omit<AccountQuotaDisplayState['account'], 'claude'> &
    Partial<Pick<AccountQuotaDisplayState['account'], 'claude'>>;
  unavailable: NonNullable<AccountQuotaDisplayState['unavailable']>;
}

async function readInto<P extends AccountQuotaProvider>(
  provider: P,
  reader: ProviderReader<P>,
  out: DisplayAccounts,
  warn: (obj: unknown, msg: string) => void,
): Promise<void> {
  let reading: ProviderReading<P> = { value: null, unavailable: 'reader_error' };
  try {
    reading = await reader.read();
  } catch (err) {
    // Total: this surface's whole value is that it answers, and one provider's
    // failure must not take another's reading off the operator's panel.
    warn({ err }, `${provider} account-quota read failed; reporting UNREADABLE`);
  }
  out.account[provider] = reading.value;
  // `?? 'reader_error'` is what stops an ill-behaved reader turning "no
  // reading" into an unattributed one; the schema pins the same iff.
  if (reading.value === null) out.unavailable[provider] = reading.unavailable ?? 'reader_error';
}

/**
 * Read every registered provider for the display body. `null` readers are
 * omitted (absent, not unreadable). `skip` names providers the caller has
 * already read itself — the route does that for claude so its display and guard
 * bodies cannot disagree about the one reading they share.
 */
export async function buildDisplayAccounts(
  readers: AccountQuotaReaders,
  warn: (obj: unknown, msg: string) => void,
  skip: readonly AccountQuotaProvider[] = [],
): Promise<DisplayAccounts> {
  const out: DisplayAccounts = { account: {}, unavailable: {} };
  for (const provider of ACCOUNT_QUOTA_PROVIDERS) {
    if (skip.includes(provider)) continue;
    const reader = readers[provider];
    if (reader === null) continue;
    await readInto(provider, reader as ProviderReader<typeof provider>, out, warn);
  }
  return out;
}
