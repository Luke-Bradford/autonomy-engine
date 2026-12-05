import { execFile } from 'node:child_process';
import {
  ClaudeAccountQuotaSchema,
  type ClaudeAccountQuota,
  type AccountQuotaUnavailableReason,
  type AccountQuotaWindow,
} from '@autonomy-studio/shared';

/**
 * #440 (C1) — reads the account's Claude subscription utilization.
 *
 * A TypeScript port of the prototype engine's `lib/claude_usage.py`, which is
 * the battle-tested reference for this: same injection seams, same fail-safe
 * semantics, same "the credential never escapes" properties. Ported rather than
 * kept because the engine is being parked (#410) and the build loop's spend
 * guard reads this figure — see `schemas/quota.ts` for why that matters.
 *
 * ## Two deliberate divergences from the prototype
 *
 * 1. **No grace window.** The prototype served a last-good value for up to 900s
 *    after a failed sample, badged with an `age_s`, so its UI panel would not
 *    flap between live and log-scan sources (#271). That is a PRESENTATION
 *    concern. This surface's consumer is a machine spend guard which reads the
 *    number and acts, so a stale-but-fresh-looking LOW reading would PERMIT a
 *    fire that should have been refused — fail-open, the one polarity every
 *    guard invariant in this repo forbids. The consumer already keeps its own
 *    cache of the last readable value and trusts it in ONE direction only (it
 *    may refuse a fire, never permit one), so the conservative memory exists
 *    where it is safe. Here, a failed read is simply UNREADABLE.
 * 2. **No background sampler in THIS module.** The prototype polled on a
 *    sampler thread. This reader is lazy: it does no I/O at all until someone
 *    asks, and *constructing* it never does I/O at all. A studio install that
 *    neither calls `GET /api/quota` nor arms the sampler below never touches the
 *    credential store.
 *
 *    The sampler is a SEPARATE object (`quota-sampler.ts`), off by default and
 *    armed by `CLAUDE_QUOTA_SAMPLER=1`. Keeping it out of here is what keeps
 *    "constructing the reader does no I/O" literally true and testable, and
 *    keeps a lifecycle (`stop()`) out of a one-method interface.
 *
 *    ### Why it exists at all, having once been rejected (#765, #770)
 *
 *    An `unref`'d sampler was named in these docs as "the escape hatch if C2
 *    measures real UNREADABLE rates", then recorded as REJECTED on evidence.
 *    That rejection was CORRECT AT THE TIME and its measurement still stands.
 *    Against the live endpoint, 2026-07-29:
 *
 *      - it is NOT permanently rate-limited — a single cold poll returns 200
 *        with a full payload, so "lazy reads always fail" was never true;
 *      - the limit is tight and ACCOUNT-level: polls at 15s intervals gave
 *        200, 200, 200, 429, 429, 429, and a 6-request burst gave 6 × 429;
 *      - and it is STICKY: eleven consecutive polls at 60s were all 429, so
 *        polling on a fixed TTL does not recover it — the polling is what keeps
 *        the bucket empty.
 *
 *    What that measurement rules out is a SECOND concurrent poller. #770 put it
 *    exactly: *exactly one process may poll `/api/oauth/usage` directly*. When
 *    the rejection was written, that one process was the prototype dashboard's
 *    60s sampler, so arming one here would have been an ADDITION — a standing
 *    ~60/hour draw on top of an existing one, making readings scarcer.
 *
 *    C3 retires the prototype dashboard. Studio's sampler is that poller's
 *    SUCCESSOR, not an addition, which is why the flag is load-bearing: the code
 *    lands dormant (one poller — the dashboard's), and C3 retires the dashboard
 *    and flips the flag in the SAME step (one poller — this one). There is never
 *    a moment with two, and never a moment with none.
 *
 *    Be honest about the cost, because the old text over-claimed in both
 *    directions. Armed, this DOES add standing provider volume that a lazy
 *    reader does not: the TTL bounds calls per READ, not per hour, so a lazy
 *    reader called a few times per fire makes a few calls where a sampler makes
 *    ~12/hour at its default cadence. (It was ~60/hour until #1292 found that a
 *    one-minute cadence overdraws the account's limit on its own; see
 *    `DEFAULT_QUOTA_SAMPLE_INTERVAL_MS`.) The backoff below, which the
 *    dashboard's sampler did not have, now mainly bounds REQUEST-path reads:
 *    the sampler's own cadence is already slower than any window short of the
 *    cap. And armed, the credential store IS back on the boot path —
 *    bounded by `KEYCHAIN_TIMEOUT_MS`, which is what makes that safe under a
 *    `KeepAlive` service, but it is no longer "never touched unless asked".
 *
 *    What the measurement justified independently of any of this is the opposite
 *    move from polling harder: back OFF when the provider says to. See
 *    `RATE_LIMITED` and the throttle window below.
 *
 * The TTL is not zero-staleness: a cached SUCCESS is served for up to 60s,
 * which is the same kind of window as the grace, two orders of magnitude
 * smaller. What makes it acceptable is the bound plus the DIRECTION — 7-day
 * utilization only rises within a window, so a cached reading is always <= the
 * true current one, and the error is at most one minute of spend against an
 * 80% threshold on a seven-day window. The grace window's 900s was not.
 *
 * The sampler does not move that CEILING — `throttleMs === ttlMs` whenever a
 * reading is cached, so 60s remains the bound. At its default cadence it barely
 * moves the TYPICAL age either: most reads land after the sampled value has
 * expired and take their own sample, aged ~0, exactly as a lazy reader's would.
 *
 * ## What is NOT a divergence: the TTL throttle
 *
 * The TTL bounds BOTH outcomes, exactly as the prototype's does. Throttling a
 * FAILED read is not stale-serving — it returns UNREADABLE without re-attempting
 * — and dropping it would turn a provider outage into a subprocess-and-socket
 * storm, since the guard polls this more than once per fire.
 *
 * ## The rate-limit backoff (#765) — a WIDER throttle, still not a grace
 *
 * On an HTTP 429 the throttle window doubles (to a bounded ceiling) instead of
 * staying at the TTL, because the measured limit is sticky: a flat 60s retry
 * against it is part of the outage rather than a probe of it.
 *
 * This is the same kind of thing as the TTL — a bound on how often we ASK — and
 * emphatically NOT a grace window, which is a bound on how long we ANSWER with
 * an old value. The distinction is load-bearing, so it is enforced structurally
 * rather than by care: the window is only ever widened by a rate-limited sample,
 * and every sample overwrites the cache with its own result, so a widened window
 * always coexists with an EMPTY cache. A successful reading's life is bounded by
 * `ttlMs` and nothing else, exactly as before. The invariant is restated at
 * `throttleMs` and pinned by a test.
 */

