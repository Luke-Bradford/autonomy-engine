import { z } from 'zod';
import type { TriggerMode } from './trigger.js';

/**
 * #1484 OR35 M1 — HOW a trigger fired, stamped at fire time by the caller that
 * fired it (`FireContext.fireKind`). The trigger's own `mode` cannot say this:
 * Fire now on a schedule trigger is a manual fire of that schedule, and a
 * deleted trigger leaves the run with no mode to read at all.
 *
 * Every member is a `TriggerMode` (the `satisfies` below; a type-only import, so
 * no runtime cycle with `trigger.ts`). `continuous` is absent because nothing
 * dispatches it yet.
 */
export const TRIGGER_FIRE_KINDS = [
  'manual',
  'schedule',
  'tumbling',
  'webhook',
  'event',
  'storage_event',
] as const satisfies readonly TriggerMode[];
export const TriggerFireKindSchema = z.enum(TRIGGER_FIRE_KINDS);
export type TriggerFireKind = z.infer<typeof TriggerFireKindSchema>;

/**
 * The run's fire-time TRIGGER context (#5 S12), folded from the durable
 * `run.triggerContext` seed event and read by `${trigger.<field>}`.
 *
 * `triggerId` is the firing trigger — always present, because a context EXISTS
 * only for a trigger-launched run; a run with no trigger (a child `call_pipeline`
 * run, or a pre-S12 log) has `RunState.triggerContext === null` entirely, not a
 * context with a null id. `scheduledTime` is the INTENDED scheduled occurrence
 * (ISO-8601 UTC) for a `schedule` fire — the row's `dueAt`, never the
 * possibly-late actual delivery — and `null` for a manual/webhook/event fire.
 * `body` is the fire payload (webhook/event/run-now); `unknown` so it stays
 * deep-addressable as `json` and carries no static shape.
 *
 * Deliberately NOT `.datetime()` on `scheduledTime` — a durable field with a
 * format enum is a back-compat trap (same reasoning as `run.started.startedAt`).
 *
 * Lives in `schemas/` (not `engine/`) because it is a persisted DOMAIN shape:
 * the engine folds it into `RunState`, AND (#5 S6a) a durably `queued` run row
 * carries it in a `trigger_context` column so a fire held in the admission queue
 * still seeds `${trigger.scheduledTime}` with the occurrence that fired it when
 * it is finally admitted. Keeping the SSOT here lets `schemas/run.ts` reference
 * it without inverting the `schemas → engine` layering (engine depends on
 * schemas, never the reverse).
 */
export const TriggerContextSchema = z.object({
  triggerId: z.string(),
  scheduledTime: z.string().nullable(),
  body: z.unknown(),
  /**
   * #5 S10 — the tumbling-window CONFIG EPOCH the fire was made under (the
   * `windowConfigEpoch` hash), persisted so `findUnlinkedRunForWindow` (the
   * crash-heal run↔window join) can be epoch-scoped: without it, an UNLINKED
   * old-epoch run at an epoch-shared boundary instant could satisfy a
   * backfilled window's heal and mislink (S9's temporal argument only covered
   * forward-only arming). OPTIONAL and absent for every non-window fire and
   * every pre-S10 row. INTERNAL linkage fact only — deliberately NOT in the
   * closed `${trigger.*}` field set (`TRIGGER_FIELDS`); the user-facing
   * surface is `windowStart`/`windowEnd` below (#5 S11b).
   */
  windowEpoch: z.string().optional(),
  /**
   * #5 S11b — the fired window's bounds `[windowStart, windowEnd)` (ISO-8601
   * UTC), the USER-FACING `${trigger.windowStart/End}` facts. Frozen by the
   * tumbling materialize path at fire time; OPTIONAL and absent for every
   * non-window fire and every pre-S11b row — never manufactured on read (the
   * `windowEpoch`/`origin` discipline: an absent fact stays absent).
   *
   * CONTEXT-SCOPED at save: only a TUMBLING trigger's param bindings may
   * reference them (`TRIGGER_WINDOW_FIELDS` + `windowFields` scan scope — the
   * ADF `@trigger().outputs.windowStartTime` parameter-mapping idiom); a node
   * config or a non-tumbling binding is refused at the write boundary. Window
   * facts reach a pipeline as declared PARAMS via bindings — the durable
   * `run.triggerContext` EVENT (and so `RunState.triggerContext`/`buildCtx`)
   * deliberately does NOT carry them: like `windowEpoch`, they are
   * launcher-context/run-ROW facts only.
   */
  windowStart: z.string().optional(),
  windowEnd: z.string().optional(),
  /**
   * #1484 OR35 M1 — how this fire happened (`TRIGGER_FIRE_KINDS`). OPTIONAL and
   * absent on every row written before it existed; never manufactured on read.
   * `RUN_TRIGGERED_BY_SQL` (server) falls back to the best surviving evidence
   * for those rows. A run-ROW fact like `windowEpoch`: the `run.triggerContext`
   * event names its fields explicitly and does not carry it, so it is not in
   * the `${trigger.*}` field set either.
   */
  fireKind: TriggerFireKindSchema.optional(),
});
export type TriggerContext = z.infer<typeof TriggerContextSchema>;
