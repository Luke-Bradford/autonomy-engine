import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  AlertChannelConfigSchema,
  AlertChannelCreateBodySchema,
  AlertChannelPatchBodySchema,
  AlertRuleCreateBodySchema,
  AlertRulePatchBodySchema,
  alertRuleDurationDefect,
  type AlertChannel,
  type AlertRule,
} from '@autonomy-studio/shared';
import {
  createAlertChannel,
  createAlertRule,
  deleteAlertChannel,
  deleteAlertRule,
  getAlertChannel,
  getAlertRule,
  listAlertChannels,
  listAlertDeliveriesPage,
  listAlertRules,
  updateAlertChannel,
  updateAlertRule,
} from '../repo/alerts.js';
import { getPipeline } from '../repo/pipelines.js';
import { getSecretByName } from '../repo/secrets.js';
import type { Principal } from '../auth/principal.js';
import { BadRequestError, NotFoundError } from '../errors.js';
import { pageArgsFromQuery, requireOwned } from './util.js';

/**
 * #1402 OR11 — the alerts REST surface (spec
 * `studio/docs/2026-11-30-foundation-alerts.md`): channels, rules, and the
 * delivery log the Monitor → Alerts page reads.
 *
 * Security model: every by-id route passes `requireOwned`, so another owner's
 * row and a missing one are the same 404; lists are owner-scoped in SQL. A
 * body that NAMES another resource (a rule's channel or pipeline, a channel's
 * secret) is checked against the caller's own rows, so a rule can never send
 * through another owner's channel or watch another owner's pipeline. A channel
 * holds only the secret's NAME; the value stays in the secret model, encrypted,
 * and no route here returns it.
 */