/** The provider's usage endpoint. Reports `utilization` as a PERCENT. */
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const USAGE_BETA = 'oauth-2025-04-20';

/** The macOS Keychain item the Claude Code CLI stores its OAuth blob under. */
const KEYCHAIN_SERVICE = 'Claude Code-credentials';

/**
 * Bounds on the two I/O calls, and they must sum to less than the CONSUMER'S
 * budget: `loop/drive.sh` calls this with `curl --max-time 8`, and a curl
 * timeout reads as UNREADABLE, i.e. it spends one of the guard's bounded blind
 * fires. 2s + 3s leaves ~3s of margin for everything else in the request.
 *
 * The Keychain read is bounded at all because a prompt or a hung `security`
 * would otherwise stall a Fastify request handler indefinitely — the prototype
 * ran this on its own sampler thread and could afford to be relaxed about it; a
 * request-path read cannot. 2s is already generous for a local keychain read.
 */
const KEYCHAIN_TIMEOUT_MS = 2_000;
const HTTP_TIMEOUT_MS = 3_000;

/** How long a reading (success OR failure) is reused before re-attempting. */
const DEFAULT_TTL_MS = 60_000;

/**
 * The background sampler's default cadence: FIVE TTLs, one provider poll per
 * five minutes. Defined here beside the TTL because the two are chosen against
 * each other, and against the provider's limit.
 *
 * It was half the TTL (#765), which kept the cache warm: one poll per TTL, so
 * the guard's read was nearly always a cache hit. That rested on an unmeasured
 * premise, that the account tolerates one poll a minute. It does not (#1292).
 * Studio's own service log, 2026-09-25, holds ~7,500 repetitions of one cycle:
 * 429 at 0s, 200 at 120s, 200 at 180s, 429 at 240s. Fitted as a token bucket,
 * the limit refills one call per 80-90s, so a 60s cadence overdraws it
 * permanently. No backoff shape fixes that. The backoff never got past one
 * doubling, and the issue's suggested decay (halve per success, floor at the
 * TTL) turns 120s straight back into 60s, which is what the snap-back already
 * does. The cadence was the defect, and the reader was behaving as specified.
 *
 * At five TTLs the sampler draws ~12 calls an hour against a sustainable ~40,
 * which leaves most of the bucket to the reads that matter. The cost, stated so
 * it is not mistaken for a no-op: a read landing more than a TTL after the last
 * sample finds the cache expired and polls LIVE on the request path, about 80%
 * of the guard's reads. That poll is bounded by `KEYCHAIN_TIMEOUT_MS +
 * HTTP_TIMEOUT_MS`, sized for exactly this inside the consumer's
 * `curl --max-time 8`, and it now meets a bucket that has refilled rather than
 * one the sampler emptied. So it returns a reading where the warm cache mostly
 * returned UNREADABLE. It is also still ONE poller in the #770 sense. Every
 * call is made in this process, and the reader's throttle bounds them to one per
 * window whoever is asking.
 *
 * Why keep a sampler at all, rather than go back to purely lazy reads: #987's
 * last-known display value is fed by the ticks, and with no reader traffic it
 * would otherwise never be refreshed.
 *
 * The TTL itself is unchanged, and so is the one-minute bound on a reading's
 * life. This value is a caller option (`claudeAccountQuotaSamplerIntervalMs`),
 * and so is `ttlMs`. The sampler cannot see the reader's TTL through
 * `ClaudeAccountQuotaReader`, so overriding one says nothing about the other.
 */
