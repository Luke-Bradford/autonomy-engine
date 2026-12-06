import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Whether the module at `importMetaUrl` is the entry point Node was started on.
 *
 * Compares REAL paths: Node resolves symlinks for the main module, so
 * `import.meta.url` is the real location while `process.argv[1]` is as typed.
 * Comparing them raw makes an entry point silently do nothing under any
 * symlinked directory (`/tmp` on macOS, a symlinked `~/Library`). And
 * `pathToFileURL` rather than a `file://` template because the install root
 * contains a space ("Application Support").
 */
export function isMain(importMetaUrl) {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return importMetaUrl === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}
