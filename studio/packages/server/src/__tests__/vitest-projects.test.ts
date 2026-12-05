import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const studioRoot = fileURLToPath(new URL('../../../../', import.meta.url));

describe('workspace Vitest projects', () => {
  it('runs every package through the root config while preserving package configs', async () => {
    const rootConfig = await readFile(new URL('vitest.config.ts', `file://${studioRoot}`), 'utf8');
    const [cliConfig, serverConfig, sharedConfig, webConfig] = await Promise.all([
      readFile(new URL('packages/cli/vitest.config.ts', `file://${studioRoot}`), 'utf8'),
      readFile(new URL('packages/server/vitest.config.ts', `file://${studioRoot}`), 'utf8'),
      readFile(new URL('packages/shared/vitest.config.ts', `file://${studioRoot}`), 'utf8'),
      readFile(new URL('packages/web/vitest.config.ts', `file://${studioRoot}`), 'utf8'),
    ]);

    expect(rootConfig).toContain('projects');
    expect(rootConfig).toContain('packages/cli/vitest.config.ts');
    expect(rootConfig).toContain('packages/server/vitest.config.ts');
    expect(rootConfig).toContain('packages/shared/vitest.config.ts');
    expect(rootConfig).toContain('packages/web/vitest.config.ts');
    expect(cliConfig).toContain('include: TEST_INCLUDE');
    expect(serverConfig).toContain('globalSetup');
    expect(serverConfig).toContain('testTimeout: 30_000');
    expect(serverConfig).toContain('hookTimeout: 30_000');
    expect(sharedConfig).toContain('include: TEST_INCLUDE');
    expect(webConfig).toContain("environment: 'jsdom'");
    expect(webConfig).toContain('setupFiles');
    expect(webConfig).toContain('react()');
  });
});
