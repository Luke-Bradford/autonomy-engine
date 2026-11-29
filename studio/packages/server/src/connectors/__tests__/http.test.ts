import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HTTP_RESPONSE_OUTPUT } from '@autonomy-studio/shared';
import { httpAdapter } from '../http.js';
import type { ActivityContext, ActivityEvent } from '../types.js';

/** Drain an adapter's event stream to an array. */
async function drain(stream: AsyncIterable<ActivityEvent>): Promise<ActivityEvent[]> {
  const events: ActivityEvent[] = [];
  for await (const e of stream) events.push(e);
  return events;
}

/** The stream's last event: its outcome, after any OR9 progress lines. */
function terminal(events: readonly ActivityEvent[]): ActivityEvent | undefined {
  return events[events.length - 1];
}

function ctx(over: Partial<ActivityContext> = {}): ActivityContext {
  return {
    runId: 'run_1',
    nodeId: 'n1',
    attemptId: 'n1#0',
    activityType: over.activityType ?? 'http_request',
    input: over.input ?? { url: 'https://api.example.com/thing' },
    connectionConfig: over.connectionConfig ?? {},
    signal: over.signal ?? new AbortController().signal,
    ...(over.outputMaxBytes !== undefined ? { outputMaxBytes: over.outputMaxBytes } : {}),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** A minimal `Response`-like stub for the global `fetch`. */
function fakeResponse(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): Response {
  // Bytes, not a string, so the Response adds no content-type of its own.
  return new Response(new TextEncoder().encode(body), { status, headers });
}

describe('httpAdapter.runActivity', () => {
  it('names WHY a connection config was refused, in one line (#1175)', async () => {
    // This site used to yield a bare `invalid http connection config` with no
    // reason at all — the opposite failure to the JSON blob, and in the same
    // function as one. Refused BEFORE the request, so this stays egress-free;
    // and the secret is in hand at the refusal, so assert it is not echoed.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const events = await drain(
      httpAdapter.runActivity(ctx({ connectionConfig: { timeoutMs: 'soon' } }), 'sk-super-secret'),
    );
    expect(events[0]).toMatchObject({ type: 'failed', kind: 'permanent' });
    const error = (events[0] as { error: string }).error;
    expect(error).toMatch(/^invalid http connection config: [^\n]+$/);
    expect(error).toContain('timeoutMs: ');
    expect(error).not.toContain('sk-super-secret');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('surfaces status, body, and RESPONSE headers on a completed exchange', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(fakeResponse(200, 'hello', { 'x-trace': 'abc' }));

    const events = await drain(httpAdapter.runActivity(ctx(), null));

    expect(events).toEqual([
      {
        type: 'output',
        name: HTTP_RESPONSE_OUTPUT,
        value: { status: 200, elapsedMs: expect.any(Number) },
      },
      { type: 'succeeded', outputs: { status: 200, body: 'hello', headers: { 'x-trace': 'abc' } } },
    ]);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('OR9 streams the status and time to headers before a slow body has finished', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('first'));
        await released;
        controller.enqueue(new TextEncoder().encode(' last'));
        controller.close();
      },
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(body, { status: 201 });
    });

    const it = httpAdapter.runActivity(ctx(), null)[Symbol.asyncIterator]();
    // The body is still open: this event cannot wait for it.
    const first = await Promise.race([
      it.next(),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('nothing streamed while the body was open')), 2_000),
      ),
    ]);
    expect(first.value).toEqual({
      type: 'output',
      name: HTTP_RESPONSE_OUTPUT,
      value: { status: 201, elapsedMs: expect.any(Number) },
    });
    const { elapsedMs } = (first.value as { value: { elapsedMs: number } }).value;
    expect(elapsedMs).toBeGreaterThanOrEqual(15);
    expect(Number.isInteger(elapsedMs)).toBe(true);

    release();
    const rest: ActivityEvent[] = [];
    for (let next = await it.next(); next.done !== true; next = await it.next()) {
      rest.push(next.value);
    }
    expect(rest).toEqual([
      { type: 'succeeded', outputs: { status: 201, body: 'first last', headers: {} } },
    ]);
  });

  it('OR9 streams no response line when the exchange never completes', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Invalid URL'));
    const events = await drain(httpAdapter.runActivity(ctx(), null));
    expect(events.some((e) => e.type === 'output')).toBe(false);
  });

  it('#1567 cuts a body over the output cap, and says what it kept of how much', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      fakeResponse(200, 'x'.repeat(5_000), { 'content-length': '5000' }),
    );
    const events = await drain(httpAdapter.runActivity(ctx({ outputMaxBytes: 1_024 }), null));
    const done = terminal(events);
    expect(done).toMatchObject({
      type: 'succeeded',
      outputs: { status: 200, truncated: { keptBytes: 1_024, totalBytes: 5_000 } },
    });
    const outputs = (done as unknown as { outputs: { body: string } }).outputs;
    expect(outputs.body).toHaveLength(1_024);
  });

  it('#1567 keeps a body within the cap whole, with no truncated mark', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(200, 'small'));
    const events = await drain(httpAdapter.runActivity(ctx({ outputMaxBytes: 1_024 }), null));
    expect(
      (terminal(events) as unknown as { outputs: Record<string, unknown> }).outputs,
    ).not.toHaveProperty('truncated');
  });

  it('a non-2xx status is STILL succeeded (status is data, not an error)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(404, 'nope'));
    const events = await drain(httpAdapter.runActivity(ctx(), null));
    // The OR9 response line, then the terminal: a 404 is not a failure.
    expect(events.map((e) => e.type)).toEqual(['output', 'succeeded']);
    expect(terminal(events)).toMatchObject({ type: 'succeeded', outputs: { status: 404 } });
  });

  it('sends the resolved secret as a bearer token but NEVER echoes it in outputs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(200, 'ok'));

    const events = await drain(httpAdapter.runActivity(ctx(), 'sk-super-secret'));

    // The secret went out on the request...
    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer sk-super-secret',
    );
    // ...but is nowhere in the surfaced outputs.
    expect(JSON.stringify(events)).not.toContain('sk-super-secret');
  });

  it('merges connection + request headers (request wins, then secret)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(200, 'ok'));

    await drain(
      httpAdapter.runActivity(
        ctx({
          connectionConfig: { headers: { 'x-conn': 'c', 'x-both': 'conn' } },
          input: { url: 'https://x/y', headers: { 'x-both': 'req' } },
        }),
        null,
      ),
    );

    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    const sent = init.headers as Record<string, string>;
    expect(sent['x-conn']).toBe('c');
    expect(sent['x-both']).toBe('req'); // request header overrides connection default
  });

  it('sends resolved config-sink secret headers (item 7 / S4) but NEVER echoes them', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(200, 'ok'));

    await drain(
      httpAdapter.runActivity(
        // ctx.input keeps only the INERT marker (a name); the plaintext arrives
        // via the resolved side channel, keyed by config path.
        ctx({ input: { url: 'https://x/y', secretHeaders: { 'X-Api-Key': { $secret: 'k' } } } }),
        null,
        { 'secretHeaders.X-Api-Key': 'sk-config-sink-plaintext' },
      ),
    );

    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    const sent = init.headers as Record<string, string>;
    // The resolved plaintext went out under its declared header name...
    expect(sent['X-Api-Key']).toBe('sk-config-sink-plaintext');
    // ...and the inert marker NEVER reached the wire as a header value.
    expect(JSON.stringify(sent)).not.toContain('$secret');
  });

  it('a dotted config-sink header name survives prefix-strip (RFC 7230 tchar allows `.`)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(200, 'ok'));

    await drain(httpAdapter.runActivity(ctx(), null, { 'secretHeaders.X.Api.Key': 'sk-dotted' }));

    const sent = (fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    // slice(prefix.length) recovers the WHOLE name — a naive split('.')[1] would truncate it.
    expect(sent['X.Api.Key']).toBe('sk-dotted');
  });

  it('a `__proto__` config-sink header name is SENT, never silently dropped ([[Set]] hazard)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(200, 'ok'));

    // A header literally named `__proto__` is the adversarial case for building the
    // header map by bracket-assignment (`headers[name] = value`, [[Set]]): the plain
    // object's inherited `__proto__` accessor would swallow the write and DROP the
    // resolved secret header — the exact silent-loss this sink exists to fail loudly
    // on. `sinkHeadersFrom` builds via define-property, so it lands as an OWN key.
    await drain(httpAdapter.runActivity(ctx(), null, { 'secretHeaders.__proto__': 'sk-proto' }));

    const sent = (fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(Object.prototype.hasOwnProperty.call(sent, '__proto__')).toBe(true);
    expect(sent['__proto__']).toBe('sk-proto');
  });

  it('a config-sink header is the LAST word — it overrides the connection Bearer', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(200, 'ok'));

    await drain(
      httpAdapter.runActivity(
        ctx({ connectionConfig: { headers: { 'x-base': 'base' } } }),
        'conn-bearer-secret',
        { 'secretHeaders.Authorization': 'Token sink-wins', 'secretHeaders.x-base': 'sink-base' },
      ),
    );

    const sent = (fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    // Sink headers merge LAST: they beat both the connection-secret Bearer AND a
    // same-named connection/request header.
    expect(sent['Authorization']).toBe('Token sink-wins');
    expect(sent['x-base']).toBe('sink-base');
  });

  it('prepends the connection baseUrl to a relative request url', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(200, 'ok'));
    await drain(
      httpAdapter.runActivity(
        ctx({ connectionConfig: { baseUrl: 'https://api.example.com/' }, input: { url: '/v1/x' } }),
        null,
      ),
    );
    expect(fetchSpy.mock.calls[0]![0]).toBe('https://api.example.com/v1/x');
  });

  it('maps an aborted request to a cancelled failure', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    });

    const events = await drain(httpAdapter.runActivity(ctx({ signal: controller.signal }), null));
    expect(events).toEqual([{ type: 'failed', kind: 'cancelled', error: 'http request aborted' }]);
  });

  it('maps a network error to a transient failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    const events = await drain(httpAdapter.runActivity(ctx(), null));
    expect(events).toEqual([{ type: 'failed', kind: 'transient', error: 'ECONNREFUSED' }]);
  });

  it('rejects a malformed activity config as a permanent failure', async () => {
    const events = await drain(httpAdapter.runActivity(ctx({ input: { method: 'GET' } }), null));
    expect(events[0]).toMatchObject({ type: 'failed', kind: 'permanent' });
  });

  it('rejects a body on a GET/HEAD as a permanent failure (no fetch attempted)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const events = await drain(
      httpAdapter.runActivity(
        ctx({ input: { url: 'https://x', method: 'GET', body: 'nope' } }),
        null,
      ),
    );
    expect(events).toEqual([
      { type: 'failed', kind: 'permanent', error: 'an HTTP GET cannot carry a body' },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // #1757 — Node's fetch throws `TypeError('fetch failed')` for a refused port too;
  // the cause, not the class, tells it from a malformed request. A real socket.
  it('maps a refused connection (a TypeError from fetch) to a transient failure', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const events = await drain(
      httpAdapter.runActivity(ctx({ input: { url: `http://127.0.0.1:${port}/` } }), null),
    );
    expect(events).toEqual([
      { type: 'failed', kind: 'transient', error: 'fetch failed (ECONNREFUSED)' },
    ]);
  });

  it('maps a malformed-request TypeError (e.g. bad URL) to a permanent failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Invalid URL'));
    const events = await drain(httpAdapter.runActivity(ctx(), null));
    expect(events).toEqual([{ type: 'failed', kind: 'permanent', error: 'Invalid URL' }]);
  });

  it('bounds a hung request by the timeout and reports a transient failure', async () => {
    // fetch hangs until ITS signal aborts — exactly what a slowloris endpoint
    // does. The adapter's own timeout must fire the abort and terminalize.
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = (init as RequestInit).signal;
          signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    );

    const events = await drain(
      httpAdapter.runActivity(ctx({ connectionConfig: { timeoutMs: 10 } }), null),
    );
    expect(events).toEqual([
      { type: 'failed', kind: 'transient', error: 'http request timed out after 10ms' },
    ]);
  });
});

