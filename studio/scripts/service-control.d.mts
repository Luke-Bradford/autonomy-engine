/** Hand-written types for `service-control.mjs`, so the server package's typecheck can import it. */
export const SERVICE_URL: string;
export const LAUNCHD_LABEL: string;
export const LOG_DIR: string;
export const SERVICE_REPO: string;
export type ServiceAction = 'start' | 'stop' | 'restart';
export interface ServiceInfo {
  state: 'running' | 'stopped';
  commit: string | null;
  branch: string | null;
  url: string;
  logsDir: string;
}
export function launchctlArgs(action: string, uid: number, loaded: boolean): string[];
export function parseLaunchctlPrint(text: string): { loaded: boolean; pid: number | null };
export function readInfo(deps?: {
  fetchImpl?: (url: string, init?: unknown) => Promise<Response>;
  git?: (args: string[]) => string;
}): Promise<ServiceInfo>;
