import {
  AlertEmailConfigSchema,
  AlertWebhookConfigSchema,
  TERMINAL_RUN_EVENT,
  type AlertChannel,
  type AlertEvent,
  type AlertRule,
} from '@autonomy-studio/shared';
import {
  ALERT_FAILED_RUN_STATUSES,
  claimAlertDelivery,
  enabledLongRunningRules,
  finishAlertDelivery,
  getAlertChannel,
  getAlertRunFacts,
  longRunningRuns,
  matchingAlertRules,
  previousFinishedRunStatus,
  type AlertRunFacts,
} from '../repo/alerts.js';
import { getSecretByName } from '../repo/secrets.js';
import type { Db } from '../repo/types.js';
import type { RunEventBus } from '../run/event-bus.js';
import { SecretDecryptionError, decrypt } from '../secrets/secrets.js';
import {
  ALERT_RETRY_DELAYS_MS,
  sendEmailAlert,
  sendSlackAlert,
  sendWebhookAlert,
  sendWithRetry,
  type AlertMessage,
  type SendOutcome,
} from './send.js';

/**
 * #1402 OR11 — decides which alerts a run earns and sends them.
 *
 * - `failed` and `recovered` are decided when a run ends: a tap on the run event
 *   bus, like the launcher's terminal drain, deferred one microtask because the
 *   terminal event is published before `runs.status` is written.
 * - `long_running` is found by `sweep()`, on a timer, and also checked when a
 *   run ends, so a run that finished between two sweeps is still caught.
 * - Each (rule, run) pair is sent at most once: `claimAlertDelivery` inserts the
 *   `pending` log row first, against a unique index, and only the caller that
 *   inserted it sends.
 *
 * Debug runs earn no alerts. A run with no owner matches no rule (rules are
 * owner-scoped). A send that the process dies in the middle of stays `pending`
 * in the log; it is not resumed.
 */

/** How often the long-running sweep runs. A rule's duration is at least a minute. */
export const ALERT_SWEEP_MS = 30_000;

export interface AlertServiceDeps {
  db: Db;
  masterKey: Uint8Array;
  now?: () => number;
  /** Waits between attempts; defaults to `ALERT_RETRY_DELAYS_MS`. */
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  log?: { error?: (obj: unknown, msg: string) => void };
}

export interface AlertService {
  /** Sends the `failed` / `recovered` / `long_running` alerts a finished run earns. */
  onRunFinished(runId: string): Promise<void>;
  /** Sends `long_running` alerts for runs still going past a rule's duration. */
  sweep(): Promise<void>;
  /** Taps the bus for terminal run events. Returns the unsubscribe. */
  subscribe(bus: RunEventBus): () => void;
  /** Resolves when every send started so far has settled (tests, shutdown). */
  idle(): Promise<void>;
  /**
   * Shutdown: no new sends, no more waiting between attempts. A send waiting
   * for its next attempt ends `failed`, saying the server shut down.
   */
  stop(): void;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

export function createAlertService(deps: AlertServiceDeps): AlertService {
  const { db, masterKey } = deps;
  const now = deps.now ?? Date.now;
  const delays = deps.retryDelaysMs ?? ALERT_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? defaultSleep;
  const inFlight = new Set<Promise<void>>();
  let stopped = false;
  const wakers = new Set<() => void>();

  function wait(ms: number): Promise<void> {
    if (stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = (): void => {
        wakers.delete(wake);
        resolve();
      };
      wakers.add(wake);
      void sleep(ms).then(wake);
    });
  }

  function track(work: Promise<void>): Promise<void> {
    const tracked = work
      .catch((err: unknown) => {
        deps.log?.error?.({ err }, 'alert send failed unexpectedly');
      })
      .finally(() => inFlight.delete(tracked));
    inFlight.add(tracked);
    return tracked;
  }

