import type { StoreIdentityUnavailable } from '@autonomy-studio/shared';

/** Postgres SQLSTATE insufficient_privilege, and the two errnos that mean the same on a filesystem. */
const PRIVILEGE_CODES: ReadonlySet<string> = new Set(['42501', 'EACCES', 'EPERM']);

/**
 * #1202 — why a resolver fell back to `storeIdentity: null`, as the FIXED code
 * the address records. It reads the error's `code` and nothing else: the
 * address is written verbatim into the run log, so the message (which can carry
 * a host, a path or a connection string) must never reach it.
 */
export function storeIdentityUnavailableReason(err: unknown): StoreIdentityUnavailable {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && PRIVILEGE_CODES.has(code) ? 'privilege' : 'error';
}
