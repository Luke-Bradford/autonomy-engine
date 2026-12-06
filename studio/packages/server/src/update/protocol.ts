import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  UpdateRequestSchema,
  UpdateResultSchema,
  type UpdateRequest,
  type UpdateResult,
} from '@autonomy-studio/shared';
import type { InstallLayout } from './layout.js';

/**
 * Write the request marker the updater agent's `WatchPaths` fires on.
 *
 * Written to a sibling temp file and renamed, so the agent — which can wake the
 * instant the path changes — never reads half a request. `rename` within one
 * directory is atomic.
 */
export function writeRequest(layout: InstallLayout, request: UpdateRequest): void {
  const body = `${JSON.stringify(UpdateRequestSchema.parse(request), null, 2)}\n`;
  const tmp = `${layout.requestPath}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, layout.requestPath);
}

/** Total: absent, unreadable, half-written and wrong-shape all read as `null`. */
function readJson<T>(path: string, parse: (v: unknown) => T | null): T | null {
  try {
    return parse(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  } catch {
    return null;
  }
}

export function readRequest(layout: InstallLayout): UpdateRequest | null {
  return readJson(layout.requestPath, (v) => {
    const parsed = UpdateRequestSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/**
 * The agent writes this when an attempt ends. A half-written or malformed file
 * reads as "no result yet" — the status then stays `pending` rather than the
 * status route failing on a file an update is mid-way through writing.
 */
export function readResult(layout: InstallLayout): UpdateResult | null {
  return readJson(layout.resultPath, (v) => {
    const parsed = UpdateResultSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });
}

/** `app-previous/` exists, so a rollback can be honoured. */
export function rollbackAvailable(layout: InstallLayout): boolean {
  return existsSync(layout.appPrevious);
}