  async function readSecret(ownerId: string, name: string): Promise<string | SendOutcome> {
    const row = getSecretByName(db, name, ownerId);
    if (row === null) return { ok: false, error: `the secret "${name}" was not found` };
    try {
      return await decrypt(row.ciphertext, masterKey);
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof SecretDecryptionError
            ? `the secret "${name}" could not be decrypted with the current master key`
            : `the secret "${name}" could not be read`,
      };
    }
  }

  async function sendOnce(channel: AlertChannel, message: AlertMessage): Promise<SendOutcome> {
    const secret = await readSecret(channel.ownerId, channel.secretName);
    if (typeof secret !== 'string') return secret;
    switch (channel.kind) {
      case 'webhook': {
        const config = AlertWebhookConfigSchema.safeParse(channel.config);
        if (!config.success) return { ok: false, error: 'the channel has no valid webhook URL' };
        return sendWebhookAlert(config.data.url, secret, message);
      }
      case 'slack':
        return sendSlackAlert(secret, message);
      case 'email': {
        const config = AlertEmailConfigSchema.safeParse(channel.config);
        if (!config.success) return { ok: false, error: 'the channel has no valid SMTP settings' };
        return sendEmailAlert(config.data, secret, message);
      }
    }
  }

  async function deliver(rule: AlertRule, run: AlertRunFacts, event: AlertEvent): Promise<void> {
    if (stopped) return;
    const channel = getAlertChannel(db, rule.channelId);
    if (channel === null) return;
    const sentAt = now();
    const delivery = claimAlertDelivery(db, { rule, channel, runId: run.id, event, now: sentAt });
    if (delivery === null) return;
    const message: AlertMessage = {
      event,
      rule: { id: rule.id, name: rule.name },
      pipeline: { id: run.pipelineId, name: run.pipelineName },
      run: {
        id: run.id,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        durationMs: (run.finishedAt ?? sentAt) - run.startedAt,
      },
      sentAt,
    };
    const result = await sendWithRetry(
      () =>
        stopped
          ? Promise.resolve<SendOutcome>({
              ok: false,
              error: 'the server shut down before the next attempt',
            })
          : sendOnce(channel, message),
      delays,
      wait,
    );
    finishAlertDelivery(db, delivery.id, {
      status: result.ok ? 'sent' : 'failed',
      attempts: result.attempts,
      lastError: result.lastError,
      now: now(),
    });
  }

  function sendAll(rules: AlertRule[], run: AlertRunFacts, event: AlertEvent): Promise<void>[] {
    return rules.map((rule) => track(deliver(rule, run, event)));
  }

  async function onRunFinished(runId: string): Promise<void> {
    const run = getAlertRunFacts(db, runId);
    if (run === null || run.debug || run.ownerId === null || run.finishedAt === null) return;
    const ownerId = run.ownerId;
    const sends: Promise<void>[] = [];

    if (ALERT_FAILED_RUN_STATUSES.includes(run.status)) {
      sends.push(
        ...sendAll(matchingAlertRules(db, ownerId, run.pipelineId, 'failed'), run, 'failed'),
      );
    } else if (run.status === 'success') {
      const previous = previousFinishedRunStatus(db, run);
      if (previous !== null && ALERT_FAILED_RUN_STATUSES.includes(previous)) {
        const rules = matchingAlertRules(db, ownerId, run.pipelineId, 'recovered');
        sends.push(...sendAll(rules, run, 'recovered'));
      }
    }

    const took = run.finishedAt - run.startedAt;
    const longRules = matchingAlertRules(db, ownerId, run.pipelineId, 'long_running').filter(
      (rule) => rule.durationMs !== null && took > rule.durationMs,
    );
    sends.push(...sendAll(longRules, run, 'long_running'));
    await Promise.all(sends);
  }

  async function sweep(): Promise<void> {
    const at = now();
    const sends: Promise<void>[] = [];
    for (const rule of enabledLongRunningRules(db)) {
      if (rule.durationMs === null) continue;
      for (const run of longRunningRuns(db, rule, at - rule.durationMs)) {
        sends.push(track(deliver(rule, run, 'long_running')));
      }
    }
    await Promise.all(sends);
  }

  function subscribe(bus: RunEventBus): () => void {
    return bus.subscribeAll((event) => {
      if (!(TERMINAL_RUN_EVENT as ReadonlySet<string>).has(event.type)) return;
      const runId = event.runId;
      queueMicrotask(() => {
        void track(onRunFinished(runId));
      });
    });
  }

  async function idle(): Promise<void> {
    while (inFlight.size > 0) await Promise.all([...inFlight]);
  }

  function stop(): void {
    stopped = true;
    for (const wake of [...wakers]) wake();
  }

  return { onRunFinished, sweep, subscribe, idle, stop };
}
