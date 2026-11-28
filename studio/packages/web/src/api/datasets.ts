import { z } from 'zod';
import {
  CopyPreviewResultSchema,
  DatasetPreviewResultSchema,
  DatasetReferencesResponseSchema,
  DatasetSchema,
  DatasetSchemaResultSchema,
  DatasetSheetsResultSchema,
  DatasetSniffResultSchema,
  DatasetTablesResultSchema,
  NewDatasetSchema,
  paginatedResponseSchema,
  type CopyPreviewRequest,
  type CopyPreviewResult,
  type Dataset,
  type DatasetPreviewRequest,
  type DatasetPreviewResult,
  type DatasetReferencesResponse,
  type DatasetSchemaResult,
  type DatasetSheetsResult,
  type DatasetSniffRequest,
  type DatasetSniffResult,
  type DatasetTablesResult,
} from '@autonomy-studio/shared';
import { apiFetch } from './client';
import { fetchAllPages, pageQuery } from './pagination';

/**
 * The `datasets` REST client (#996 M5 slice 4c, #1139; CRUD added with the
 * Manage → Datasets page, #1115).
 *
 * There is no `exportDataset` here and no import: a dataset's `connectionId` is
 * a LOCAL primary key that has to be remapped to the connection's stable
 * `resourceId` before it can leave this workspace, which is the workspace-git
 * path's job. Single-file dataset export/import is tracked separately.
 */

/**
 * The client-facing write body, reconstructed to match the server's local
 * `DatasetWriteBodySchema` (`packages/server/src/routes/datasets.ts`) EXACTLY:
 * everything `NewDatasetSchema` needs except `ownerId`, which is stamped
 * server-side from the principal and is never client-supplied. Deriving it from
 * the same shared `NewDatasetSchema` keeps the form's client-side validation
 * identical to the server's — one source of truth, on the `connections.ts`
 * precedent.
 */
export const DatasetWriteSchema = NewDatasetSchema.omit({
  ownerId: true,
  parameters: true,
}).extend({
  /**
   * #2 L13b — re-declared WITHOUT `DatasetSchema`'s `.default([])`, mirroring
   * the server body's own re-declaration, and load-bearing for the identical
   * reason: were the default inherited, `safeParse` would manufacture
   * `parameters: []` on every submit, so an EDIT of any other field would PATCH
   * an explicit `[]` and silently clear the stored override allowlist (the
   * server treats an explicit `[]` as a deliberate clear — correctly).
   * Omitting the key preserves the stored value, so the form sends it only when
   * the operator changed it (#1305, `allowlistChanged`).
   */
  parameters: z.array(z.string().min(1)).optional(),
});
export type DatasetWrite = z.input<typeof DatasetWriteSchema>;

const DatasetPageSchema = paginatedResponseSchema(DatasetSchema);

/**
 * Owner-scoped list of datasets. A dataset carries no secret and no internal FK,
 * so there is no public projection to apply — the stored row IS the client row.
 *
 * `GET /api/datasets` is keyset-paginated (#534); this walks every page and
 * returns the full list, so callers see the same `Promise<T[]>` as
 * `listConnections`. The `signal` threads through every page fetch.
 */
export function listDatasets(signal?: AbortSignal): Promise<Dataset[]> {
  return fetchAllPages((cursor) =>
    apiFetch(`/api/datasets${pageQuery(cursor)}`, { schema: DatasetPageSchema, signal }),
  );
}

/** One dataset, for the detail page (#996 M9). */
export function getDataset(id: string, signal?: AbortSignal): Promise<Dataset> {
  return apiFetch(`/api/datasets/${encodeURIComponent(id)}`, { schema: DatasetSchema, signal });
}

/**
 * Which of the caller's pipelines reference this dataset (#996 M9, #1185).
 *
 * Deliberately NOT paginated. The response is bounded by the candidate-version
 * set the server walks — latest ∪ active-published ∪ trigger-pinned — not by
 * the whole version history, so it is proportional to how many pipelines the
 * owner has rather than to how often they have saved.
 */
export function getDatasetReferences(
  id: string,
  signal?: AbortSignal,
): Promise<DatasetReferencesResponse> {
  return apiFetch(`/api/datasets/${encodeURIComponent(id)}/references`, {
    schema: DatasetReferencesResponseSchema,
    signal,
  });
}

export function createDataset(body: DatasetWrite): Promise<Dataset> {
  return apiFetch('/api/datasets', { method: 'POST', body, schema: DatasetSchema });
}

