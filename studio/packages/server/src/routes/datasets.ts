import { z } from 'zod';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import {
  CopyPreviewRequestSchema,
  DatasetPreviewRequestSchema,
  DatasetSniffRequestSchema,
  DatasetTablesRequestSchema,
  NewDatasetSchema,
  SAVED_DATASET_KINDS,
  canonicalStringify,
  type Dataset,
  type DatasetPreviewResult,
  type StorePreviewRead,
} from '@autonomy-studio/shared';
import type { Principal } from '../auth/principal.js';
import type { ResolvedDataset } from '../connectors/types.js';
import {
  appendWorkspaceEvent,
  createDataset,
  deleteDataset,
  getDataset,
  listDatasetsPage,
  updateDataset,
} from '../repo/index.js';
import { NotFoundError } from '../errors.js';
import { datasetReferences } from '../datamove/dataset-references.js';
import { exportDataset } from '../portability/index.js';
import { listSheetsForConnection } from '../connectors/xlsx-sheets.js';
import { sniffFileForConnection } from '../datamove/sniff.js';
import { connectionNotReadyReason } from '../repo/connections.js';
import {
  datasetSchema,
  listConnectionTables,
  previewCopy,
  previewInlineSource,
  previewSavedDataset,
  type PreviewStoreArgs,
} from '../datamove/preview.js';
import { connectionSecretRefusal, readConnectionSecret } from '../secrets/connection-secret.js';
import { takeRateLimit } from './rate-limit.js';
import {
  nameSearchFromQuery,
  pageArgsFromQuery,
  requireOwned,
  requireOwnedConnection,
} from './util.js';

/**
 * #1114 (M2, data-movement spec §2) — the `datasets` REST surface, mirroring
 * `routes/connections.ts`.
 *
 * There is NO public projection here and no `toPublic`: a dataset carries no
 * secret and no internal FK to hide. Its store credential lives on the
 * connection it names (§2.6), and `config` is declared non-secret, so the stored
 * row IS the client-facing row.
 *
 * #1143 — `/export` writes the store as the connection's stable `resourceId`
 * (never this workspace's local id) through the git form's own serializer; see
 * `exportDataset`. Its import half is `POST /api/import?connectionId=`.
 */

/**
 * The client-facing write body: everything `NewDatasetSchema` needs EXCEPT
 * `ownerId`, which is stamped from `request.principal` and never client-supplied.
 */
export const DatasetWriteBodySchema = NewDatasetSchema.omit({
  ownerId: true,
  parameters: true,
}).extend({
  /**
   * #2 L13b — re-declared WITHOUT `DatasetSchema`'s `.default([])`, and the
   * difference is load-bearing for exactly the reason it is on Connection: Zod
   * applies a `.default()` even through the PATCH handler's `.partial()`, so
   * inheriting it would turn every patch that omits `parameters` — a rename,
   * say — into a silent reset of the stored allowlist to `[]`. `.optional()`
   * leaves the key ABSENT so `updateDataset`'s spread preserves the stored
   * value; the CREATE path still gets `[]` from `NewDatasetSchema`'s own
   * default inside `createDataset`.
   */
  parameters: z.array(z.string().min(1)).optional(),
  /**
   * #1600 OR41 C2b — Inline rows live in a Copy node, in no store, so a saved
   * dataset may not be one (`SAVED_DATASET_KINDS`).
   */
  kind: NewDatasetSchema.shape.kind.refine((k) => SAVED_DATASET_KINDS.includes(k), {
    message: 'Inline rows are written in a Copy activity, not saved as a dataset',
  }),
});

/**
 * #1218 — the body of `POST /api/datasets/sheets`.
 *
 * `path` is NOT `.min(1)`: an empty box is the ordinary state of a form the
 * operator has not finished filling in, and the answer to it is a refusal
 * sentence in the panel, not a 400 the form has to special-case.
 */
