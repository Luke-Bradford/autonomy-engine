import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { CATALOG_VERSION, type NewPipelineVersion, type RunStatus } from '@autonomy-studio/shared';
import { alertDeliveries, runs } from '../../db/schema.js';
import {
  createAlertChannel,
  createAlertRule,
  listAlertDeliveriesPage,
  type NewAlertRule,
} from '../../repo/alerts.js';
import { createPipeline } from '../../repo/pipelines.js';
import { createPipelineVersion } from '../../repo/pipeline-versions.js';
import { createRun } from '../../repo/runs.js';
import { createSecret } from '../../repo/secrets.js';
import { freshDb } from '../../repo/__tests__/helpers.js';
import type { Db } from '../../repo/types.js';
import { createRunEventBus } from '../../run/event-bus.js';
import { encrypt } from '../../secrets/secrets.js';
import { verifyWebhook } from '../../webhooks/verify.js';
import { createAlertService } from '../alert-service.js';
import { ALERT_SIGNATURE_HEADER, ALERT_TIMESTAMP_HEADER } from '../send.js';

/**
 * #1402 OR11 — the alert sender, end to end against a real database, a real
 * HTTP receiver and a small real SMTP server: what a run earns, that each is
 * sent once, signing, retries, and the delivery log.
 */

const MINUTE = 60_000;
const NOW = 1_800_000_000_000;
const OWNER = 'local';

function doc(pipelineId: string): NewPipelineVersion {
  return {
    pipelineId,
    params: [],
    outputs: [],
    nodes: [{ id: 'n1', type: 'llm_call', config: { prompt: 'p' }, position: { x: 0, y: 0 } }],
    edges: [],
    catalogVersion: CATALOG_VERSION,
  };
}

interface Received {
  body: string;
  headers: IncomingMessage['headers'];
}

