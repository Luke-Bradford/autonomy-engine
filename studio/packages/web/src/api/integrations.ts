import {
  IntegrationChoicesSchema,
  IntegrationsResponseSchema,
  type IntegrationChoices,
  type IntegrationsResponse,
} from '@autonomy-studio/shared';
import { apiFetch } from './client';

/** #1418 OR25 — every concern with its default, override and version status. */
export function getIntegrations(signal?: AbortSignal): Promise<IntegrationsResponse> {
  return apiFetch('/api/workspace/integrations', { schema: IntegrationsResponseSchema, signal });
}

/** The whole document: every override and every turned-off option. */
export function putIntegrations(body: IntegrationChoices): Promise<IntegrationsResponse> {
  return apiFetch('/api/workspace/integrations', {
    method: 'PUT',
    body,
    schema: IntegrationsResponseSchema,
  });
}

/** The stored choices alone (no version probes), for a page that applies them. */
export function getIntegrationChoices(signal?: AbortSignal): Promise<IntegrationChoices> {
  return apiFetch('/api/workspace/integrations/choices', {
    schema: IntegrationChoicesSchema,
    signal,
  });
}
