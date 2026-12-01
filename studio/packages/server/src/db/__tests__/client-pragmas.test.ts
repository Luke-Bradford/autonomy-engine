import { describe, expect, it } from 'vitest';
import { MAIN_DB_BUSY_TIMEOUT_MS } from '../../limits.js';
import { openDb } from '../client.js';

/**
 * #1410 OR19 — the main DB's connection pragmas are set on purpose, not left to
 * the driver's default: a lock wait is stated in one place and asserted here.
 */
describe('openDb pragmas', () => {
  it('sets busy_timeout to MAIN_DB_BUSY_TIMEOUT_MS', () => {
    const { sqlite } = openDb(':memory:');
    expect(sqlite.pragma('busy_timeout', { simple: true })).toBe(MAIN_DB_BUSY_TIMEOUT_MS);
  });

  it('keeps foreign keys enforced', () => {
    const { sqlite } = openDb(':memory:');
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  });
});
