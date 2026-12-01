import { z } from 'zod';
import { validateTriggerBindings } from '../engine/params.js';
import { addParamsReplaySafetyIssues } from './replay-safety.js';
import { RecurrenceSchema, RecurrenceWriteSchema } from './recurrence.js';
import { WindowConfigSchema, WindowConfigWriteSchema } from './window.js';
import { parseRunWindowTime } from '../triggers/run-window.js';
import { VersionBindingSchema } from './version-binding.js';
import type { ConnectionKind } from './connection.js';

export const TriggerModeSchema = z.enum([
  'manual',
  'schedule',
  'webhook',
  'event',
  'continuous',
  // #5 S9 — the STATEFUL tumbling-window trigger: each fixed-size window
  // `[start+k*size, start+(k+1)*size)` fires exactly once, when it closes.
  // Requires a `window` config (`assertWindowConsistent` on the write path).
  // NOTE adding a mode also needs the `triggers.mode` CHECK constraint widened
  // (a table-recreate migration — see 0019); the Drizzle enum alone is not the
  // runtime gate.
  'tumbling',
  // #1408 OR17 — the poll-based file-arrival trigger (ADF's storage events
  // trigger): fires once for each new or overwritten file under a folder of an
  // `fs`, `s3` or `azure_blob` connection. Requires a `storageEvent` config
  // (`assertStorageEventConsistent` on the write path). Migration 0059 widened
  // the CHECK for it.
  'storage_event',
]);
export type TriggerMode = z.infer<typeof TriggerModeSchema>;

/**
 * #1408 OR17 — the modes a trigger may be CREATED in, or switched to. Every
 * mode but `continuous`: nothing dispatches it, so a new one would never fire
 * on its own. The enum keeps it because stored rows and the DB CHECK carry it,
 * and an existing continuous trigger can still be edited and fired by hand.
 */
export const AUTHORABLE_TRIGGER_MODES: readonly TriggerMode[] = TriggerModeSchema.options.filter(
  (mode) => mode !== 'continuous',
);

/**
 * #1396 — what a form or a list CALLS each mode. The enum value stays the
 * identifier everywhere it is stored or sent; this is display only, and a
 * `Record` so a new mode cannot ship without a name.
 */
export const TRIGGER_MODE_LABELS: Record<TriggerMode, string> = {
  manual: 'Manual',
  schedule: 'Schedule',
  webhook: 'Webhook',
  event: 'Event',
  continuous: 'Continuous',
  tumbling: 'Tumbling window',
  storage_event: 'Storage event',
};

/**
 * #1413 OR22 — what each mode DOES, as `CONNECTION_KIND_DESCRIPTIONS` says for
 * connections. `continuous` is not dispatched, so its line says so rather than
 * claim a behaviour; the form offers it only to a trigger that already has it.
 */
export const TRIGGER_MODE_DESCRIPTIONS: Record<TriggerMode, string> = {
  manual: 'Runs only when someone fires it by hand, with Fire now on its row.',
  schedule: 'Runs on a recurring schedule, such as every hour or each weekday at 09:00.',
  webhook: 'Runs when another system posts a signed request to its webhook URL.',
  event: 'Runs when an event with its name is posted to the studio events endpoint.',
  continuous: 'Not built: it never runs on its own, and no new trigger can use it.',
  tumbling: 'Runs once for each fixed-size time window, when that window closes.',
  storage_event:
    'Runs once for each new or changed file in a folder, checked every so many seconds.',
};

export const ConcurrencyPolicySchema = z.enum(['queue', 'skip_if_running', 'parallel']);
export type ConcurrencyPolicy = z.infer<typeof ConcurrencyPolicySchema>;

/** #1396 — display names for the concurrency policies, as for the modes above. */
export const CONCURRENCY_POLICY_LABELS: Record<ConcurrencyPolicy, string> = {
  queue: 'Queue',
  skip_if_running: 'Skip if running',
  parallel: 'Parallel',
};