export const alertsRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  function requireOwnedChannel(request: FastifyRequest<{ Params: { id: string } }>): AlertChannel {
    return requireOwned(
      getAlertChannel(db, request.params.id),
      request.principal,
      'alert channel',
      request.params.id,
    );
  }

  function requireOwnedRule(request: FastifyRequest<{ Params: { id: string } }>): AlertRule {
    return requireOwned(
      getAlertRule(db, request.params.id),
      request.principal,
      'alert rule',
      request.params.id,
    );
  }

  function checkSecretName(principal: Principal, name: string): void {
    if (getSecretByName(db, name, principal.ownerId) === null) {
      throw new BadRequestError(`no secret named "${name}" — create it under Secrets first`);
    }
  }

  function checkRuleReferences(
    principal: Principal,
    refs: { channelId: string; pipelineId: string | null },
  ): void {
    const channel = getAlertChannel(db, refs.channelId);
    if (channel === null || channel.ownerId !== principal.ownerId) {
      throw new BadRequestError(`no alert channel "${refs.channelId}"`);
    }
    if (refs.pipelineId !== null) {
      const pipeline = getPipeline(db, refs.pipelineId);
      if (pipeline === null || pipeline.ownerId !== principal.ownerId) {
        throw new BadRequestError(`no pipeline "${refs.pipelineId}"`);
      }
    }
  }

  // Reader: studio/docs/2026-11-30-foundation-alerts.md#api (the editors come later; the API is the surface)
  fastify.get('/api/alerts/channels', async (request) => {
    return { items: listAlertChannels(db, request.principal.ownerId) };
  });

  // Reader: studio/docs/2026-11-30-foundation-alerts.md#api (the editors come later; the API is the surface)
  fastify.post('/api/alerts/channels', async (request, reply) => {
    const body = AlertChannelCreateBodySchema.parse(request.body);
    checkSecretName(request.principal, body.secretName);
    const created = createAlertChannel(db, {
      ownerId: request.principal.ownerId,
      name: body.name,
      kind: body.kind,
      config: body.config,
      secretName: body.secretName,
    });
    reply.status(201).send(created);
  });

  // Reader: studio/docs/2026-11-30-foundation-alerts.md#api (the editors come later; the API is the surface)
  fastify.get<{ Params: { id: string } }>('/api/alerts/channels/:id', async (request) => {
    return requireOwnedChannel(request);
  });

  /** The kind is fixed; a new `config` is checked against it. */
  // Reader: studio/docs/2026-11-30-foundation-alerts.md#api (the editors come later; the API is the surface)
  fastify.patch<{ Params: { id: string } }>('/api/alerts/channels/:id', async (request) => {
    const existing = requireOwnedChannel(request);
    const patch = AlertChannelPatchBodySchema.parse(request.body);
    const config =
      patch.config === undefined
        ? undefined
        : AlertChannelConfigSchema.parse({ kind: existing.kind, config: patch.config }).config;
    if (patch.secretName !== undefined) checkSecretName(request.principal, patch.secretName);
    const updated = updateAlertChannel(db, existing.id, {
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.secretName === undefined ? {} : { secretName: patch.secretName }),
      ...(config === undefined ? {} : { config }),
    });
    if (!updated) throw new NotFoundError('alert channel', existing.id);
    return updated;
  });

  /** A channel a rule still sends to is refused with a 409 (the FK is RESTRICT). */
  // Reader: studio/docs/2026-11-30-foundation-alerts.md#api (the editors come later; the API is the surface)
  fastify.delete<{ Params: { id: string } }>('/api/alerts/channels/:id', async (request, reply) => {
    const existing = requireOwnedChannel(request);
    deleteAlertChannel(db, existing.id);
    reply.status(204).send();
  });

  // Reader: studio/docs/2026-11-30-foundation-alerts.md#api (the editors come later; the API is the surface)
  fastify.get('/api/alerts/rules', async (request) => {
    return { items: listAlertRules(db, request.principal.ownerId) };
  });

  // Reader: studio/docs/2026-11-30-foundation-alerts.md#api (the editors come later; the API is the surface)
  fastify.post('/api/alerts/rules', async (request, reply) => {
    const body = AlertRuleCreateBodySchema.parse(request.body);
    checkRuleReferences(request.principal, body);
    const created = createAlertRule(db, { ...body, ownerId: request.principal.ownerId });
    reply.status(201).send(created);
  });

  // Reader: studio/docs/2026-11-30-foundation-alerts.md#api (the editors come later; the API is the surface)
  fastify.get<{ Params: { id: string } }>('/api/alerts/rules/:id', async (request) => {
    return requireOwnedRule(request);
  });

  /** The merged rule is re-checked: its references and its duration law. */
  // Reader: studio/docs/2026-11-30-foundation-alerts.md#api (the editors come later; the API is the surface)
  fastify.patch<{ Params: { id: string } }>('/api/alerts/rules/:id', async (request) => {
    const existing = requireOwnedRule(request);
    const patch = AlertRulePatchBodySchema.parse(request.body);
    const merged = { ...existing, ...patch };
    const defect = alertRuleDurationDefect(merged.on, merged.durationMs);
    if (defect !== null) throw new BadRequestError(defect);
    checkRuleReferences(request.principal, merged);
    const updated = updateAlertRule(db, existing.id, patch);
    if (!updated) throw new NotFoundError('alert rule', existing.id);
    return updated;
  });

  // Reader: studio/docs/2026-11-30-foundation-alerts.md#api (the editors come later; the API is the surface)
  fastify.delete<{ Params: { id: string } }>('/api/alerts/rules/:id', async (request, reply) => {
    const existing = requireOwnedRule(request);
    deleteAlertRule(db, existing.id);
    reply.status(204).send();
  });

  /** The delivery log, newest first: what Monitor → Alerts lists. */
  fastify.get('/api/alerts/deliveries', async (request) => {
    const page = listAlertDeliveriesPage(
      db,
      request.principal.ownerId,
      pageArgsFromQuery(request.query),
    );
    return { items: page.items, nextCursor: page.nextCursor };
  });
};