export const DEFAULT_QUOTA_SAMPLE_INTERVAL_MS = DEFAULT_TTL_MS * 5;

/**
 * The ceiling on the rate-limit backoff, as a multiple of the TTL (8 × 60s = 8m).
 *
 * Bounded rather than unbounded because a permanently rate-limited account must
 * still be PROBED: a window that grew forever would wedge the surface shut and
 * make "the limit cleared an hour ago" indistinguishable from "still limited".
 */
const DEFAULT_MAX_THROTTLE_FACTOR = 8;

/**
 * What `fetchUsage` returns on an HTTP 429, so the reader can tell "the provider
 * is telling us to slow down" apart from "something broke". A frozen sentinel
 * rather than a change to the fetcher's return TYPE, deliberately: `fetcher` is
 * a public test seam typed `Promise<unknown>`, and widening it to a
 * discriminated union would churn every injection site for no gain.
 *
 * It is safe to miss. `buildQuota(RATE_LIMITED)` is `null` (no `seven_day`), so
 * a reader that failed to recognise it would lose the backoff and behave
 * exactly as it did before this existed — never invent a reading.
 *
 * That parenthetical used to say `five_hour`, and it was the reason rather than
 * the conclusion that #1023 invalidated: a missing `five_hour` no longer
 * condemns anything. `seven_day` is now the field whose absence makes this
 * sentinel unreadable, which is the property the claim actually rests on.
 */
export const RATE_LIMITED = Object.freeze({ __quota: 'rate_limited' } as const);

/**
 * What the reader reports about what it can currently SEE. Never a secret.
 *
 * Two subjects, both reported as TRANSITIONS — the reader latches each and emits
 * only on a change — because a sink firing per sample would repeat itself every
 * 30s forever on any host where the state is simply the new normal:
 *
 * - the PROVIDER's availability: entering and leaving the rate-limit backoff
 *   (#765). Every one of these means the build loop's spend guard is blind.
 * - a WINDOW's visibility: `five_hour` dropping out of an otherwise good reading,
 *   and coming back (#1032). These do NOT blind the guard — they are only ever
 *   computed from a reading that was successfully built, and the guard reads
 *   `seven_day` alone.
 *
 * `reason` is a CATEGORY, never the provider's value. `absent` is the common case
 * #1023 stopped vetoing on (no active session, so no window reported);
 * `malformed` is the provider sending one this reader cannot map — a contract
 * break, and the fact that used to surface, bluntly and wrongly for the common
 * case, as a whole-reading UNREADABLE before #1023.
 */
export type QuotaReaderLogEvent =
  | { event: 'rate_limited'; throttleMs: number }
  | { event: 'rate_limit_cleared' }
  | { event: 'window_dropped'; window: 'five_hour'; reason: 'absent' | 'malformed' }
  | { event: 'window_restored'; window: 'five_hour' };

/**
 * How a sink should record an event: the level, and the line to record it under.
 *
 * Here rather than inline at the wiring site so the rule is ONE testable
 * definition. `index.ts` holds the only sink in the app and had no coverage at
 * all, so a level rule written there could not be pinned by anything.
 *
 * `warn` on this sink means ONE thing and keeps meaning it: the build loop's
 * spend guard is currently blind (#765). The rate-limit pair qualifies for the
 * whole of that state, the clearing line being what bounds it.
 *
 * So BOTH window events are `info`, including `malformed`. That is deliberate
 * and it overrides the more obvious reading, which is that a contract break
 * deserves the louder level. It does not, here: these events are only ever
 * derived from a reading that WAS served, the guard reads `seven_day` alone, and
 * nothing about a five-hour display row can blind it. Warning on them would
 * spend an established signal — the one channel that currently means "the guard
 * cannot see" — on a case that never does, and a signal that fires for two
 * different conditions stops being actionable for either.
 *
 * The distinction #1032 exists to provide is not lost by that: it is carried in
 * the event's `reason`, which is where a machine reads it anyway. The level says
 * how urgent; the payload says what happened.
 */
export function describeQuotaLogEvent(event: QuotaReaderLogEvent): {
  level: 'warn' | 'info';
  msg: string;
} {
  switch (event.event) {
    case 'rate_limited':
    case 'rate_limit_cleared':
      return { level: 'warn', msg: 'account-quota provider availability changed' };
    case 'window_dropped':
    case 'window_restored':
      return { level: 'info', msg: 'account-quota window visibility changed' };
  }
}

/**
 * A timestamp carrying an EXPLICIT UTC offset (`Z`, `+00:00`, `-0500`).
 *
 * Required because `Date.parse` is both looser and differently-behaved than the
 * prototype's `datetime.fromisoformat`: an offset-less date-TIME is parsed as
 * LOCAL time per ECMA-262, where the prototype assumed UTC — a silent skew of
 * up to 14 hours depending on the host's zone. `Date.parse` also accepts things
 * the prototype rejected (`'Aug 5 2026'`, a bare `'2026-08-05'`), which would
 * weaken "malformed → null" into "malformed → a plausible wrong number". The
 * provider always sends an offset, so requiring one costs nothing and keeps the
 * rejection behaviour honest.
 */