/**
 * STORED/READ shape — deliberately LENIENT (no cross-field refinement) so it
 * parses ANY historically-valid row. `max` is `positive().optional()`. The
 * cross-field rule (parallel⇒max, single-slot⇒no-max) is a WRITE concern
 * (`ConcurrencyWriteSchema`), NOT enforced here: tightening the stored-shape
 * schema would make a trigger row persisted under an older, looser schema throw
 * on READ (`getTrigger`/`listTriggers` parse via `TriggerSchema`) rather than
 * merely being defended against at fire-time. The launcher's fail-closed
 * fire-time guard is the runtime backstop for such a legacy/corrupted row.
 */
export const ConcurrencySchema = z.object({
  policy: ConcurrencyPolicySchema,
  /** The cap on simultaneous runs — only meaningful for `parallel`. */
  max: z.number().int().positive().optional(),
});
export type Concurrency = z.infer<typeof ConcurrencySchema>;

/**
 * WRITE-boundary shape — the stored shape PLUS the cross-field rule enforced on
 * every CREATE/UPDATE (via `NewTriggerSchema`): `parallel` REQUIRES a positive
 * `max` (an omitted cap would be an unbounded fan-out footgun) and
 * `queue`/`skip_if_running` FORBID `max` (both are implicitly single-slot, so a
 * `max` is meaningless and rejected rather than silently ignored). Shared so the
 * client can pre-validate the same way the server does.
 */
export const ConcurrencyWriteSchema = ConcurrencySchema.superRefine((c, ctx) => {
  if (c.policy === 'parallel' && c.max === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['max'],
      message: 'parallel concurrency requires a positive `max` (the cap on simultaneous runs)',
    });
  }
  if (c.policy !== 'parallel' && c.max !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['max'],
      message: `\`max\` is only valid for the 'parallel' policy, not '${c.policy}'`,
    });
  }
});

/**
 * `[{start,end,days?}]` in UTC, fail-CLOSED, wraps past midnight (e.g.
 * `start: "22:00", end: "02:00"`) — enforced by the engine, not this schema;
 * this schema only checks shape. `days` is ISO-ish 0=Sunday..6=Saturday.
 */
export const RunWindowSchema = z.object({
  start: z.string().min(1),
  end: z.string().min(1),
  days: z.array(z.number().int().min(0).max(6)).optional(),
});
export type RunWindow = z.infer<typeof RunWindowSchema>;

/**
 * #1090 U14c — the WRITE-boundary run-window shape: the stored shape PLUS the
 * rules that separate "a restriction" from "a trigger that can never fire".
 *
 * `isWithinRunWindows` is fail-CLOSED — a window it cannot read never admits a
 * run. That is the right polarity at fire time and SILENT at author time: the
 * stored schema's `z.string().min(1)` accepted `{start:'9am', end:'5pm'}`, so
 * the trigger persisted, sat enabled, reported healthy, and never fired, with
 * no error raised at write time, at fire time, or anywhere in the UI. Each rule
 * below refuses one shape with exactly that outcome:
 *
 *   - a bound `parseRunWindowTime` cannot read (the parser is SHARED with the
 *     evaluator, so the two cannot drift — see its docstring);
 *   - `start === end`, a zero-width window: `matchesWindow` asks
 *     `cur >= start && cur < end`, which no instant satisfies;
 *   - a PRESENT but empty `days`, which `days.includes(weekday)` never
 *     satisfies. Absent `days` (every day) stays the unrestricted case, so this
 *     refuses only the array that was authored and means nothing.
 *
 * The stored `RunWindowSchema` stays LENIENT for the same reason
 * `ConcurrencySchema` does: tightening the read shape would make a row
 * persisted before this gate THROW on `getTrigger`/`listTriggers` rather than
 * merely being refused at the next write.
 *
 * NOT refused here: an empty `runWindows` ARRAY. `run-window.ts` documents `[]`
 * as a deliberate fail-closed state ("windows configured, none of them"), so
 * refusing it would be an engine-semantics change wearing a validation hat.
 */
