import type { FastifyPluginAsync } from 'fastify';
import {
  IntegrationChoicesPutBodySchema,
  type IntegrationChoices,
  type IntegrationsResponse,
} from '@autonomy-studio/shared';
import type { IntegrationsService } from '../integrations/service.js';
import { getIntegrationChoices, putIntegrationChoices } from '../repo/index.js';

export interface WorkspaceIntegrationsRoutesOptions {
  /** The registry read with this host's probes and latest source; built once in `buildApp`. */
  integrations: IntegrationsService;
}

/**
 * #1418 OR25 — `GET/PUT /api/workspace/integrations`: every pluggable concern
 * with its shipped default, the workspace's override, the options it turned off
 * and each option's version status (installed, supported range, latest).
 *
 * Security model: both routes act on the caller's own row, keyed by
 * `request.principal.ownerId`; nothing in the request names an owner. The PUT
 * body is shape-checked by Zod, then every id is checked against the static
 * registry before anything is stored, so a workspace can only pick options the
 * server ships. The version report is host facts (tool versions), no secrets.
 * The probes run fixed commands from the registry, never caller input.
 */
export const workspaceIntegrationsRoutes: FastifyPluginAsync<
  WorkspaceIntegrationsRoutesOptions
> = async (fastify, opts) => {
  const { db } = fastify;
  const { integrations } = opts;

  fastify.get('/api/workspace/integrations', async (request) => {
    const { choices, stored } = getIntegrationChoices(db, request.principal.ownerId);
    return (await integrations.view(choices, stored)) satisfies IntegrationsResponse;
  });

  /**
   * The stored choices alone, with no probe and no latest check: what a page
   * that only APPLIES a choice reads (the dataset form's default format, the
   * connection gallery's turned-off kinds), cheap enough to load on mount.
   */
  fastify.get('/api/workspace/integrations/choices', async (request) => {
    return getIntegrationChoices(db, request.principal.ownerId)
      .choices satisfies IntegrationChoices;
  });

  fastify.put('/api/workspace/integrations', async (request) => {
    const body = IntegrationChoicesPutBodySchema.parse(request.body);
    integrations.validate(body);
    putIntegrationChoices(db, request.principal.ownerId, body);
    return (await integrations.view(body, true)) satisfies IntegrationsResponse;
  });
};