const EXPLICIT_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * ISO-8601 → epoch **SECONDS**, or `null` if unparseable.
 *
 * Seconds, not milliseconds: `Date.parse` returns ms and the consumer treats
 * the field as seconds, so returning ms would be wrong by a factor of 1000
 * while still looking like a plausible number.
 */
export function isoToEpochSeconds(value: unknown): number | null {
  if (typeof value !== 'string' || !EXPLICIT_OFFSET.test(value)) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return Math.floor(ms / 1000);
}

/**
 * One provider window → the wire shape, or `null` if malformed.
 *
 * Every rejection path returns `null` rather than substituting a default: an
 * unparsable window is an ABSENCE of a reading, and manufacturing a benign
 * value for it is the exact fail-open this surface exists to prevent.
 *
 * ## What can and cannot condemn a window (#1023)
 *
 * ONLY `utilization` can. It is the measurement; without a usable one there is
 * nothing here. `resets_at` cannot: an instant that is absent, null or
 * unparseable degrades to `resets_at: null` and the window survives with its
 * measurement intact.
 *
 * That is a narrowing, and the thing it narrows is a real defect. `resets_at` is
 * a DISPLAY field — `loop/drive.sh` reads it only to log a "window reopens at"
 * line and already prints nothing when it cannot — so rejecting the whole window
 * over it discarded a good utilization to protect a sentence. Measured: 31
 * readings lost that way in three days.
 *
 * The original refusal is intact where it belongs. An offset-less or loose
 * timestamp is still never PARSED into an instant (see `isoToEpochSeconds` —
 * `Date.parse` would read it as local time and be wrong by up to 14 hours), so
 * this reader still never emits a guessed reset. It now says it does not know,
 * instead of saying it has no reading.
 */
export function mapWindow(input: unknown): AccountQuotaWindow | null {
  if (typeof input !== 'object' || input === null) return null;
  const w = input as Record<string, unknown>;
  const util = w.utilization;
  // `typeof true === 'boolean'` already excludes booleans, but NaN and Infinity
  // are both numbers and would otherwise sail through into arithmetic
  // downstream. Infinity is reachable from the wire, not just theoretically:
  // JSON overflows an out-of-range literal to it (`JSON.parse('{"a":1e999}').a`
  // is `Infinity`), and it would then fail `ClaudeAccountQuotaSchema` — turning a
  // reading the reader considered valid into a 400 for the whole TTL.
  if (typeof util !== 'number' || !Number.isFinite(util) || util < 0) return null;
  // `isoToEpochSeconds` is already total and already returns `null` for both
  // "absent" and "unparseable", so this is a pass-through, NOT a rejection.
  const mapped: AccountQuotaWindow = {
    utilization: util / 100,
    resets_at: isoToEpochSeconds(w.resets_at),
  };
  // `=== true`, not truthiness. The prototype used a truthy test, but this is
  // the one place in the module that would MANUFACTURE a value rather than
  // reject one: a wire `"false"`, `"no"` or `1` is truthy and would become a
  // schema `literal(true)`. Everything else here degrades to null on anything
  // it does not recognise; this should too.
  return w.overage === true ? { ...mapped, overage: true } : mapped;
}

/** What the provider did with one window, as a category (#1032). */
export type WindowVisibility = 'present' | 'absent' | 'malformed';

/**
 * Which of those three things the provider did with a window.
 *
 * `mapWindow` deliberately collapses "not reported" and "reported but
 * unmappable" into the same `null`, and on the WIRE that is right: there is no
 * window to serve either way, and #1023 established that neither may condemn the
 * reading. They are not the same fact to an OPERATOR though — one is the common
 * case and one is a contract break — and #1032 is that distinction being
 * available nowhere.
 *
 * Delegates to `mapWindow` rather than re-testing the shape, so "mappable" keeps
 * ONE definition. A second hand-written predicate here would be free to drift
 * from the one that actually decides what gets served, and would then report a
 * category contradicting the reading sitting beside it.
 *
 * An explicit `null` is `absent`, not `malformed`: sending `null` is a positive
 * statement that there is no window, which is the same fact as omitting one —
 * not a broken version of it.
 */
export function classifyWindow(input: unknown): WindowVisibility {
  if (input === undefined || input === null) return 'absent';
  return mapWindow(input) === null ? 'malformed' : 'present';
}

/**
 * Provider payload → a reading, or `null`.
 *
 * The 7-day window IS the reading: it is the one `loop/drive.sh` consumes and
 * the only fact this surface exists to carry, so if it does not map the reading
 * is UNREADABLE. The 5-hour window is reported when it maps and OMITTED when it
 * does not — the provider stops sending it when there is no active session, and
 * treating that as a failed read is what #1023 measured (31 discarded 7-day
 * figures in three days). See `ClaudeAccountQuotaSchema` for why the inherited
 * all-or-nothing rule did not survive contact with the real payload.
 *
 * Omitted, never `null`: on this surface a `null` claims a read was attempted
 * and failed, which is not what an unreported window is. Same encoding, and the
 * same reason, as `CodexAccountQuotaSchema`'s optional windows.
 */