export const RunWindowWriteSchema = RunWindowSchema.superRefine((w, ctx) => {
  for (const bound of ['start', 'end'] as const) {
    if (parseRunWindowTime(w[bound]) === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        // Per-BOUND paths: a whole-object refinement would report both as the
        // window's, and the operator has two controls to choose between.
        path: [bound],
        message: `\`${bound}\` must be a 24-hour UTC time like "09:00" or "22:30" (got ${JSON.stringify(w[bound])}) — a bound the scheduler cannot read would silently stop this trigger ever firing`,
      });
    }
  }
  if (w.start === w.end) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['end'],
      // `end` is EXCLUSIVE and `parseRunWindowTime` rejects `24:00`, so the
      // natural "all day" authoring lands here; name the way out of it.
      message:
        '`start` and `end` are equal, so this window can never be open — for an all-day window use "00:00" to "23:59"',
    });
  }
  if (w.days !== undefined && w.days.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['days'],
      message:
        '`days` is present but empty, so no weekday satisfies it — select at least one day, or omit `days` for every day',
    });
  }
});

/** `{secretRef, ...}` — per-trigger webhook secret + whatever else a webhook
 * trigger needs (idempotency-key handling, replay-protection config); kept
 * open-ended with `secretRef` as the one required field. */
export const WebhookConfigSchema = z
  .object({
    secretRef: z.string().min(1),
  })
  .catchall(z.unknown());
export type WebhookConfig = z.infer<typeof WebhookConfigSchema>;

/**
 * #5 S8 — an `event`-mode trigger's SUBSCRIPTION: `name` is the named event
 * channel it fires on (an inbound `POST /api/events {name, …}` fans out to
 * every enabled event trigger subscribed to that name, owner-scoped). Kept
 * open-ended with a catchall — the `webhook` config precedent — so later
 * event-source breadth (filters, source selectors) can extend it without a
 * stored-shape break. No secret lives here: the events endpoint is first-party
 * authed (session/principal), unlike the public HMAC webhook endpoint.
 */
export const EventConfigSchema = z
  .object({
    name: z.string().min(1),
  })
  .catchall(z.unknown());
export type EventConfig = z.infer<typeof EventConfigSchema>;

/**
 * #1408 OR17 — the connection kinds a storage-event trigger can watch: the
 * three whose adapters list a folder through Get metadata's Child items.
 */
export const STORAGE_EVENT_CONNECTION_KINDS = [
  'fs',
  's3',
  'azure_blob',
] as const satisfies readonly ConnectionKind[];

/** The shortest and longest gap between two polls, in seconds. */
export const STORAGE_EVENT_POLL_SECONDS = { min: 10, max: 86_400, default: 60 } as const;

/**
 * #1408 OR17 — a `storage_event` trigger's WATCH: the folder on a connection,
 * the file names it matches and how often it looks. A new file, or a file whose
 * size or modified time changed, fires one run, with `${trigger.body}` set to
 * `{folderPath, fileName, path, size, lastModified}` (ADF's `triggerBody()`).
 * The first poll after the watch is set or changed takes a baseline and fires
 * nothing, so files already there do not start runs.
 *
 * `connectionId` is a DB id; the workspace form carries the connection's
 * `resourceId` instead, as it does for a node's connection.
 */
export const StorageEventConfigSchema = z.object({
  connectionId: z.string().min(1),
  /** The folder watched, as Get metadata's path on that connection. */
  folderPath: z.string().trim().min(1),
  /** A file-name wildcard (`*` and `?`); no folder separator. */
  fileName: z
    .string()
    .min(1)
    .refine((v) => !/[/\\]/.test(v), {
      message: 'a file-name wildcard cannot hold a folder separator',
    })
    .default('*'),
  /** Watch the folders below it too. */
  recursive: z.boolean().default(false),
  pollSeconds: z
    .number()
    .int()
    .min(STORAGE_EVENT_POLL_SECONDS.min)
    .max(STORAGE_EVENT_POLL_SECONDS.max)
    .default(STORAGE_EVENT_POLL_SECONDS.default),
});
export type StorageEventConfig = z.infer<typeof StorageEventConfigSchema>;

/**
 * STORED/READ param shape — the raw record, deliberately LENIENT (no binding
 * validation) so it parses any historically-valid row. Binding validation is a
 * WRITE concern (`TriggerParamsWriteSchema`), NOT enforced on read: tightening
 * the stored schema would make a trigger row persisted before the S12b gate
 * throw on `getTrigger`/`listTriggers` rather than merely being refused at the
 * write boundary (same reasoning as `ConcurrencySchema` above). At fire time,
 * an unresolvable stored binding fails SAFE (`resolveTriggerBindings` throws).
 */
