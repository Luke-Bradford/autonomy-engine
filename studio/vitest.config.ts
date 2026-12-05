import { fileURLToPath } from 'node:url';

const projectConfig = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const project = (path: string) => ({
  extends: projectConfig(path),
  root: projectConfig(path.replace('vitest.config.ts', '')),
});

/**
 * One Vitest invocation owns one shared worker pool for every Studio package.
 * Project configs keep the settings that differ by package (for example web's
 * jsdom setup and server's longer hooks) without allowing each package to size
 * an independent pool against the entire machine.
 */
export default {
  test: {
    projects: [
      project('./packages/cli/vitest.config.ts'),
      project('./packages/server/vitest.config.ts'),
      project('./packages/shared/vitest.config.ts'),
      project('./packages/web/vitest.config.ts'),
    ],
  },
};
