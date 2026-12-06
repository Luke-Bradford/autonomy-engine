import type { FastifyPluginAsync } from 'fastify';
import { ApplyUpdateBodySchema, type BuildInfo } from '@autonomy-studio/shared';
import { resolveBuildInfo } from '../build-info.js';
import type { FetchImpl } from '../update/check.js';
import { resolveInstallLayout, type InstallLayout } from '../update/layout.js';
import { createUpdateService } from '../update/service.js';
import { MANIFEST_PATH } from './version.js';

export interface UpdateRoutesOptions {
  /** `undefined` resolves from `STUDIO_HOME`; `null` is "not a managed install". */
  layout?: InstallLayout | null;
  build?: BuildInfo;
  fetchImpl?: FetchImpl;
}

/**
 * The update API (docs/2026-07-30-packaging-and-updates.md, decision 2).
 *
 * The server NEVER restarts itself and never touches `app/`: it validates, hands
 * a request to the updater agent through a marker file, and answers 202. The
 * agent is the only component that may replace the installation.
 *
 * ## SECURITY
 *
 * Not owner-scoped, like `/api/backups`: an update replaces the HOST's code, not
 * a row belonging to a principal, and `auth/principal.ts` supplies one fixed
 * local principal today. The principal id is still recorded on the request and
 * the audit event, so when real auth arrives "who updated this" is already
 * answered. Binding `HOST=0.0.0.0` exposes these routes as it exposes every
 * other; the operator's deployment decision.
 *
 * What a client chooses is a VERSION string, nothing else. The artifact address
 * and checksum come from the release feed the server fetches itself, so a
 * request cannot name a download location.
 */
export const updateRoutes: FastifyPluginAsync<UpdateRoutesOptions> = async (fastify, opts) => {
  const layout = opts.layout === undefined ? resolveInstallLayout(process.env) : opts.layout;
  const build = opts.build ?? resolveBuildInfo(MANIFEST_PATH);
  const service = createUpdateService({
    db: fastify.db,
    layout,
    build,
    fetchImpl: opts.fetchImpl,
  });

  // Reader: studio/packages/web/src/api/version.ts#getUpdateProgress (the update banner polls it)
  fastify.get('/api/update/status', (request) => service.status(request.principal.ownerId));

  // Reader: studio/packages/web/src/api/version.ts#applyUpdate (the Update now button)
  fastify.post('/api/update/apply', async (request, reply) => {
    const { version } = ApplyUpdateBodySchema.parse(request.body);
    const { id } = await service.apply(request.principal.id, request.principal.ownerId, version);
    reply.status(202).send({ id });
  });

  // Reader: studio/packages/web/src/api/version.ts#rollbackUpdate (the Roll back button)
  fastify.post('/api/update/rollback', (request, reply) => {
    const { id } = service.rollback(request.principal.id, request.principal.ownerId);
    reply.status(202).send({ id });
  });
};