export const TriggerParamsSchema = z.record(z.string(), z.unknown());

/**
 * WRITE-boundary param shape (#5 S12b): the stored record PLUS static validation
 * that every expression-valued binding parses AND references ONLY the
 * `${trigger.*}` root (the sole facts that exist at fire time). A
 * `${params.*}`/`${nodes.*}`/`${run.*}` binding is refused here so a trigger can
 * never be created/updated to bind a param to state that does not exist when it
 * fires. Reuses `validateTriggerBindings` (the shared checker) so the canvas /
 * any client and the server refuse identically. A ZodEffects FIELD on
 * `NewTriggerSchema` (like `ConcurrencyWriteSchema`), so the write object stays a
 * ZodObject and `.omit()`/`.partial()` keep working on the write path.
 */
export const TriggerParamsWriteSchema = TriggerParamsSchema.superRefine((params, ctx) => {
  // `windowFields: true` — the FIELD level is deliberately window-LENIENT
  // (#5 S11b): this ZodEffects cannot see the trigger's `mode`, so refusing
  // `${trigger.windowStart/End}` here would break a tumbling trigger's legal
  // bindings. The tumbling-only half is the route's cross-field assert
  // (`assertWindowBindingsConsistent`, against the effective post-write state)
  // + the import guard — both via the shared `windowBindingErrors`.
  for (const message of validateTriggerBindings(params, { windowFields: true })) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  }
  // #547 — refuse a LITERAL non-finite number in any param VALUE (e.g.
  // `{x: 1e999}` → `Infinity`): stored, later fed to a run, and lost to `null`
  // on the `run.started` `JSON.stringify`. The shared guard walks each param's
  // value tree; a `${...}` string binding is untouched (only numbers are
  // inspected), so this composes with the binding check above.
  addParamsReplaySafetyIssues(params, ctx);
});

/**
 * First-class trigger: binds ONE pipeline version + param values + firing
 * mode + concurrency policy. Many triggers can point at one pipeline
 * (version). "Assign" in the UI = create a trigger.
 */
