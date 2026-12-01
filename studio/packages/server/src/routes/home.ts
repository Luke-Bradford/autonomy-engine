import type { FastifyPluginAsync } from 'fastify';
import { HomeSummarySchema, type HomeSummary } from '@autonomy-studio/shared';
import { readHomeSummary } from '../repo/home-summary.js';
import { listTriggerNextFires } from '../scheduler/next-fire.js';

/**
 * #1399 OR8 — `GET /api/home`, the Home page's tiles, lists and first-run
 * checklist in one read.
 *
 * SECURITY — owner-scoped: `ownerId` comes from `request.principal` and is
 * pushed into every query (`readHomeSummary`), so another owner's runs,
 * pipelines, triggers and connections are never counted, not merely hidden.
 * The account quota the page also shows is NOT read here: it is a host fact
 * with its own unpolled route (`/api/quota/display`).
 */
export const homeRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  fastify.get('/api/home', async (request): Promise<HomeSummary> =>
    HomeSummarySchema.parse(
      readHomeSummary(db, request.principal.ownerId, {
        // The server's clock: the window is compared against columns it stamped.
        now: Date.now(),
        nextFires: (triggers) => listTriggerNextFires(db, triggers),
      }),
    ),
  );
};
