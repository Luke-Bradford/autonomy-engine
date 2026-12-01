import type Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { REQUEST_TIMEOUT_MS } from '../limits.js';
import { buildTestApp } from './build-test-app.js';

/**
 * #1410 OR19 — the server-level hygiene: a request that never finishes
 * arriving is cut off, and a graceful shutdown closes the main DB handle
 * rather than leaving it to process exit.
 */
describe('server hygiene', () => {
  it('builds the app with a request timeout', async () => {
    const app = await buildTestApp();
    try {
      expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
      // Read off Node's own server, the object that enforces it.
      expect(app.server.requestTimeout).toBe(REQUEST_TIMEOUT_MS);
    } finally {
      await app.close();
    }
  });

  it('app.close() closes the main SQLite handle', async () => {
    const app = await buildTestApp();
    // drizzle keeps the driver handle it was built over as `$client`.
    const sqlite = (app.db as unknown as { $client: Database.Database }).$client;
    expect(sqlite.open).toBe(true);
    await app.close();
    expect(sqlite.open).toBe(false);
  });
});