describe('httpAdapter.testConnection', () => {
  it('probes WITH the secret as a bearer token (auth-gated endpoints are exercised)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(200, ''));

    const result = await httpAdapter.testConnection(
      { baseUrl: 'https://api.example.com' },
      'sk-live-token',
    );

    expect(result).toEqual({ ok: true, probed: 'liveness' });
    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe('HEAD');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer sk-live-token');
  });

  it('reports NOT ok on a 401 (bad/missing credential), never leaking the secret', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(401, ''));

    const result = await httpAdapter.testConnection(
      { baseUrl: 'https://api.example.com' },
      'sk-wrong',
    );

    expect(result).toEqual({ ok: false, error: 'authentication failed (HTTP 401)' });
    expect(JSON.stringify(result)).not.toContain('sk-wrong');
  });

  it('treats a non-401 4xx (e.g. 403/405 on a bare HEAD) as reachable, not a failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse(403, ''));
    const result = await httpAdapter.testConnection({ baseUrl: 'https://api.example.com' }, null);
    expect(result).toEqual({ ok: true, probed: 'liveness' });
  });

  it('asserts only a valid config when there is no baseUrl to probe (no fetch)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await httpAdapter.testConnection({}, 'sk-unused');
    expect(result).toEqual({ ok: true, probed: 'config' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects an invalid connection config', async () => {
    const result = await httpAdapter.testConnection({ timeoutMs: -5 }, null);
    expect(result.ok).toBe(false);
  });
});