export const TriggerSchema = z.object({
  id: z.string().min(1),
  /**
   * #3 G1 — stable cross-workspace identity (see `PipelineSchema.resourceId`
   * for the full contract): server-minted, never client-writable, unique per
   * owner, backfilled for pre-G1 rows by migration 0024.
   */
  resourceId: z.string().min(1),
  ownerId: z.string().min(1).nullable(),
  name: z.string().min(1),
  /**
   * Nullable: an "unbound" trigger transiently has no pipeline version bound
   * (freshly imported via `packages/server/src/portability` — a standalone
   * Trigger export always nulls this, since a foreign workspace's version id
   * is meaningless — or authored before its pipeline exists). Nothing in
   * P1-P3 reads this field to actually fire a run (no scheduler/executor
   * exists yet), so an unbound trigger is inert until the operator rebinds
   * it via `PATCH /api/triggers/:id`; a future scheduler (P4) must refuse to
   * fire a trigger with a null binding.
   */
  pipelineVersionId: z.string().min(1).nullable(),
  /**
   * #1483 — how a fire picks the version it runs (`VersionBindingSchema`):
   * `pin` runs `pipelineVersionId` itself; `latest`/`live` read it as the
   * pipeline's anchor and resolve at fire time. Read-defaulted to `pin`, the
   * meaning of every row and export written before the field existed
   * (migration 0052 backfills the column the same way).
   */
  versionBinding: VersionBindingSchema.default('pin'),
  params: TriggerParamsSchema,
  mode: TriggerModeSchema,
  /**
   * The compiled cron string the firing chain reads (`isSchedulable`,
   * `nextOccurrence`, the `isRefFresh` freshness compare). When
   * `recurrence` is set this is a DERIVED cache of it (the repo write path
   * recompiles it on every write, so the two can never diverge); when
   * `recurrence` is null it is the raw cron escape-hatch a power user authored.
   */
  schedule: z.string().min(1).nullable(),
  /**
   * #5 S5b-1 — the ADF-style structured recurrence (`{frequency, interval,
   * schedule?}`), the authoring representation the UI round-trips and re-edits.
   * Null for a raw-cron / non-schedule trigger. Read-lenient (stored shape);
   * write validation + the recurrence↔schedule derivation live on the write
   * path (`RecurrenceWriteSchema` + the repo). Bounds (start/end) are S5b-2
   * (#549); the `timeZone` is S5b-timeZone (#552).
   */
  recurrence: RecurrenceSchema.nullable(),
  webhook: WebhookConfigSchema.nullable(),
  /**
   * #5 S8 — the event-mode subscription (`{name}`); null for every non-event
   * trigger (and for a pre-S8 event-mode row, which is inert until configured
   * — see `assertEventConsistent` on the write path). Stored shape stays
   * required-nullable like `recurrence`: every persisted row carries the
   * column explicitly.
   */
  event: EventConfigSchema.nullable(),
  /**
   * #5 S9 — the tumbling-window geometry (`{frequency, interval, startTime,
   * endTime?}`); null for every non-tumbling trigger (and for a pre-S9 row).
   * Stored shape stays required-nullable like `recurrence`/`event`: every
   * persisted row carries the column explicitly.
   */
  window: WindowConfigSchema.nullable(),
  /**
   * #1408 OR17 — the storage-event watch; null for every other mode. Read-
   * defaulted to null, so a row or file written before the field existed
   * parses unchanged (no envelope upgrade needed).
   */
  storageEvent: StorageEventConfigSchema.nullable().default(null),
  concurrency: ConcurrencySchema,
  runWindows: z.array(RunWindowSchema).nullable(),
  enabled: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Trigger = z.infer<typeof TriggerSchema>;

// WRITE shape: strips server-set fields AND swaps in `ConcurrencyWriteSchema`,
// so every CREATE/UPDATE (routes, `createTrigger`, import) enforces the
// cross-field concurrency rule while the stored `TriggerSchema` stays lenient
// on read (see `ConcurrencySchema`).
export const NewTriggerSchema = TriggerSchema.omit({
  id: true,
  // Server-minted, like `id` — no write path (create OR patch) may supply it.
  resourceId: true,
  createdAt: true,
  updatedAt: true,
}).extend({
  concurrency: ConcurrencyWriteSchema,
  // #1090 U14c — the same read-lenient / write-strict split as `concurrency`
  // directly above: the stored `TriggerSchema.runWindows` keeps parsing any
  // historically-valid row, while every CREATE/UPDATE is refused a window that
  // could only ever fail closed. Required-nullable with NO default, so
  // `.partial()` gives the clean 3-state a PATCH needs (omitted = untouched,
  // `null` = clear, array = validated) without the `.default()` pitfall
  // documented on `recurrence` below.
  runWindows: z.array(RunWindowWriteSchema).nullable(),
  // Expression-valued param bindings are validated on the WRITE path only
  // (#5 S12b) — see `TriggerParamsWriteSchema`.
  params: TriggerParamsWriteSchema,
  // #5 S5b-1: recurrence's intra-object rules (interval=1, per-frequency field
  // validity) are enforced here as a FIELD-level effect so `NewTriggerSchema`
  // stays a ZodObject (`.omit`/`.partial` on the routes keep working). The
  // CROSS-field rules (recurrence⇒mode=schedule; schedule is derived, not
  // co-authored) can't see other fields from here — they live in the repo write
  // path + route (against the merged/effective row).
  //
  // `.nullable().optional()` — NOT `.default(null)` — is load-bearing for PATCH:
  // it gives a clean THREE-state field (verified empirically: `.default(null)`
  // is APPLIED by `.partial()`, so an unrelated PATCH would parse `recurrence:
  // null` and silently CLEAR an existing recurrence). Here: OMITTED → `undefined`
  // (untouched), explicit `null` → clear, object → set. A NEW authoring field, so
  // omission is backward-compatible for existing clients/payloads. The stored
  // `TriggerSchema.recurrence` stays required-nullable — every persisted row
  // carries the column explicitly.
  recurrence: RecurrenceWriteSchema.nullable().optional(),
  // #5 S8 — `event` follows `recurrence`'s `.nullable().optional()` (NOT
  // `.default(null)`) 3-state exactly, for the same verified reason: a
  // `.default()` IS applied by `.partial()`, so an unrelated PATCH would parse
  // `event: null` and silently CLEAR an existing subscription. OMITTED →
  // untouched, explicit `null` → clear, object → set; a NEW field, so omission
  // keeps every pre-S8 create payload valid. The stored `TriggerSchema.event`
  // stays required-nullable.
  event: EventConfigSchema.nullable().optional(),
  // #5 S9 — `window` follows the same verified `.nullable().optional()` (NOT
  // `.default(null)`) 3-state as `recurrence`/`event`: a `.default()` IS
  // applied by `.partial()`, so an unrelated PATCH would parse `window: null`
  // and silently CLEAR an existing config. OMITTED → untouched, explicit
  // `null` → clear, object → set (validated through the WRITE schema — the
  // endTime-after-startTime cross-field rule). A NEW field, so omission keeps
  // every pre-S9 create payload valid.
  window: WindowConfigWriteSchema.nullable().optional(),
  // #1408 OR17 — the same 3-state as `event`/`window`: omitted = untouched.
  storageEvent: StorageEventConfigSchema.nullable().optional(),
  // #1483 — OPTIONAL with no default, for the 3-state reason `recurrence`
  // documents: a `.default()` would be applied by `.partial()` and an unrelated
  // PATCH would silently re-pin a following trigger. Omitted on create = the
  // workspace default, which the route resolves (`defaultVersionBinding`); the
  // repo layer stores `pin` for any other caller that omits it.
  versionBinding: VersionBindingSchema.optional(),
});
// z.input, not z.infer/z.output — see the note on NewConnection in
// connection.ts for why every insert type in this package uses it.
export type NewTrigger = z.input<typeof NewTriggerSchema>;

/**
 * The API write body: `NewTriggerSchema` minus `ownerId`, which is stamped
 * server-side from the principal and never client-supplied.
 *
 * Lives HERE, shared, rather than once in the route and once in the web API
 * client. Both derived it independently from `NewTriggerSchema` and both
 * documented that they matched the other "EXACTLY" — a claim nothing enforced.
 * PATCH remains `.partial()` of this, applied at the route.
 */
export const TriggerWriteBodySchema = NewTriggerSchema.omit({ ownerId: true });
export type TriggerWriteBody = z.input<typeof TriggerWriteBodySchema>;

/**
 * #3 G6c-2 — the CREATE body only. A trigger always persists a CONCRETE
 * `pipelineVersionId` (#1 immutability; "unbound never fires"), so "bind to
 * active" is a creation-time CONVENIENCE that resolves ONCE server-side and
 * stores the resolved id — never a live-follow binding, never a stored "active"
 * indirection. The client supplies EXACTLY ONE of:
 *   - `pipelineVersionId` (a concrete id, or `null` for a deliberately unbound
 *     trigger — the pre-G6c-2 path, unchanged), or
 *   - `bindToActive: { pipelineId }` — resolve-once (git-mode → the `active`
 *     published version; DB-only → the latest immutable version).
 *
 * The XOR keys on PRESENCE, not truthiness: `pipelineVersionId: null` is a
 * legitimate explicit "unbound" and counts as supplied (the same null-vs-absent
 * distinction `NewTriggerSchema` documents on its `.default(null)` fields).
 * A client on the bind-to-active path must therefore OMIT the key entirely —
 * sending `pipelineVersionId: null` alongside `bindToActive` is the XOR
 * violation, not the unbound request it looks like.
 *
 * This is a SEPARATE schema from `TriggerWriteBodySchema` on purpose: PATCH
 * (`.partial()` of the latter) stays concrete-only — bind-to-active is a
 * creation act, and leaking `bindToActive`/optional-`pipelineVersionId` into
 * the PATCH shape would let a patch silently re-resolve a pinned binding.
 *
 * Shared because it carries a cross-field REFINEMENT. A response envelope can
 * reasonably be re-declared client-side; a rule about which combinations of
 * fields are legal cannot — a copy drifts silently, and the drift only shows up
 * as a 400 the client believed it had already ruled out.
 */
export const TriggerCreateBodySchema = TriggerWriteBodySchema.extend({
  pipelineVersionId: TriggerWriteBodySchema.shape.pipelineVersionId.optional(),
  bindToActive: z.object({ pipelineId: z.string().min(1) }).optional(),
}).superRefine((body, ctx) => {
  const hasConcrete = body.pipelineVersionId !== undefined;
  const hasBind = body.bindToActive !== undefined;
  if (hasConcrete && hasBind) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        'supply EITHER pipelineVersionId (a concrete binding, or null for unbound) OR ' +
        'bindToActive (resolve-once) — not both',
    });
  }
  if (!hasConcrete && !hasBind) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        'a trigger create must supply pipelineVersionId (a concrete binding, or ' +
        'null for unbound) or bindToActive (resolve-once)',
    });
  }
});
export type TriggerCreateBody = z.input<typeof TriggerCreateBodySchema>;

