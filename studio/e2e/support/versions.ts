import type { Page } from '@playwright/test';

/** The part of a Playwright `APIResponse` the specs read off a versions read. */
export interface VersionDocsResponse {
  ok(): boolean;
  status(): number;
  json(): Promise<unknown>;
}

/**
 * #1410 OR19 — every saved version of one pipeline WITH its doc, oldest first:
 * what `GET /api/pipelines/:id/versions` answered before it became bounded
 * pages of summaries. Specs that assert on what a save persisted read the docs
 * here. It walks the summary pages and reads each doc from `.../versions/:v`.
 *
 * `pipelinePath` is the pipeline's own path, `/api/pipelines/<id>` (the caller
 * encodes the id, as it did for the old read). The answer is shaped like the
 * response the specs used to take, so `status()`, `ok()` and `json()` read as
 * before; a failed read answers that read's own status and body.
 */
export async function versionDocs(page: Page, pipelinePath: string): Promise<VersionDocsResponse> {
  const answer = (status: number, body: unknown): VersionDocsResponse => ({
    ok: () => status >= 200 && status < 300,
    status: () => status,
    json: () => Promise.resolve(body),
  });
  const numbers: number[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
    const res = await page.request.get(`${pipelinePath}/versions?limit=100${query}`);
    if (!res.ok()) return answer(res.status(), await res.json().catch(() => null));
    const body = (await res.json()) as { items: { version: number }[]; nextCursor: string | null };
    numbers.push(...body.items.map((v) => v.version));
    cursor = body.nextCursor;
  } while (cursor !== null);
  const docs: unknown[] = [];
  for (const n of numbers) {
    const res = await page.request.get(`${pipelinePath}/versions/${String(n)}`);
    if (!res.ok()) return answer(res.status(), await res.json().catch(() => null));
    docs.push(await res.json());
  }
  return answer(200, docs);
}
