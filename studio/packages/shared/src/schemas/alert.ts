import { z } from 'zod';

/**
 * #1402 OR11 — alerts: tell someone when a run fails, recovers or runs long.
 * Spec: `studio/docs/2026-11-30-foundation-alerts.md`.
 *
 * Three stored things, each owner-scoped:
 *  - a CHANNEL is where an alert goes (an outbound webhook or a Slack incoming
 *    webhook). Its credential is a standalone secret in the secret model, named
 *    by `secretName`; the channel never holds or returns the value.
 *  - a RULE says when to send (`on`) and to which channel, for one pipeline or
 *    for the whole workspace (`pipelineId: null`).
 *  - a DELIVERY is one send, with its status: the delivery log.
 */

export const ALERT_CHANNEL_KINDS = ['webhook', 'slack', 'email'] as const;
export const AlertChannelKindSchema = z.enum(ALERT_CHANNEL_KINDS);
export type AlertChannelKind = z.infer<typeof AlertChannelKindSchema>;

/**
 * - `failed`: the run ended in failure (or was interrupted).
 * - `recovered`: the run succeeded and the pipeline's previous finished run had failed.
 * - `long_running`: the run has been going longer than the rule's `durationMs`.
 */
export const ALERT_EVENTS = ['failed', 'recovered', 'long_running'] as const;
export const AlertEventSchema = z.enum(ALERT_EVENTS);
export type AlertEvent = z.infer<typeof AlertEventSchema>;

export const ALERT_DELIVERY_STATUSES = ['pending', 'sent', 'failed'] as const;
export const AlertDeliveryStatusSchema = z.enum(ALERT_DELIVERY_STATUSES);
export type AlertDeliveryStatus = z.infer<typeof AlertDeliveryStatusSchema>;

export const MAX_ALERT_NAME_LEN = 128;
/** The shortest and longest "runs longer than" a rule may set. */
export const MIN_ALERT_DURATION_MS = 60_000;
export const MAX_ALERT_DURATION_MS = 7 * 24 * 60 * 60_000;

const NameSchema = z.string().trim().min(1).max(MAX_ALERT_NAME_LEN);
const HttpUrlSchema = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), { message: 'must be an http or https URL' });

const EmailAddressSchema = z.string().trim().email();
export const MAX_ALERT_EMAIL_RECIPIENTS = 20;

/** `email`: the SMTP server and the message's addresses. The secret is the SMTP password. */
export const AlertEmailConfigSchema = z
  .object({
    host: z.string().trim().min(1).max(255),
    port: z.number().int().min(1).max(65535),
    /** `true`: TLS from the first byte (usually port 465). `false`: STARTTLS when offered. */
    secure: z.boolean(),
    username: z.string().min(1).max(255),
    from: EmailAddressSchema,
    to: z.array(EmailAddressSchema).min(1).max(MAX_ALERT_EMAIL_RECIPIENTS),
  })
  .strict();
export type AlertEmailConfig = z.infer<typeof AlertEmailConfigSchema>;

export const AlertWebhookConfigSchema = z.object({ url: HttpUrlSchema }).strict();
export type AlertWebhookConfig = z.infer<typeof AlertWebhookConfigSchema>;

/**
 * What each kind keeps in `config`, and what its secret is:
 * - `webhook`: the URL to POST to; the secret is the HMAC signing key.
 * - `slack`: nothing; the secret IS the incoming-webhook URL (Slack treats it as a credential).
 * - `email`: the SMTP server and addresses; the secret is the SMTP password.
 */
export const AlertChannelConfigSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('webhook'), config: AlertWebhookConfigSchema }),
  z.object({ kind: z.literal('slack'), config: z.object({}).strict() }),
  z.object({ kind: z.literal('email'), config: AlertEmailConfigSchema }),
]);

