import {
  AlertDeliveryViewSchema,
  paginatedResponseSchema,
  type AlertDeliveryView,
  type Paginated,
} from '@autonomy-studio/shared';
import { apiFetch } from './client';
import { pageQuery } from './pagination';

const AlertDeliveriesPageSchema = paginatedResponseSchema(AlertDeliveryViewSchema);

/** How many sends one page of the delivery log shows: about a screenful. */
export const ALERT_DELIVERIES_PAGE_SIZE = 25;

/**
 * #1402 OR11 — the alert delivery log (`GET /api/alerts/deliveries`): each
 * alert sent, newest first. The server always answers newest first, so no
 * `order` is sent.
 */
export function fetchAlertDeliveriesPage(
  cursor: string | undefined,
  signal?: AbortSignal,
): Promise<Paginated<AlertDeliveryView>> {
  return apiFetch(`/api/alerts/deliveries${pageQuery(cursor, {}, ALERT_DELIVERIES_PAGE_SIZE)}`, {
    schema: AlertDeliveriesPageSchema,
    signal,
  });
}
