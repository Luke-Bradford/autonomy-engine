import type { InstallLayout } from '../../packages/server/src/update/layout.js';

export function installAgents(opts: {
  layout: InstallLayout;
  launchAgentsDir: string;
  port: number;
}): {
  servicePlist: string;
  updaterPlist: string;
};