/**
 * `webhook.secretRef` with `secretRef` stripped — mirrors
 * `WebhookConfigSchema` with its one required field relaxed to optional and
 * then stripped — same shape a client should see as `ConnectionPublicSchema`
 * gives for a connection's `secretRef`. NOTE: plain `.omit({ secretRef: true })`
 * does NOT work here —
 * a `.catchall(z.unknown())` re-admits any key not in the declared shape
 * (that's the whole point of a catchall: pass unknown keys through), so an
 * omitted-from-the-shape `secretRef` still round-trips as an
 * unrecognized/catchall key. A `.transform()` that deletes the key from the
 * parsed output is the only way to actually drop it.
 *
 * IDEMPOTENT by design: `secretRef` is OPTIONAL on the INPUT here (unlike the
 * stored `WebhookConfigSchema`, where it is required). This projection must
 * accept BOTH a full stored config (server-side `toPublic`, secretRef present
 * → stripped) AND an already-public config that has no `secretRef` (a client
 * re-parsing a `TriggerPublic` response through the same shared schema — the
 * web API client does exactly this). If `secretRef` were required here, that
 * second parse would throw `expected string, received undefined`, breaking
 * every list/edit of a webhook trigger once its secret has been provisioned.
 */
export const WebhookPublicConfigSchema = WebhookConfigSchema.extend({
  // Derived from `WebhookConfigSchema` (single source of truth) rather than
  // re-declaring the shape: any future required field added to the stored
  // config is inherited here automatically, and `secretRef`'s own
  // `.min(1)` structural check is preserved (an empty secretRef is still
  // rejected). The ONLY relaxation is making `secretRef` OPTIONAL for the
  // idempotent re-parse case documented above. `.extend()` on a `.catchall`
  // object keeps the catchall, so unknown keys still pass through.
  secretRef: z.string().min(1).optional(),
}).transform((webhook) => {
  const { secretRef, ...rest } = webhook;
  void secretRef;
  return rest;
});
export type WebhookPublicConfig = z.infer<typeof WebhookPublicConfigSchema>;