/** A local HTTP receiver answering with `statuses` in turn (then the last one). */
async function receiver(statuses: number[]): Promise<{ url: string; got: Received[] }> {
  const got: Received[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      got.push({ body: Buffer.concat(chunks).toString('utf8'), headers: req.headers });
      res.statusCode = statuses[Math.min(got.length - 1, statuses.length - 1)] ?? 200;
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}/hook`, got };
}

/**
 * A minimal SMTP server: enough of RFC 5321 for nodemailer to log in with AUTH
 * PLAIN and hand over one message. It records the login and the message.
 */
async function smtpServer(): Promise<{ port: number; auth: string[]; messages: string[] }> {
  const auth: string[] = [];
  const messages: string[] = [];
  const server: TcpServer = createTcpServer((socket: Socket) => {
    let buffer = '';
    let inData = false;
    let data = '';
    let awaitingAuth = false;
    socket.write('220 test ESMTP\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\r\n');
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            messages.push(data);
            data = '';
            socket.write('250 queued\r\n');
          } else {
            data += `${line}\n`;
          }
        } else if (awaitingAuth) {
          awaitingAuth = false;
          auth.push(Buffer.from(line, 'base64').toString('utf8'));
          socket.write('235 ok\r\n');
        } else {
          const command = line.toUpperCase();
          if (command.startsWith('EHLO')) {
            socket.write('250-test\r\n250 AUTH PLAIN\r\n');
          } else if (command.startsWith('AUTH PLAIN')) {
            const inline = line.slice('AUTH PLAIN'.length).trim();
            if (inline === '') {
              awaitingAuth = true;
              socket.write('334 \r\n');
            } else {
              auth.push(Buffer.from(inline, 'base64').toString('utf8'));
              socket.write('235 ok\r\n');
            }
          } else if (command === 'DATA') {
            inData = true;
            socket.write('354 go\r\n');
          } else if (command === 'QUIT') {
            socket.end('221 bye\r\n');
          } else {
            socket.write('250 ok\r\n');
          }
        }
        index = buffer.indexOf('\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { port: (server.address() as AddressInfo).port, auth, messages };
}

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.map((close) => close()));
  closers = [];
});

async function setup(opts: { now?: () => number } = {}) {
  const { db } = freshDb();
  const masterKey = new Uint8Array(randomBytes(32));
  const service = createAlertService({
    db,
    masterKey,
    now: opts.now ?? (() => NOW),
    retryDelaysMs: [0, 0],
  });
  const pipeline = createPipeline(db, { ownerId: OWNER, name: 'Nightly load' });
  const version = createPipelineVersion(db, doc(pipeline.id));

  async function secret(name: string, value: string): Promise<void> {
    createSecret(db, {
      ref: `ref-${name}`,
      ciphertext: await encrypt(value, masterKey),
      ownerId: OWNER,
      name,
    });
  }

  function webhookChannel(url: string, secretName = 'hook-key') {
    return createAlertChannel(db, {
      ownerId: OWNER,
      name: 'Ops hook',
      kind: 'webhook',
      config: { url },
      secretName,
    });
  }

  function rule(channelId: string, input: Partial<NewAlertRule> = {}) {
    return createAlertRule(db, {
      ownerId: OWNER,
      name: 'Tell ops',
      pipelineId: pipeline.id,
      on: 'failed',
      durationMs: null,
      channelId,
      enabled: true,
      ...input,
    });
  }

  return { db, service, pipeline, version, secret, webhookChannel, rule };
}

/** A run of `versionId` that started at `startedAt` and, if terminal, finished after `tookMs`. */
function runOf(
  db: Db,
  versionId: string,
  status: RunStatus,
  opts: { startedAt?: number; tookMs?: number } = {},
): string {
  const run = createRun(db, {
    ownerId: OWNER,
    pipelineVersionId: versionId,
    triggerId: null,
    parentRunId: null,
    params: {},
  });
  const startedAt = opts.startedAt ?? NOW - 10 * MINUTE;
  const terminal = !['pending', 'queued', 'running', 'waiting'].includes(status);
  db.update(runs)
    .set({ status, startedAt, finishedAt: terminal ? startedAt + (opts.tookMs ?? MINUTE) : null })
    .where(eq(runs.id, run.id))
    .run();
  return run.id;
}

function log(db: Db) {
  return listAlertDeliveriesPage(db, OWNER, { limit: 100 }).items;
}

describe('alert service (#1402)', () => {
  it('sends a signed webhook for a failed run, and logs it sent', async () => {
    const { db, service, version, secret, webhookChannel, rule } = await setup();
    await secret('hook-key', 's3cret-signing-key');
    const hook = await receiver([200]);
    const created = rule(webhookChannel(hook.url).id);

    const runId = runOf(db, version.id, 'failure');
    await service.onRunFinished(runId);

    expect(hook.got).toHaveLength(1);
    const [request] = hook.got;
    const verdict = verifyWebhook({
      secret: 's3cret-signing-key',
      rawBody: Buffer.from(request?.body ?? '', 'utf8'),
      headers: {
        timestamp: request?.headers[ALERT_TIMESTAMP_HEADER] as string | undefined,
        signature: request?.headers[ALERT_SIGNATURE_HEADER] as string | undefined,
      },
      nowMs: NOW,
    });
    expect(verdict).toEqual({ ok: true });
    expect(JSON.parse(request?.body ?? '{}')).toMatchObject({
      event: 'failed',
      rule: { id: created.id, name: 'Tell ops' },
      pipeline: { name: 'Nightly load' },
      run: { id: runId, status: 'failure' },
    });
    expect(log(db)).toMatchObject([
      {
        runId,
        event: 'failed',
        status: 'sent',
        attempts: 1,
        lastError: null,
        ruleName: 'Tell ops',
      },
    ]);
    expect(request?.body).not.toContain('s3cret-signing-key');
  });

  it('ignores another pipeline, a disabled rule and a successful run', async () => {
    const { db, service, version, secret, webhookChannel, rule } = await setup();
    await secret('hook-key', 'k');
    const hook = await receiver([200]);
    const channel = webhookChannel(hook.url);
    const other = createPipeline(db, { ownerId: OWNER, name: 'Other' });
    rule(channel.id, { pipelineId: other.id });
    rule(channel.id, { enabled: false });

    await service.onRunFinished(runOf(db, version.id, 'failure'));
    rule(channel.id);
    await service.onRunFinished(runOf(db, version.id, 'success'));

    expect(hook.got).toHaveLength(0);
    expect(log(db)).toEqual([]);
  });

  it('a workspace-wide rule covers every pipeline', async () => {
    const { db, service, secret, webhookChannel, rule } = await setup();
    await secret('hook-key', 'k');
    const hook = await receiver([200]);
    rule(webhookChannel(hook.url).id, { pipelineId: null });
    const other = createPipeline(db, { ownerId: OWNER, name: 'Other' });
    const otherVersion = createPipelineVersion(db, doc(other.id));

    await service.onRunFinished(runOf(db, otherVersion.id, 'interrupted'));
    expect(hook.got).toHaveLength(1);
  });

  it('sends recovered for a success after a failure, and nothing after a success', async () => {
    const { db, service, version, secret, webhookChannel, rule } = await setup();
    await secret('hook-key', 'k');
    const hook = await receiver([200]);
    rule(webhookChannel(hook.url).id, { on: 'recovered' });

    runOf(db, version.id, 'failure', { startedAt: NOW - 30 * MINUTE });
    const recovered = runOf(db, version.id, 'success', { startedAt: NOW - 20 * MINUTE });
    await service.onRunFinished(recovered);
    const again = runOf(db, version.id, 'success', { startedAt: NOW - 10 * MINUTE });
    await service.onRunFinished(again);

    expect(hook.got).toHaveLength(1);
    expect(log(db)).toMatchObject([{ runId: recovered, event: 'recovered', status: 'sent' }]);
  });

  it('a long run is alerted once however many sweeps see it', async () => {
    let now = NOW;
    const { db, service, version, secret, webhookChannel, rule } = await setup({ now: () => now });
    await secret('hook-key', 'k');
    const hook = await receiver([200]);
    rule(webhookChannel(hook.url).id, { on: 'long_running', durationMs: 5 * MINUTE });
    const runId = runOf(db, version.id, 'running', { startedAt: NOW - 2 * MINUTE });

    await service.sweep();
    expect(hook.got).toHaveLength(0);

    now = NOW + 4 * MINUTE;
    await service.sweep();
    await service.sweep();
    expect(hook.got).toHaveLength(1);
    expect(JSON.parse(hook.got[0]?.body ?? '{}')).toMatchObject({
      event: 'long_running',
      run: { id: runId, finishedAt: null, durationMs: 6 * MINUTE },
    });

    // Finishing it does not send a second long_running alert.
    db.update(runs).set({ status: 'success', finishedAt: now }).where(eq(runs.id, runId)).run();
    await service.onRunFinished(runId);
    expect(hook.got).toHaveLength(1);
  });

  it('a run that took longer than the duration is alerted when it ends', async () => {
    const { db, service, version, secret, webhookChannel, rule } = await setup();
    await secret('hook-key', 'k');
    const hook = await receiver([200]);
    rule(webhookChannel(hook.url).id, { on: 'long_running', durationMs: 5 * MINUTE });

    await service.onRunFinished(runOf(db, version.id, 'success', { tookMs: 2 * MINUTE }));
    expect(hook.got).toHaveLength(0);
    await service.onRunFinished(runOf(db, version.id, 'success', { tookMs: 8 * MINUTE }));
    expect(hook.got).toHaveLength(1);
  });

  it('retries a failing receiver: a 500 then a 200 is sent on attempt 2', async () => {
    const { db, service, version, secret, webhookChannel, rule } = await setup();
    await secret('hook-key', 'k');
    const hook = await receiver([500, 200]);
    rule(webhookChannel(hook.url).id);

    await service.onRunFinished(runOf(db, version.id, 'failure'));
    expect(hook.got).toHaveLength(2);
    expect(log(db)).toMatchObject([{ status: 'sent', attempts: 2 }]);
  });

  it('gives up after three failed attempts and logs why', async () => {
    const { db, service, version, secret, webhookChannel, rule } = await setup();
    await secret('hook-key', 'k');
    const hook = await receiver([503]);
    rule(webhookChannel(hook.url).id);

    await service.onRunFinished(runOf(db, version.id, 'failure'));
    expect(hook.got).toHaveLength(3);
    expect(log(db)).toMatchObject([
      { status: 'failed', attempts: 3, lastError: 'the receiver answered HTTP 503' },
    ]);
  });

  it('logs a missing secret as a failed send without calling the receiver', async () => {
    const { db, service, version, webhookChannel, rule } = await setup();
    const hook = await receiver([200]);
    rule(webhookChannel(hook.url, 'nope').id);

    await service.onRunFinished(runOf(db, version.id, 'failure'));
    expect(hook.got).toHaveLength(0);
    expect(log(db)).toMatchObject([
      { status: 'failed', lastError: 'the secret "nope" was not found' },
    ]);
  });

  it('posts { text } to the Slack URL held in the secret', async () => {
    const { db, service, version, secret, rule } = await setup();
    const slack = await receiver([200]);
    await secret('slack-url', slack.url);
    const channel = createAlertChannel(db, {
      ownerId: OWNER,
      name: 'Slack #ops',
      kind: 'slack',
      config: {},
      secretName: 'slack-url',
    });
    rule(channel.id);

    const runId = runOf(db, version.id, 'failure');
    await service.onRunFinished(runId);
    expect(slack.got).toHaveLength(1);
    const body = JSON.parse(slack.got[0]?.body ?? '{}') as { text: string };
    expect(Object.keys(body)).toEqual(['text']);
    expect(body.text).toContain('Pipeline "Nightly load" failed');
    expect(body.text).toContain(runId);
    expect(log(db)).toMatchObject([{ status: 'sent', channelKind: 'slack' }]);
  });

  it('emails through the SMTP server, logging in with the password from the secret', async () => {
    const { db, service, version, secret, rule } = await setup();
    const smtp = await smtpServer();
    await secret('smtp-pass', 'mail-password');
    const channel = createAlertChannel(db, {
      ownerId: OWNER,
      name: 'Ops email',
      kind: 'email',
      config: {
        host: '127.0.0.1',
        port: smtp.port,
        secure: false,
        username: 'alerts@example.com',
        from: 'alerts@example.com',
        to: ['ops@example.com'],
      },
      secretName: 'smtp-pass',
    });
    rule(channel.id);

    await service.onRunFinished(runOf(db, version.id, 'failure'));
    expect(smtp.auth).toEqual(['\u0000alerts@example.com\u0000mail-password']);
    expect(smtp.messages).toHaveLength(1);
    expect(smtp.messages[0]).toContain('ops@example.com');
    expect(smtp.messages[0]).toContain('Nightly load');
    expect(log(db)).toMatchObject([{ status: 'sent', channelKind: 'email' }]);
  });

  it('debug runs earn no alerts', async () => {
    const { db, service, pipeline, secret, webhookChannel, rule } = await setup();
    await secret('hook-key', 'k');
    const hook = await receiver([200]);
    rule(webhookChannel(hook.url).id);
    const debugVersion = createPipelineVersion(db, doc(pipeline.id), { debug: true });

    await service.onRunFinished(runOf(db, debugVersion.id, 'failure'));
    expect(hook.got).toHaveLength(0);
  });

  it('reacts to a terminal event on the run bus', async () => {
    const { db, service, version, secret, webhookChannel, rule } = await setup();
    await secret('hook-key', 'k');
    const hook = await receiver([200]);
    rule(webhookChannel(hook.url).id);
    const bus = createRunEventBus();
    const unsubscribe = service.subscribe(bus);
    const runId = runOf(db, version.id, 'failure');

    bus.publish({
      id: 'evt_1',
      runId,
      seq: 1,
      type: 'run.finished',
      payload: { type: 'run.finished', outcome: 'failure' },
      ts: NOW,
    });
    await Promise.resolve();
    await service.idle();
    unsubscribe();

    expect(hook.got).toHaveLength(1);
    expect(db.select().from(alertDeliveries).all()).toHaveLength(1);
  });
});
