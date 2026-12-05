import { describe, expect, it } from 'vitest';
import { storeIdentityUnavailableReason } from '../store-identity.js';

/**
 * #1202 — why a `storeIdentity` is null, as a FIXED code. The code is the only
 * thing that reaches the run log, so the classifier must read the error's
 * `code` and never its message.
 */
describe('storeIdentityUnavailableReason', () => {
  it('reads a postgres insufficient_privilege (42501) as "privilege"', () => {
    expect(storeIdentityUnavailableReason(Object.assign(new Error('x'), { code: '42501' }))).toBe(
      'privilege',
    );
  });

  it.each(['EACCES', 'EPERM'])('reads the filesystem errno %s as "privilege"', (code) => {
    expect(storeIdentityUnavailableReason(Object.assign(new Error('x'), { code }))).toBe(
      'privilege',
    );
  });

  it.each([
    Object.assign(new Error('missing'), { code: 'ENOENT' }),
    Object.assign(new Error('internal'), { code: 'XX000' }),
    new Error('no code at all'),
    'a thrown string',
    null,
    undefined,
  ])('reads everything else as "error"', (err) => {
    expect(storeIdentityUnavailableReason(err)).toBe('error');
  });

  it('is a function of the code alone, never the message', () => {
    expect(
      storeIdentityUnavailableReason(new Error('permission denied EACCES 42501 password=hunter2')),
    ).toBe('error');
  });
});