export function buildQuota(payload: unknown): ClaudeAccountQuota | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const fiveHour = mapWindow(p.five_hour);
  const sevenDay = mapWindow(p.seven_day);
  if (sevenDay === null) return null;
  // The SCHEMA is the single definition of a valid reading, and this is the ONE
  // place it is enforced at runtime — the route trusts what it gets from here.
  // It matters because these are untrusted provider bytes and because
  // `mapWindow`'s hand-written predicate and `AccountQuotaWindowSchema` are two
  // definitions of the same thing that could drift. Rejecting a divergence here
  // makes it an honest UNREADABLE, and means a future tightening of the schema
  // can only ever make readings null — never make the endpoint fail.
  const parsed = ClaudeAccountQuotaSchema.safeParse({
    ...(fiveHour === null ? {} : { five_hour: fiveHour }),
    seven_day: sevenDay,
  });
  return parsed.success ? parsed.data : null;
}

/** Test seam: runs the credential-store command, resolving its stdout or `null`. */
export type KeychainRunner = (service: string, timeoutMs: number) => Promise<string | null>;

/** The real credential-store read. The token comes back on STDOUT, never argv. */
const defaultKeychainRunner: KeychainRunner = (service, timeoutMs) =>
  new Promise<string | null>((resolve) => {
    execFile(
      'security',
      ['find-generic-password', '-s', service, '-w'],
      { timeout: timeoutMs, encoding: 'utf8' },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });

/**
 * Reads the OAuth access token from the macOS Keychain, or `null`.
 *
 * The token is passed to `execFile` NEVER as an argument (it is read from
 * stdout), is never logged, and never appears in a returned value or error —
 * every failure here collapses to `null` with no detail, because the detail is
 * the one thing that could carry it. Non-darwin hosts return `null` without
 * spawning anything.
 */
export async function readKeychainToken(
  runner: KeychainRunner = defaultKeychainRunner,
  platform: string = process.platform,
): Promise<string | null> {
  if (platform !== 'darwin') return null;
  let raw: string | null;
  try {
    raw = await runner(KEYCHAIN_SERVICE, KEYCHAIN_TIMEOUT_MS);
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const blob: unknown = JSON.parse(raw);
    if (typeof blob !== 'object' || blob === null) return null;
    const oauth = (blob as Record<string, unknown>).claudeAiOauth;
    if (typeof oauth !== 'object' || oauth === null) return null;
    const token = (oauth as Record<string, unknown>).accessToken;
    return typeof token === 'string' && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * GETs the usage endpoint. THREE outcomes, not two: the parsed JSON on 200, the
 * `RATE_LIMITED` sentinel on a 429, and `null` on anything else. The declared
 * `Promise<unknown>` hides that (it is `unknown` so the `fetcher` seam stays
 * cheap to inject), so a caller treating a non-null result as a payload without
 * checking the sentinel silently loses the backoff — which is survivable by
 * design, since `buildQuota(RATE_LIMITED)` is `null`, but is not the intent.
 *
 * Follows the house fetch pattern (`connectors/llm-shared.ts`'s `llmProbeGet`):
 * `AbortController` + a cleared timer. It deliberately returns NO error detail —
 * unlike `llmProbeGet`, which redacts secrets out of the message it surfaces,
 * this path simply never produces a message, so there is no vector to redact.
 */
export async function fetchUsage(token: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  // A DELIBERATE departure from the house pattern above, which leaves its abort
  // timers ref'd: an in-flight quota read must never be the thing keeping the
  // event loop alive at shutdown. The `finally` clears the timer on every path
  // anyway, so this only covers the window before that runs.
  timer.unref();
  try {
    const res = await fetchImpl(USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': USAGE_BETA,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (res.status !== 200) {
      // Drain the body so keep-alive does not hold the socket. The 429 path is
      // ROUTINE here, not exceptional: the provider rate-limits this endpoint
      // and penalises bursts, so this branch is taken often enough to matter.
      //
      // NOT awaited, and its failure swallowed (#919): the status is already the
      // evidence. Awaiting the drain inside this `try` let a stalled or rejecting
      // body stream turn a 429 we had SEEN into `null` — reported as
      // `provider_error`, which the C3 rubric reads as evidence against studio
      // about what was in fact a contended account.
      try {
        void Promise.resolve(res.body?.cancel()).catch(() => {});
      } catch {
        // A synchronous throw from `cancel` is housekeeping failing, same as above.
      }
      // 429 is reported DISTINCTLY (#765): the limit is sticky, so it is the one
      // failure whose correct response is to poll less, not to retry on the TTL.
      //
      // No `Retry-After` parse. Not because the header is absent — it is present
      // and measurably `0` on this endpoint — but because honouring it would be
      // BEHAVIOUR-NEUTRAL: the house parser (`connectors/llm-shared.ts`'s
      // `parseRetryAfter`) routes anything `< 1` through `clampRetryAfter` to
      // `undefined`, i.e. "no usable hint", which is exactly what is done here by
      // not parsing. If the provider ever starts sending a real delta, that
      // helper is the thing to reach for — see the note on borrowing patterns
      // rather than the module from `connectors/`.
      return res.status === 429 ? RATE_LIMITED : null;
    }
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface ClaudeAccountQuotaReaderOptions {
  /** Test seam. Defaults to the macOS Keychain read. */
  tokenReader?: () => Promise<string | null>;
  /** Test seam. Defaults to the live provider GET. */
  fetcher?: (token: string) => Promise<unknown>;
  /** Test seam for the TTL clock. Epoch ms. */
  now?: () => number;
  /** How long a reading is reused, both outcomes. Defaults to 60s. */
  ttlMs?: number;
  /**
   * Ceiling on the rate-limit backoff window. Defaults to 8 × `ttlMs`, and is
   * floored at `ttlMs` so a misconfigured ceiling can only ever disable the
   * backoff, never shorten the base throttle into a polling storm.
   */
  maxThrottleMs?: number;
  /**
   * Optional observability sink. TRANSITIONS only, never per read — see
   * `QuotaReaderLogEvent` for the two subjects and why each is latched.
   *
   * Without it an UNREADABLE reading is undiagnosable from outside (a missing
   * credential, a provider outage and a rate-limited account all look the same),
   * and since #1032 a `five_hour` the provider sent in an unmappable shape is
   * indistinguishable from one it simply did not report.
   */
  log?: (event: QuotaReaderLogEvent) => void;
}

/**
 * The reader used when the surface is switched off. Exported so the disabled
 * branch and the test-app default are ONE definition rather than two identical
 * literals drifting apart (CLAUDE.md: export once, import everywhere).
 */
export const UNREADABLE_ACCOUNT_QUOTA_READER: ClaudeAccountQuotaReader = {
  read: async () => ({ value: null, unavailable: 'disabled' }),
};

/**
 * A reading and, when there ISN'T one, why (#825).
 *
 * The two travel together deliberately. An `unavailableReason()` getter read
 * separately from `read()` could pair a cached reading with a LATER sample's
 * cause — a number carrying a failure's explanation, which is precisely the
 * confusion this exists to remove. Returning the pair makes
 * `value !== null ⟺ unavailable === null` structural rather than a convention
 * every caller has to honour.
 *
 * A DISCRIMINATED UNION, not two independent nullable fields. Two fields would
 * let `{ value: aReading, unavailable: 'rate_limited' }` type-check — a number
 * carrying an explanation for its own absence — and equally let a failure be
 * reported with the explanation dropped. The union makes the iff a thing the
 * compiler checks at every construction site rather than a comment every future
 * author has to notice.
 */
export type AccountQuotaReading =
  | { value: ClaudeAccountQuota; unavailable: null }
  | { value: null; unavailable: AccountQuotaUnavailableReason };

export interface ClaudeAccountQuotaReader {
  /** The current reading plus its unavailability cause. Never throws. */
  read(): Promise<AccountQuotaReading>;
}

/**
 * One sample's result — the same shape a caller gets, because it IS what the
 * caller gets: a sample is stamped into the cache and returned unchanged.
 *
 * Rate-limiting is no longer carried as a separate flag alongside it: it is the
 * one failure that must widen the throttle window rather than only stamp the
 * cache, and `unavailable === 'rate_limited'` already says so exactly. A boolean
 * beside the reason would be a second encoding of one fact, free to disagree
 * with it.
 */
type SampleOutcome = AccountQuotaReading;

/**
 * One sample's result: the outcome the caller gets, PLUS what that sample
 * observed about the five-hour window.
 *
 * The two travel together rather than `sample()` stashing the window state in a
 * closure variable, so every piece of reader state still moves through
 * `applyOutcome` — one function holding every transition — and `report` keeps
 * running outside `sample()`'s catch-all, for the reason `report`'s own docblock
 * gives. It also fixes the ordering, since `rate_limit_cleared` and a window
 * event arising from the same sample are then emitted by the same function in a
 * defined order rather than one from inside the sample and one from after it.
 *
 * Only `outcome` is stamped into the cache, so the extra field never reaches
 * `read()`'s callers.
 *
 * `fiveHour` is non-null ONLY on the success path. That is the rule, not an
 * accident of construction: a sample that produced no reading observed nothing
 * about the window and must not move the latch — the same reasoning
 * `applyOutcome` already applies to the throttle window ("a transport error says
 * nothing either way").
 */
type Sampled = { outcome: SampleOutcome; fiveHour: WindowVisibility | null };

/**
 * A sample that produced no reading, so its five construction sites in
 * `sample()` state their cause and nothing else.
 */
const unread = (unavailable: AccountQuotaUnavailableReason): Sampled => ({
  outcome: { value: null, unavailable },
  fiveHour: null,
});

/**
 * Builds the reader. One per app instance so two apps in one process never
 * share a cache (matching how every other per-app service is scoped).
 */
export function createClaudeAccountQuotaReader(
  opts: ClaudeAccountQuotaReaderOptions = {},
): ClaudeAccountQuotaReader {
  const tokenReader = opts.tokenReader ?? readKeychainToken;
  const fetcher = opts.fetcher ?? fetchUsage;
  const now = opts.now ?? (() => Date.now());
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const maxThrottleMs = Math.max(ttlMs, opts.maxThrottleMs ?? ttlMs * DEFAULT_MAX_THROTTLE_FACTOR);
  const log = opts.log;

  let cachedAt: number | null = null;
  /**
   * The whole last sample — reading AND cause — stamped as ONE value, so a
   * cache hit can never hand out a reading from one sample with a cause from
   * another (#825). `null` means no sample has completed yet; that state is
   * represented rather than stood in for by a fabricated placeholder reason.
   */
  let cached: AccountQuotaReading | null = null;
  /**
   * The CURRENT throttle window. Equal to `ttlMs` normally; widened
   * geometrically while the provider is rate-limiting (#765).
   *
   * INVARIANT, and the whole reason this is safe: `cached?.value != null` implies
   * `throttleMs === ttlMs`. The window is raised only by a rate-limited sample,
   * every sample stamps `cached` with its own result (a rate-limited one being
   * `null`), and the window is lowered by every successful one. So a widened
   * window always coexists with an EMPTY cache and can therefore never be the
   * thing extending a reading's life beyond the minute the TTL is justified by.
   */
  let throttleMs = ttlMs;
  /**
   * Whether the provider is currently rate-limiting us, tracked EXPLICITLY
   * rather than inferred from `throttleMs !== ttlMs`. The inference is wrong
   * whenever the cap equals the TTL (a caller disabling the backoff): the window
   * never moves, so every sample would look like a fresh transition and the log
   * would repeat per read while the recovery line never fired at all.
   */
  let rateLimited = false;
  /**
   * What the last SUCCESSFUL sample saw of the five-hour window, latched so the
   * sink hears transitions rather than one line per read (#1032).
   *
   * Seeded `'present'`, NOT `null`. `null` would mean "no sample yet", and the
   * first healthy sample would then read as a transition into presence — a
   * `window_restored` for a drop that never happened, on every start of every
   * healthy host. The healthy shape is the assumed prior, so only a departure
   * from it is news; a host that never reports the window still gets exactly one
   * `window_dropped` at its first sample, which is the signal wanted.
   *
   * A cache HIT does not move this, because it never runs `sample()`. Correct
   * rather than incidental: this tracks what the PROVIDER last said, and a cache
   * hit is not the provider saying anything.
   */
  let fiveHourVisibility: WindowVisibility = 'present';
  /** De-dupes concurrent reads so a burst is one subprocess + one request. */
  let inFlight: Promise<AccountQuotaReading> | null = null;

  /**
   * BRANCH ORDER IS THE ATTRIBUTION (#825). Each `return` names the cause the
   * step it guards actually rules out, so reordering them would not just
   * reshuffle labels — a rate-limited sample reached after the `raw === null`
   * test would report `provider_error`, and the C3 evidence would say "studio
   * is broken" about a contended account. The value path is unchanged.
   */
  async function sample(): Promise<Sampled> {
    try {
      const token = await tokenReader();
      // Covers a host with no credential store at all, indistinguishably —
      // `readKeychainToken` returns null off darwin without looking.
      if (!token) return unread('no_credential');
      const raw = await fetcher(token);
      if (raw === RATE_LIMITED) return unread('rate_limited');
      // `fetchUsage` collapses every non-429 failure to null, so this is
      // "the call did not come back", distinct from the shape check below.
      // ONE ambiguity, accepted: a 200 whose body is the literal JSON `null`
      // parses to `null` too and is reported here as a transport failure rather
      // than as an unusable payload. Distinguishing it would mean a second
      // sentinel through `fetchUsage` for a body no real provider sends, and
      // both labels lead an operator to the same place — the provider.
      if (raw === null) return unread('provider_error');
      const value = buildQuota(raw);
      // The provider IS serving us and we cannot use what it said: a contract
      // break to chase, not a bucket to wait out.
      return value === null
        ? unread('unrecognized_payload')
        : {
            outcome: { value, unavailable: null },
            // Classified from the RAW payload, not from `value`: the distinction
            // #1032 wants is precisely the one `buildQuota` erased on its way to
            // the wire, so reading it back off the result is impossible by
            // construction. Safe to index — a `raw` that is not an object cannot
            // reach here, because `buildQuota` would have returned null.
            fiveHour: classifyWindow((raw as Record<string, unknown>).five_hour),
          };
    } catch {
      // Fail-safe: ANY unexpected error is UNREADABLE, never a raise (which
      // would 500 the guard's poll) and never a substituted value.
      return unread('reader_error');
    }
  }

  /**
   * Emits to the caller's sink, absorbing anything it throws.
   *
   * `applyOutcome` runs in the `.then` — OUTSIDE `sample()`'s catch-all — so
   * without this a throwing sink escapes into `inFlight` and breaks the `read()`
   * contract two ways at once: a reading that was successfully obtained is
   * discarded and reported as UNREADABLE (spending one of the guard's bounded
   * blind fires for a provider call that actually worked), and on the
   * rate-limited branch the throw lands BEFORE the window is widened, silently
   * disabling the very backoff this change exists to add. An observability sink
   * must never be able to alter the behaviour it observes.
   *
   * BOTH failure shapes are absorbed, because `log` being typed `=> void` does
   * not actually stop a caller passing an `async` sink: TypeScript permits a
   * value-returning function where `void` is expected, so `async () => { throw }`
   * type-checks fine and its rejection would sail straight past a synchronous
   * `catch` and become an unhandled rejection — which Node terminates the process
   * on by default. That is a strictly worse outcome than the throw this function
   * exists to swallow, so the returned value is checked for thenability and its
   * rejection attached to. The `typeof … === 'function'` probe is inside the
   * `try` deliberately: reading `.then` can itself throw on a hostile getter.
   */
  function report(event: QuotaReaderLogEvent): void {
    try {
      const returned: unknown = log?.(event);
      if (typeof (returned as PromiseLike<void> | undefined)?.then === 'function') {
        void (returned as PromiseLike<void>).then(undefined, () => {});
      }
    } catch {
      // Deliberately silent: the only sink available to complain to is the one
      // that just threw.
    }
  }

  /**
   * Folds a sample's outcome into the throttle window.
   *
   * Widened on a 429. Reset ONLY on a real success — NOT on any non-429 failure
   * — because the backoff exists to stop us keeping a bucket empty, and only
   * evidence that the provider is serving again is evidence it has refilled. A
   * transport error while limited says nothing either way, so it leaves the
   * window where it is rather than resetting it and resuming the polling that
   * caused the problem.
   *
   * One accepted cost of that rule: a host that is rate-limited and then loses
   * its credential entirely reports `rate_limited` and never reports
   * `rate_limit_cleared`, so the warn reads as a stale rate-limit long after the
   * real cause changed. Diagnostic only — every read in that state is UNREADABLE
   * either way, and the cap bounds the retry latency at `maxThrottleMs`.
   */
  function applyOutcome(sampled: Sampled): void {
    const { outcome } = sampled;
    if (outcome.unavailable === 'rate_limited') {
      const next = Math.min(throttleMs * 2, maxThrottleMs);
      // Report the window we ACTUALLY adopted, not `throttleMs * 2` — those
      // differ once the cap binds, and a log line that overstates the backoff is
      // worse than none when the whole point is diagnosing a blind guard.
      if (!rateLimited) {
        rateLimited = true;
        report({ event: 'rate_limited', throttleMs: next });
      }
      throttleMs = next;
      return;
    }
    if (outcome.value === null) return;
    if (rateLimited) {
      rateLimited = false;
      report({ event: 'rate_limit_cleared' });
    }
    throttleMs = ttlMs;
    // After the availability line, never before it: a sample that both ends a
    // rate-limit and restores the window should read in the order the operator
    // cares about, provider first.
    noteWindow(sampled.fiveHour);
  }

  /**
   * Folds a successful sample's window observation into the latch, reporting
   * only a change. `null` means the sample observed nothing (see `Sampled`).
   */
  function noteWindow(seen: WindowVisibility | null): void {
    if (seen === null || seen === fiveHourVisibility) return;
    fiveHourVisibility = seen;
    report(
      seen === 'present'
        ? { event: 'window_restored', window: 'five_hour' }
        : { event: 'window_dropped', window: 'five_hour', reason: seen },
    );
  }

  return {
    async read() {
      const at = now();
      // `at >= cachedAt` is load-bearing, not defensive noise. `now` is WALL
      // clock, not monotonic, so an NTP step-back, a VM suspend/resume or a
      // manual clock change makes `at - cachedAt` NEGATIVE — which is still
      // `< ttlMs`, so the cache would be served until wall time caught up.
      // That is unbounded staleness in the FAIL-OPEN direction (a low reading
      // outliving the window it was taken in), and it would falsify the "at
      // most one minute" bound this TTL is justified by. A backwards step now
      // simply misses the cache and re-samples.
      if (cached !== null && cachedAt !== null && at >= cachedAt && at - cachedAt < throttleMs) {
        return cached;
      }
      if (inFlight) return inFlight;
      inFlight = sample()
        .then((sampled) => {
          // Both outcomes stamp the cache: a failure is throttled just like a
          // success, but it REPLACES the previous value rather than letting it
          // survive — no last-good is ever served after a failed read. The
          // CAUSE is stamped in the same assignment as the value it explains,
          // which is what makes the pair a single sample rather than two facts
          // that can drift (#825).
          cachedAt = at;
          cached = sampled.outcome;
          applyOutcome(sampled);
          return sampled.outcome;
        })
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    },
  };
}