export const AlertChannelSchema = z.object({
  id: z.string().min(1),
  ownerId: z.string().min(1),
  name: z.string().min(1),
  kind: AlertChannelKindSchema,
  config: z.record(z.string(), z.unknown()),
  /** The standalone secret (`POST /api/secrets`) this channel spends. */
  secretName: z.string().min(1),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type AlertChannel = z.infer<typeof AlertChannelSchema>;

/** `POST /api/alerts/channels`. */
export const AlertChannelCreateBodySchema = z
  .object({ name: NameSchema, secretName: z.string().trim().min(1) })
  .and(AlertChannelConfigSchema);
export type AlertChannelCreateBody = z.infer<typeof AlertChannelCreateBodySchema>;

/** `PATCH /api/alerts/channels/:id`. The kind is fixed; `config` is checked against it. */
export const AlertChannelPatchBodySchema = z
  .object({
    name: NameSchema.optional(),
    secretName: z.string().trim().min(1).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type AlertChannelPatchBody = z.infer<typeof AlertChannelPatchBodySchema>;

export const AlertRuleSchema = z.object({
  id: z.string().min(1),
  ownerId: z.string().min(1),
  name: z.string().min(1),
  /** `null`: every pipeline in the workspace. */
  pipelineId: z.string().min(1).nullable(),
  on: AlertEventSchema,
  /** Set only when `on` is `long_running`. */
  durationMs: z.number().int().nullable(),
  channelId: z.string().min(1),
  enabled: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type AlertRule = z.infer<typeof AlertRuleSchema>;

const DurationSchema = z.number().int().min(MIN_ALERT_DURATION_MS).max(MAX_ALERT_DURATION_MS);

/** The rule's one cross-field law: a duration exactly when `on` is `long_running`. */
export function alertRuleDurationDefect(
  on: AlertEvent,
  durationMs: number | null | undefined,
): string | null {
  const has = durationMs !== null && durationMs !== undefined;
  if (on === 'long_running' && !has) return 'a long_running rule needs durationMs';
  if (on !== 'long_running' && has) return 'durationMs is only for a long_running rule';
  return null;
}

/** `POST /api/alerts/rules`. */
export const AlertRuleCreateBodySchema = z
  .object({
    name: NameSchema,
    pipelineId: z.string().min(1).nullable().default(null),
    on: AlertEventSchema,
    durationMs: DurationSchema.nullable().default(null),
    channelId: z.string().min(1),
    enabled: z.boolean().default(true),
  })
  .strict()
  .superRefine((body, ctx) => {
    const defect = alertRuleDurationDefect(body.on, body.durationMs);
    if (defect !== null) ctx.addIssue({ code: 'custom', path: ['durationMs'], message: defect });
  });
export type AlertRuleCreateBody = z.infer<typeof AlertRuleCreateBodySchema>;

/** `PATCH /api/alerts/rules/:id`. The merged rule is re-checked by the route. */
export const AlertRulePatchBodySchema = z
  .object({
    name: NameSchema.optional(),
    pipelineId: z.string().min(1).nullable().optional(),
    on: AlertEventSchema.optional(),
    durationMs: DurationSchema.nullable().optional(),
    channelId: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
export type AlertRulePatchBody = z.infer<typeof AlertRulePatchBodySchema>;

/**
 * One send. `ruleName`/`channelName`/`channelKind` are copied at send time so
 * the log still reads after the rule or channel is deleted (`ruleId` and
 * `channelId` then go null).
 */
export const AlertDeliverySchema = z.object({
  id: z.string().min(1),
  ownerId: z.string().min(1),
  ruleId: z.string().min(1).nullable(),
  ruleName: z.string(),
  channelId: z.string().min(1).nullable(),
  channelName: z.string(),
  channelKind: AlertChannelKindSchema,
  runId: z.string().min(1),
  event: AlertEventSchema,
  status: AlertDeliveryStatusSchema,
  attempts: z.number().int().min(0),
  /** The last failed attempt's reason, in words. Never holds a secret. */
  lastError: z.string().nullable(),
  createdAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
});
export type AlertDelivery = z.infer<typeof AlertDeliverySchema>;

/** A delivery-log row as `GET /api/alerts/deliveries` serves it: with the run's pipeline. */
export const AlertDeliveryViewSchema = AlertDeliverySchema.extend({
  pipelineId: z.string().min(1).nullable(),
  pipelineName: z.string().nullable(),
});
export type AlertDeliveryView = z.infer<typeof AlertDeliveryViewSchema>;