export const DatasetSheetsBodySchema = z.object({
  connectionId: z.string().min(1),
  /**
   * `path` is NOT `.min(1)`: an empty box is the ordinary state of a form the
   * operator has not finished filling in, and the answer to that is a refusal
   * sentence in the panel, not a 400 the form would have to special-case.
   *
   * It IS capped. Nothing downstream would be harmed by a long string — the
   * confinement resolves it and the open fails — but every other size-sensitive
   * input in this tree is bounded by construction (`limits.ts`'s `XLSX_MAX_*`),
   * and an unbounded one here would be the exception that has to be argued
   * rather than the rule that holds. 4096 is `PATH_MAX` on Linux and four times
   * it on macOS, so it cannot refuse a path any filesystem could accept.
   */
  path: z.string().max(4096),
});

/** #1401 OR10 — a saved dataset as the reader takes it: stored config, no overrides. */
function asResolved(dataset: Dataset): ResolvedDataset {
  return {
    id: dataset.id,
    name: dataset.name,
    kind: dataset.kind,
    config: dataset.config,
    columns: dataset.columns,
  };
}

export const datasetsRoutes: FastifyPluginAsync = async (fastify) => {
  const { db, masterKey } = fastify;

  fastify.post('/api/datasets', async (request, reply) => {
    const body = DatasetWriteBodySchema.parse(request.body);
    requireOwnedConnection(db, request.principal, body.connectionId);
    const created = createDataset(db, { ...body, ownerId: request.principal.ownerId });
    reply.status(201).send(created);
  });

  /**
   * #1218 — the worksheet names of a workbook, so an `excel` dataset's `sheet`
   * can be CHOSEN instead of typed blind.
   *
   * THE ONLY ROUTE IN THIS PLUGIN THAT TOUCHES NO DATASET ROW, and it lives here
   * anyway: the caller is the dataset form, `path` is a dataset config field, and
   * the non-disclosing `requireOwnedConnection` (`./util.ts`) is already the right gate.
   * `routes/connections.ts` would have used `requireOwned`, which 404s and would
   * therefore tell an unauthorised caller which connection ids exist.
   *
   * It is a POST because the workbook path is data the operator is mid-way
   * through typing — a query string would put it in access logs and in browser
   * history. `/sheets` is a static segment and cannot collide with `/:id`;
   * find-my-way prefers the static one regardless.
   *
   * A refusal is a 200 carrying `{ ok: false, error }`, matching
   * `ConnectionProbeResultSchema` and for the same reason: every way this fails
   * is an ordinary authoring condition, so the form renders them all in one
   * place. The 400s that remain are protocol faults — a body that is not a body.
   *
   * SECURITY. Ownership is proved before the path is looked at; the path is then
   * confined against that connection's own `roots` and opened `O_NOFOLLOW`
   * (`confineFsPath` → `openConfinedFd`), so this route can reach nothing the
   * bound connection could not already read. It resolves no secret — an `fs`
   * connection has none — and the read is `xl/workbook.xml` alone.
   */
  fastify.post('/api/datasets/sheets', async (request) => {
    const body = DatasetSheetsBodySchema.parse(request.body);
    const connection = requireOwnedConnection(db, request.principal, body.connectionId);
    return listSheetsForConnection({
      connection: { kind: connection.kind, config: connection.config },
      path: body.path,
    });
  });

  /**
   * #1478 OR30 — the format a pasted file's first bytes suggest (delimiter,
   * quote, escape, header row, encoding), so the Source tab fills them in for
   * the author to keep or change. Writes nothing and touches no dataset row.
   *
   * A POST for `/sheets`' reason (the path is mid-typing), and a refusal is a
   * 200 `{ ok: false, error }`.
   *
   * SECURITY. `/sheets`' gate exactly: ownership first with the non-disclosing
   * `requireOwnedConnection`, then the path confined to that connection's own
   * `roots` and opened `O_NOFOLLOW`. It reads the first `SNIFF_BYTE_CAP` bytes
   * once and answers the format only, never a value from the file.
   */
  fastify.post('/api/datasets/sniff', async (request) => {
    const body = DatasetSniffRequestSchema.parse(request.body);
    const connection = requireOwnedConnection(db, request.principal, body.connectionId);
    return sniffFileForConnection({
      connection: { kind: connection.kind, config: connection.config },
      path: body.path,
    });
  });

  /**
   * Aborted when the caller leaves before its answer, so the read stops. Called
   * first, so a caller that leaves during the decrypt is seen too.
   * `request.raw`'s `close` fires once the body is read, so it is the RESPONSE's
   * close that says so.
   */
  function abortOnLeave(reply: FastifyReply): AbortSignal {
    const left = new AbortController();
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) left.abort();
    });
    return left.signal;
  }

  /**
   * #1600 C1q-c — the gate `/preview` and `/tables` share before a store is read.
   * Ownership first, with `/sheets`' non-disclosing gate (a connection shared
   * with no owner is refused here, though a run may use it). Then the executor's
   * own readiness gate, so a disabled connection or one missing its secret is
   * refused BEFORE any secret is decrypted. The stored secret is spent only on
   * the connection's stored config: the body names a connection, never a config,
   * so it cannot point the credential somewhere else.
   */
  async function readableStore(
    principal: Principal,
    connectionId: string,
  ): Promise<
    | Extract<DatasetPreviewResult, { ok: false }>
    | { ok: true; name: string; store: Pick<PreviewStoreArgs, 'connection' | 'secret'> }
  > {
    const connection = requireOwnedConnection(db, principal, connectionId);
    const notReady = connectionNotReadyReason(connection);
    if (notReady !== null) {
      return {
        ok: false,
        error:
          notReady === 'disabled'
            ? 'this connection is disabled'
            : 'this connection is missing its required secret',
      };
    }
    const read = await readConnectionSecret(db, masterKey, connection.secretRef);
    if (!read.ok) return { ok: false, error: connectionSecretRefusal(read.reason) };
    return {
      ok: true,
      name: connection.name,
      store: {
        connection: { kind: connection.kind, config: connection.config },
        secret: read.secret,
      },
    };
  }

  /**
   * #1401 OR10 — the audit record of a read that reached a store with its
   * credential: which store, which dataset, what kind of read, and whether it
   * answered. Never what it answered. Written after the read, so a read the
   * caller cancelled is recorded too.
   */
  function audit(
    principal: Principal,
    read: StorePreviewRead,
    connection: { id: string; name: string },
    dataset: { id: string; name: string } | null,
    result: { ok: boolean },
  ): void {
    appendWorkspaceEvent(db, principal.ownerId, {
      type: 'store.previewed',
      read,
      connectionId: connection.id,
      connectionName: connection.name,
      datasetId: dataset?.id ?? null,
      datasetName: dataset?.name ?? null,
      ok: result.ok,
      by: principal.id,
    });
  }

  /** #1401 OR10 — a saved dataset the caller owns, or a 404 that says nothing more. */
  function ownedDataset(principal: Principal, id: string): Dataset {
    return requireOwned(getDataset(db, id), principal, 'dataset', id);
  }

  /**
   * #1600 C1q-c — the first rows of a Copy or Lookup's inline Table or Query,
   * for the Source tab's Preview. Touches no dataset row and writes nothing.
   *
   * A POST for `/sheets`' reason: the statement and its bind values are what the
   * operator is mid-way through writing, which a query string would put in logs.
   * A refusal is a 200 `{ ok: false, error }`; a 400 is a body that is not one.
   *
   * SECURITY. `readableStore`'s gate (ownership, then readiness, then the
   * secret). The read is the run's Lookup read (`previewInlineSource`): sqlite
   * read-only, postgres inside `BEGIN READ ONLY`, bounded in rows, bytes, time
   * and concurrency. A statement can still call a side-effecting function
   * postgres allows under READ ONLY; that is the same reach saving and running
   * the pipeline already gives the same owner over the same connection.
   *
   * Not applied: a node's `connectionParams` (the form says so beside Preview).
   */
  fastify.post('/api/datasets/preview', async (request, reply) => {
    takeRateLimit(fastify.storeProbeLimiter, request, reply);
    const left = abortOnLeave(reply);
    const body = DatasetPreviewRequestSchema.parse(request.body);
    const store = await readableStore(request.principal, body.connectionId);
    if (!store.ok) return store;
    const result = await previewInlineSource({
      registry: fastify.connectors,
      ...store.store,
      inline: body.source.inline,
      signal: left,
    });
    audit(request.principal, 'rows', { id: body.connectionId, name: store.name }, null, result);
    return result;
  });

  /**
   * #1600 C1q-c — the tables and views a connection's store lists, for the
   * Source tab's Table `[▾ from the connection]`. Preview's gate and read: the
   * catalogue query runs through the same Lookup read (`listConnectionTables`).
   * It lists what the connection's credential can already read, so it shows the
   * owner nothing a Preview or a run of theirs could not.
   */
  fastify.post('/api/datasets/tables', async (request, reply) => {
    takeRateLimit(fastify.storeProbeLimiter, request, reply);
    const left = abortOnLeave(reply);
    const body = DatasetTablesRequestSchema.parse(request.body);
    const store = await readableStore(request.principal, body.connectionId);
    if (!store.ok) return store;
    const result = await listConnectionTables({
      registry: fastify.connectors,
      ...store.store,
      signal: left,
    });
    audit(request.principal, 'tables', { id: body.connectionId, name: store.name }, null, result);
    return result;
  });

  /**
   * #1401 OR10 — a saved dataset's first rows and the columns they show, for
   * the dataset page's Preview and the Copy panel's source and sink. No body.
   *
   * SECURITY. The dataset must be the caller's (`requireOwned`: a 404 for any
   * other, so an id is not confirmed). Then `readableStore`'s gate on the
   * dataset's OWN connection: the caller cannot point the read at another store.
   * The read is `/preview`'s: the store adapter's Lookup arm, read-only, inside
   * the connection's `roots` for a file, bounded in rows, bytes, time and
   * concurrency. The dataset is read as stored: no per-dispatch overrides.
   */
  fastify.post<{ Params: { id: string } }>('/api/datasets/:id/preview', async (request, reply) => {
    takeRateLimit(fastify.storeProbeLimiter, request, reply);
    const left = abortOnLeave(reply);
    const dataset = ownedDataset(request.principal, request.params.id);
    const store = await readableStore(request.principal, dataset.connectionId);
    if (!store.ok) return store;
    const result = await previewSavedDataset({
      registry: fastify.connectors,
      ...store.store,
      dataset: asResolved(dataset),
      signal: left,
    });
    audit(
      request.principal,
      'rows',
      { id: dataset.connectionId, name: store.name },
      dataset,
      result,
    );
    return result;
  });

  /**
   * #1401 OR10 — the columns Import schema fills the dataset form with: a
   * table's own column list and types, or for a file or query the columns its
   * first rows show (`datasetSchema`). WRITES NOTHING: the page saves them with
   * the PATCH below once the operator has looked. `/:id/preview`'s gate and read.
   */
  fastify.post<{ Params: { id: string } }>('/api/datasets/:id/schema', async (request, reply) => {
    takeRateLimit(fastify.storeProbeLimiter, request, reply);
    const left = abortOnLeave(reply);
    const dataset = ownedDataset(request.principal, request.params.id);
    const store = await readableStore(request.principal, dataset.connectionId);
    if (!store.ok) return store;
    const result = await datasetSchema({
      registry: fastify.connectors,
      ...store.store,
      dataset: asResolved(dataset),
      signal: left,
    });
    audit(
      request.principal,
      'schema',
      { id: dataset.connectionId, name: store.name },
      dataset,
      result,
    );
    return result;
  });

  /**
   * #1401 OR10 — the Copy panel's preview: the source's first rows as the copy
   * would hand them to the sink, mapped and coerced, each failing cell named
   * (`previewCopy`). The source is a saved dataset (`/:id/preview`'s gate) or an
   * inline Table or Query (`/preview`'s). The mapping is the panel's, with every
   * expression already literal. Reads the source only: the sink is not touched.
   */
  fastify.post('/api/datasets/copy-preview', async (request, reply) => {
    takeRateLimit(fastify.storeProbeLimiter, request, reply);
    const left = abortOnLeave(reply);
    const { source, mapping } = CopyPreviewRequestSchema.parse(request.body);
    const saved = source.from === 'dataset';
    const dataset = saved ? ownedDataset(request.principal, source.datasetId) : null;
    const read =
      dataset !== null
        ? { connectionId: dataset.connectionId, source: { dataset: asResolved(dataset) } }
        : source.from === 'inline'
          ? { connectionId: source.connectionId, source: { inline: source.inline } }
          : null;
    // Unreachable: `source` is one of the two above. Said, not cast.
    if (read === null) return { ok: false, error: 'the source is neither saved nor inline' };
    const { connectionId } = read;
    const store = await readableStore(request.principal, connectionId);
    if (!store.ok) return store;
    const result = await previewCopy({
      registry: fastify.connectors,
      ...store.store,
      source: read.source,
      mapping,
      signal: left,
    });
    audit(request.principal, 'copy', { id: connectionId, name: store.name }, dataset, result);
    return result;
  });

  fastify.get('/api/datasets', async (request) => {
    // #534 — keyset-paginated envelope `{ items, nextCursor }`.
    const page = listDatasetsPage(
      db,
      request.principal.ownerId,
      pageArgsFromQuery(request.query),
      nameSearchFromQuery(request.query),
    );
    return { items: page.items, nextCursor: page.nextCursor };
  });

  fastify.get<{ Params: { id: string } }>('/api/datasets/:id', async (request) => {
    return requireOwned(
      getDataset(db, request.params.id),
      request.principal,
      'dataset',
      request.params.id,
    );
  });

  /**
   * #996 M9 (#1185) — which of the CALLER's pipelines reference this dataset,
   * and which of their pinned mappings no longer agree with its declared
   * columns (§2.1's second compensating control).
   *
   * Security model: `requireOwned` first, so an unowned or unknown id is a 404
   * before any walk happens — authentication is not authorisation, and the
   * reference list names the caller's own pipelines, which is precisely the
   * thing another owner must not learn. `requireOwned` demands exact owner
   * equality, so a null-owner (shared) dataset 404s here too; the walk is then
   * additionally owner-scoped on its own side, so the two agree rather than one
   * relying on the other.
   *
   * A READ. It gates nothing and it is called from no gate — §7's dispatch gate
   * remains the only refusal, and it compares against the store's ACTUAL
   * columns rather than these declared ones.
   */
  fastify.get<{ Params: { id: string } }>('/api/datasets/:id/references', async (request) => {
    const dataset = requireOwned(
      getDataset(db, request.params.id),
      request.principal,
      'dataset',
      request.params.id,
    );
    return datasetReferences(db, request.principal.ownerId, dataset);
  });

  // #1143 — `exportDataset` does its own owner-check (404 if not owned) and
  // refuses (400) a dataset whose store is gone. Canonical-JSON body, as every
  // other export route (#3 G1).
  fastify.get<{ Params: { id: string } }>('/api/datasets/:id/export', async (request, reply) => {
    const envelope = exportDataset(db, request.params.id, request.principal.ownerId);
    return reply.type('application/json').send(canonicalStringify(envelope));
  });

  fastify.patch<{ Params: { id: string } }>('/api/datasets/:id', async (request) => {
    const existing = requireOwned(
      getDataset(db, request.params.id),
      request.principal,
      'dataset',
      request.params.id,
    );
    const patch = DatasetWriteBodySchema.partial().parse(request.body);
    // Only when the patch actually re-points the dataset — an omitted key leaves
    // the stored (already-checked) binding alone.
    if (patch.connectionId !== undefined) {
      requireOwnedConnection(db, request.principal, patch.connectionId);
    }
    const updated = updateDataset(db, existing.id, patch);
    if (!updated) throw new NotFoundError('dataset', existing.id);
    return updated;
  });

  fastify.delete<{ Params: { id: string } }>('/api/datasets/:id', async (request, reply) => {
    const existing = requireOwned(
      getDataset(db, request.params.id),
      request.principal,
      'dataset',
      request.params.id,
    );
    // No dependent re-gate, unlike the connection route. Nodes DO bind datasets
    // now — M3 added `Node.datasetIds` and M5's `copy` consumes it — and the
    // rule is unchanged by that: a node's dataset ref is checked at DISPATCH
    // like `connectionId`, never by a delete-time scan (§3.1). So deleting a
    // bound dataset succeeds and the copy fails when it next runs, which the
    // Manage → Datasets confirm dialog (#1115) now says out loud rather than
    // leaving the operator to find out.
    deleteDataset(db, existing.id);
    reply.status(204).send();
  });
};