/**
 * Client-facing projection with `webhook.secretRef` stripped, so a trigger
 * response never reveals which secret record backs its webhook. It's an
 * opaque ref rather than secret material, but this keeps the hardening
 * symmetric with `ConnectionPublicSchema` (defense-in-depth, not because the
 * ref alone is exploitable).
 */
export const TriggerPublicSchema = TriggerSchema.extend({
  webhook: WebhookPublicConfigSchema.nullable(),
});
export type TriggerPublic = z.infer<typeof TriggerPublicSchema>;

/**
 * #1476 — when a trigger is next due, read from its armed alarm
 * (`GET /api/triggers/next-fires`). `source` says what the time IS:
 * `schedule` is the next scheduled tick, `window` is when the next tumbling
 * window closes. Neither is a promise that a run starts then — a run window,
 * a concurrency cap or an archived pipeline can still hold or skip it, so the
 * UI words it as "scheduled", never "next run". A trigger with nothing armed
 * (disabled, unbound, a finished schedule, a non-scheduling mode) is absent.
 */
export const TriggerNextFireSchema = z.object({
  triggerId: z.string().min(1),
  at: z.number().int().nonnegative(),
  source: z.enum(['schedule', 'window']),
});
export type TriggerNextFire = z.infer<typeof TriggerNextFireSchema>;
export const TriggerNextFireListSchema = z.array(TriggerNextFireSchema);