/**
 * PATCH is partial: only the supplied fields change.
 *
 * `columns` is NOT exempt from that — an omitted `columns` leaves the stored
 * declaration alone, which is what makes a rename safe. The form must never
 * send `columns: []` to mean "I did not touch it"; an empty array is a positive
 * claim that the table has no columns (`schemas/dataset.ts`, §2.2).
 */
export function updateDataset(id: string, body: Partial<DatasetWrite>): Promise<Dataset> {
  return apiFetch(`/api/datasets/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
    schema: DatasetSchema,
  });
}

export function deleteDataset(id: string): Promise<void> {
  return apiFetch<void>(`/api/datasets/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * #1218 — what worksheets this workbook holds, so an `excel` dataset's `sheet`
 * can be chosen rather than typed blind.
 *
 * A refusal comes back as a 200 with `{ ok: false }` and therefore does NOT
 * throw: every failure here is an ordinary authoring condition (a path still
 * being typed, a file not written yet, a workbook that is not one), so the
 * caller renders them all in one place instead of splitting them across a
 * `catch`. `ApiError` still throws for a genuine transport or protocol fault.
 */
export function listDatasetSheets(body: {
  connectionId: string;
  path: string;
}): Promise<DatasetSheetsResult> {
  return apiFetch('/api/datasets/sheets', {
    method: 'POST',
    body,
    schema: DatasetSheetsResultSchema,
  });
}

/**
 * #1478 OR30 — the format a file's first bytes suggest (delimiter, quote,
 * escape, header row, encoding), for an inline file's Read format from file. A
 * refusal is a 200 `{ ok: false }` (it does not throw), as `listDatasetSheets`.
 */
export function sniffDatasetFile(
  body: DatasetSniffRequest,
  signal?: AbortSignal,
): Promise<DatasetSniffResult> {
  return apiFetch('/api/datasets/sniff', {
    method: 'POST',
    body,
    schema: DatasetSniffResultSchema,
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * #1600 C1q-c — the first rows of a Copy or Lookup's inline Table or Query, for
 * the Source tab's Preview. A refusal is a 200 `{ ok: false }` (it does not
 * throw), as `listDatasetSheets`; `ApiError` is a transport or protocol fault.
 */
export function previewDatasetSource(
  body: DatasetPreviewRequest,
  signal?: AbortSignal,
): Promise<DatasetPreviewResult> {
  return apiFetch('/api/datasets/preview', {
    method: 'POST',
    body,
    schema: DatasetPreviewResultSchema,
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * #1600 C1q-c — the tables and views a connection's store lists, for the Source
 * tab's Table `[▾ from the connection]`. A refusal is a 200 `{ ok: false }` (it
 * does not throw), as `previewDatasetSource`.
 */
export function listConnectionTables(
  connectionId: string,
  signal?: AbortSignal,
): Promise<DatasetTablesResult> {
  return apiFetch('/api/datasets/tables', {
    method: 'POST',
    body: { connectionId },
    schema: DatasetTablesResultSchema,
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * #1401 OR10 — a saved dataset's first rows and the columns they show, for the
 * dataset page's Preview and the Copy panel's source and sink. A refusal is a
 * 200 `{ ok: false }`, as `previewDatasetSource`.
 */
export function previewDataset(id: string, signal?: AbortSignal): Promise<DatasetPreviewResult> {
  return apiFetch(`/api/datasets/${encodeURIComponent(id)}/preview`, {
    method: 'POST',
    schema: DatasetPreviewResultSchema,
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * #1401 OR10 — the columns Import schema fills the dataset form with. Writes
 * nothing: save them with `updateDataset` once the operator has looked. A
 * refusal is a 200 `{ ok: false }`.
 */
export function readDatasetSchema(id: string, signal?: AbortSignal): Promise<DatasetSchemaResult> {
  return apiFetch(`/api/datasets/${encodeURIComponent(id)}/schema`, {
    method: 'POST',
    schema: DatasetSchemaResultSchema,
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * #1401 OR10 — the Copy panel's preview: the source's first rows mapped and
 * coerced as they would land, each failing cell named. A refusal is a 200
 * `{ ok: false }`.
 */
export function previewCopy(
  body: CopyPreviewRequest,
  signal?: AbortSignal,
): Promise<CopyPreviewResult> {
  return apiFetch('/api/datasets/copy-preview', {
    method: 'POST',
    body,
    schema: CopyPreviewResultSchema,
    ...(signal === undefined ? {} : { signal }),
  });
}
