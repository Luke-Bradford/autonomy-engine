# Alerts: tell someone when a run fails or runs long (#1402, OR11)

Studio had no way to tell anyone that a run had failed. This spec covers the
alerting that `2026-07-14-foundation-activity-library.md` deferred as "Alerts
(later)": rules saying when to send, channels saying where, and a log of every
send.

## Model

Three owner-scoped tables (migration `0058_1402_alerts.sql`). The schemas are in
`packages/shared/src/schemas/alert.ts`.

### Channels: where an alert goes

| Kind      | `config`                                          | The secret is            |
| --------- | ------------------------------------------------- | ------------------------ |
| `webhook` | `{ url }`                                         | the HMAC signing key     |
| `slack`   | `{}`                                              | the incoming-webhook URL |
| `email`   | `{ host, port, secure, username, from, to[] }`    | the SMTP password        |

A channel holds the **name** of a standalone secret (`POST /api/secrets`), not
the secret. The value stays encrypted in the secret model, is read only at send
time (`getSecretByName`, owner-scoped), and no alerts route returns it. A
Slack incoming-webhook URL is a credential, so it is the secret, not config.
Creating or renaming a channel's secret checks that the owner has a secret by
that name. Deleting the secret later makes the channel's sends fail, with the
reason in the log.

### Rules: when to send

`{ name, pipelineId | null, on, durationMs, channelId, enabled }`.
`pipelineId: null` covers every pipeline in the workspace.

| `on`           | Sent when                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------- |
| `failed`       | a run ends `failure` or `interrupted`                                                       |
| `recovered`    | a run ends `success` and the pipeline's previous finished run ended `failure`/`interrupted` |
| `long_running` | a run has been going longer than `durationMs` (1 minute to 7 days)                          |

`durationMs` is set exactly when `on` is `long_running`. A rule's channel and
pipeline must belong to the rule's owner. Deleting a pipeline deletes its
rules. A channel that a rule still sends to cannot be deleted (409).

Debug runs never alert. Cancelled and skipped runs never alert.

### Deliveries: the log

One row per send: rule, channel (names copied in, so the log outlives them),
run, event, `status` (`pending` → `sent` | `failed`), `attempts`, `lastError`.
`(rule_id, run_id)` is unique, so **a rule alerts a run at most once**. The
sender inserts the `pending` row first, and only the caller whose insert landed
sends. The long-run sweep finds the same run on every tick, and this index is
what stops it sending again. A run's deliveries are deleted with the run.

## Sending

`packages/server/src/alerts/alert-service.ts`:

- **On run end**: a tap on the run event bus for terminal events, deferred one
  microtask because the event is published before `runs.status` is written (as
  the launcher's terminal drain does). It sends `failed` or `recovered`. It
  also sends `long_running` for a run that took longer than a rule's duration
  but finished between two sweeps.
- **Sweep**: every 30 s (`ALERT_SWEEP_MS`), it sends `long_running` for each
  `running`/`waiting` run that started more than `durationMs` ago.

`packages/server/src/alerts/send.ts`:

- **Webhook**: `POST` of the JSON message
  `{ event, rule, pipeline, run: { id, status, startedAt, finishedAt, durationMs }, sentAt }`,
  signed the way inbound trigger webhooks are verified:
  - `x-alert-timestamp`: unix seconds.
  - `x-alert-signature`: `sha256=<hex>` HMAC-SHA256 over `${timestamp}.${body}`
    with the channel's secret (`signWebhook`).

  A receiver checks a delivery with the same `verifyWebhook` logic. Redirects
  are refused.
- **Slack**: `POST { text }` to the secret URL.
- **Email**: plain text through nodemailer, logging in with `username` and the
  secret password. `secure: true` is TLS from the first byte (port 465).
  Otherwise STARTTLS is used when the server offers it.

Each attempt has a 10 s limit. A failed attempt (network error, timeout,
non-2xx, SMTP refusal) is retried twice, after 2 s and then 10 s
(`ALERT_RETRY_DELAYS_MS`). The final status, the attempt count and the last
reason are written to the log. A reason names the step that failed, never the
target URL or a secret.

At shutdown the service stops: no new sends, and a send waiting for a retry
ends `failed` ("the server shut down before the next attempt"). A send cut off
by a crash stays `pending` in the log. Sends are not resumed after a restart.
That is the accepted limit of this version.

Like an `http` connection, a webhook URL is chosen by the workspace's owner.
Studio does not filter which hosts it may reach.

## API

All routes are owner-scoped. A by-id route for another owner's row is a 404.

| Route                                      | Does                                              |
| ------------------------------------------ | ------------------------------------------------- |
| `GET/POST /api/alerts/channels`            | list / create a channel                           |
| `GET/PATCH/DELETE /api/alerts/channels/:id` | read / rename, re-point or re-config / delete    |
| `GET/POST /api/alerts/rules`               | list / create a rule                              |
| `GET/PATCH/DELETE /api/alerts/rules/:id`   | read / change / delete                            |
| `GET /api/alerts/deliveries`               | the delivery log, newest first, paged (`limit`, `cursor`) |

The deliveries route feeds **Monitor › Alerts**. The channel and rule routes
have no screen yet: rules and channels are made through the API. Editors for
them are follow-up work.

## Monitor › Alerts

A read-only list of sends, newest first. It shows when, what happened (Run
failed / Recovered / Running long), the pipeline, the run (linked), the rule,
where it was sent, and the status. A failed send shows its attempts and
reason.
