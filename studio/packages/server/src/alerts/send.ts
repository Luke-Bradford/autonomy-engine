import nodemailer from 'nodemailer';
import type { AlertEmailConfig, AlertEvent } from '@autonomy-studio/shared';
import { signWebhook } from '../webhooks/verify.js';

/**
 * #1402 OR11 — sending one alert to one channel, and retrying it.
 *
 * Every function here answers with a SendOutcome and never throws, and an error
 * it reports never carries the secret: the Slack URL and the SMTP password are
 * credentials, so a failure names the step (status code, network error), not
 * the target.
 */

/** What an alert says, whatever channel it goes to. */
export interface AlertMessage {
  event: AlertEvent;
  rule: { id: string; name: string };
  pipeline: { id: string; name: string };
  run: {
    id: string;
    status: string;
    startedAt: number;
    finishedAt: number | null;
    durationMs: number;
  };
  sentAt: number;
}

export type SendOutcome = { ok: true } | { ok: false; error: string };

/** How long one HTTP or SMTP attempt may take before it counts as failed. */
export const ALERT_SEND_TIMEOUT_MS = 10_000;

/** The waits before the 2nd and 3rd attempt: three attempts in all. */
export const ALERT_RETRY_DELAYS_MS: readonly number[] = [2_000, 10_000];

/** The headers an outbound alert webhook is signed with (see `signWebhook`). */
export const ALERT_TIMESTAMP_HEADER = 'x-alert-timestamp';
export const ALERT_SIGNATURE_HEADER = 'x-alert-signature';

const EVENT_WORDS: Record<AlertEvent, string> = {
  failed: 'failed',
  recovered: 'recovered',
  long_running: 'is running long',
};

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${String(hours)}h ${String(minutes)}m`;
  if (minutes > 0) return `${String(minutes)}m ${String(seconds)}s`;
  return `${String(seconds)}s`;
}

/** The one-line summary Slack and the email subject use. */
export function alertSummary(message: AlertMessage): string {
  const verb = EVENT_WORDS[message.event];
  const time =
    message.event === 'long_running'
      ? `running for ${formatDuration(message.run.durationMs)}`
      : `took ${formatDuration(message.run.durationMs)}`;
  return `Pipeline "${message.pipeline.name}" ${verb}: run ${message.run.id} (${time}). Rule: ${message.rule.name}.`;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

async function postJson(
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<SendOutcome> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
      // A redirect would carry the signed body somewhere the operator never named.
      redirect: 'error',
      signal: AbortSignal.timeout(ALERT_SEND_TIMEOUT_MS),
    });
    // Drain the body so the socket is released; its content is not needed.
    await response.arrayBuffer().catch(() => undefined);
    if (response.ok) return { ok: true };
    return { ok: false, error: `the receiver answered HTTP ${String(response.status)}` };
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      return { ok: false, error: `no answer within ${String(ALERT_SEND_TIMEOUT_MS / 1000)}s` };
    }
    return { ok: false, error: 'the receiver could not be reached' };
  }
}

/**
 * POSTs the alert as JSON to `url`, signed the way inbound trigger webhooks are
 * verified: `x-alert-signature: sha256=<hex>` over `${timestamp}.${body}` with
 * the channel's secret, and `x-alert-timestamp` in unix seconds.
 */
export async function sendWebhookAlert(
  url: string,
  secret: string,
  message: AlertMessage,
): Promise<SendOutcome> {
  if (!isHttpUrl(url)) return { ok: false, error: 'the webhook URL is not an http(s) URL' };
  const body = JSON.stringify(message);
  const timestamp = String(Math.floor(message.sentAt / 1000));
  const signature = signWebhook(secret, timestamp, Buffer.from(body, 'utf8'));
  return postJson(url, body, {
    [ALERT_TIMESTAMP_HEADER]: timestamp,
    [ALERT_SIGNATURE_HEADER]: signature,
  });
}

/** POSTs `{ text }` to a Slack incoming webhook; `slackUrl` is the channel's secret. */
export async function sendSlackAlert(
  slackUrl: string,
  message: AlertMessage,
): Promise<SendOutcome> {
  if (!isHttpUrl(slackUrl.trim())) {
    return { ok: false, error: "the channel's secret is not an http(s) Slack webhook URL" };
  }
  return postJson(slackUrl.trim(), JSON.stringify({ text: alertSummary(message) }), {});
}

function emailBody(message: AlertMessage): string {
  return [
    alertSummary(message),
    '',
    `Pipeline: ${message.pipeline.name} (${message.pipeline.id})`,
    `Run: ${message.run.id}`,
    `Status: ${message.run.status}`,
    `Started: ${new Date(message.run.startedAt).toISOString()}`,
    message.run.finishedAt === null
      ? 'Finished: not yet'
      : `Finished: ${new Date(message.run.finishedAt).toISOString()}`,
    `Rule: ${message.rule.name}`,
  ].join('\n');
}

/** Sends the alert as a plain-text email through the channel's SMTP server. */
export async function sendEmailAlert(
  config: AlertEmailConfig,
  password: string,
  message: AlertMessage,
): Promise<SendOutcome> {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.username, pass: password },
    connectionTimeout: ALERT_SEND_TIMEOUT_MS,
    greetingTimeout: ALERT_SEND_TIMEOUT_MS,
    socketTimeout: ALERT_SEND_TIMEOUT_MS,
  });
  try {
    await transport.sendMail({
      from: config.from,
      to: config.to,
      subject: alertSummary(message),
      text: emailBody(message),
    });
    return { ok: true };
  } catch (err) {
    const code =
      err !== null && typeof err === 'object' && 'responseCode' in err
        ? ` (SMTP ${String((err as { responseCode: unknown }).responseCode)})`
        : '';
    return { ok: false, error: `the SMTP server did not accept the message${code}` };
  } finally {
    transport.close();
  }
}

export interface RetryResult {
  ok: boolean;
  attempts: number;
  lastError: string | null;
}

/**
 * Runs `attempt` until it succeeds, or until it has been tried once more than
 * there are `delaysMs`, waiting `delaysMs[i]` before attempt `i + 2`.
 */
export async function sendWithRetry(
  attempt: () => Promise<SendOutcome>,
  delaysMs: readonly number[],
  sleep: (ms: number) => Promise<void>,
): Promise<RetryResult> {
  let lastError: string | null = null;
  for (let index = 0; index <= delaysMs.length; index += 1) {
    if (index > 0) await sleep(delaysMs[index - 1] ?? 0);
    const outcome = await attempt();
    if (outcome.ok) return { ok: true, attempts: index + 1, lastError };
    lastError = outcome.error;
  }
  return { ok: false, attempts: delaysMs.length + 1, lastError };
}
