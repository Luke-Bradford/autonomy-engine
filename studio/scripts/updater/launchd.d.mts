import type { InstallLayout } from '../../packages/server/src/update/layout.js';

export const SERVICE_LABEL: string;
export const UPDATER_LABEL: string;
export const SEED_REQUEST: string;
export function renderServicePlist(opts: { layout: InstallLayout; port: number }): string;
export function renderUpdaterPlist(opts: { layout: InstallLayout; port: number }): string;
