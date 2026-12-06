import { z } from 'zod';
import { DURATION_UNIT, optionTitles, presented } from './field-presentation.js';
import { CATALOG_VERSION } from './version.js';
import { InlineDatasetKindSchema } from './dataset.js';
import { VersionBindingSchema } from './version-binding.js';
import { paginatedResponseSchema } from './pagination.js';

/**
 * The value-type vocabulary shared by declared pipeline `params` and
 * `outputs` (typed params/outputs — validated at edit time + run start,
 * unknown keys refused, per the target architecture's mined param-language
 * semantics).
 */
// `secret` names a param whose value is a credential LABEL, never substituted:
// the `${}` engine STRIPS secret params from every substitution context and
// `validateRefs` refuses a `${params.<secret>}` ref anywhere. Its value resolves
// only executor-side at the env sink (see `engine/params.ts`).
export const ParamTypeSchema = z.enum(['string', 'number', 'boolean', 'json', 'secret']);
export type ParamType = z.infer<typeof ParamTypeSchema>;

/**
 * #844 GL1 — a workspace global parameter's type: the param types minus
 * `secret`. Derived, not restated, so a new param type is a global type too
 * unless excluded here. There are no "secure globals" (global-params spec
 * GL-D5): a credential is a named secret, addressed as `{ "$secret": "<name>" }`.
 * Homed beside `ParamTypeSchema` rather than in `global-param.ts` so the
 * engine can type a global (GL3) without importing a module that imports it.
 * The same derivation as `OutputTypeSchema` below, kept separate on purpose: an
 * output type added later (a produced value) is not thereby a type an operator
 * can store as a global.
 */
export const GlobalParamTypeSchema = ParamTypeSchema.exclude(['secret']);
export type GlobalParamType = z.infer<typeof GlobalParamTypeSchema>;

export const ParamSchema = z.object({
  name: z.string().min(1),
  type: ParamTypeSchema,
  required: z.boolean(),
  /**
   * The value a run resolves when the caller supplies no override.
   *
   * Precedence is **override > default > required-throw** (`resolveRunParams`),
   * which this comment used to deny — it said the field was "only meaningful
   * when `required` is false". It is not: the resolver reads
   * `hasOwnProperty(p, 'default')` BEFORE it reads `p.required`, so a required
   * param carrying a default resolves from that default and is never asked for
   * a value. The RUNTIME is authoritative and the comment was wrong (#843).
   *
   * That combination is legal and runs fine, so the write gate does NOT refuse
   * it — barring the exit on a working doc buys nothing. The canvas says it
   * plainly instead ("this stored default already satisfies it"), and the
   * `Required` toggle drops the default rather than leaving one that silently
   * satisfies the demand it just made.
   *
   * A default that `coerce` would REJECT is a different matter and IS refused
   * at write (`paramDefaultDefect`, #843) — that run is guaranteed to fail.
   *
   * A default is a LITERAL, decided in #844: nothing substitutes it, so a
   * `${...}` inside one reaches the run as text (and `$${` is not unescaped
   * either). Interpolating defaults would need a pre-run evaluation phase with
   * its own scope and ordering (a default reading another param), and a computed
   * value already has two channels: a trigger binding and a run override. The
   * params editor notes a `${` in a default rather than refusing it.
   */
  default: z.unknown().optional(),
  description: z.string().optional(),
});
export type Param = z.infer<typeof ParamSchema>;

// Outputs get their OWN type vocabulary: every `ParamType` EXCEPT `secret`. An
// output flows raw into `ctx.nodeOutputs` and on into downstream `${}`
// substitution — unlike params, outputs are never stripped — so a
// secret-typed output would be a live credential-leak channel. `secret` names
// a param-only concept (a credential LABEL); it is nonsensical as a produced
// value.
export const OutputTypeSchema = ParamTypeSchema.exclude(['secret']);
export type OutputType = z.infer<typeof OutputTypeSchema>;

export const OutputSchema = z.object({
  name: z.string().min(1),
  type: OutputTypeSchema,
  description: z.string().optional(),
  // #594 — an OPTIONAL declared output MAY be produced as a present `null` (or
  // omitted by the executor and normalized to present-null by `storeOutputs`)
  // instead of a required present-non-null value. ABSENT = required, which is
  // load-bearing: every pre-#594 lowered row AND every non-structured node keeps
  // the all-required floor, so the immutable-version fold is unchanged (no old
  // logged `node.succeeded` re-folds differently). Today only #2 structured
  // `llm_call` lowering (`lowerOutputSchema`) sets it — from an EXPLICIT partial
  // `required` list that omits the property. Since `OutputSchema` is the ONE
  // shared output contract, a hand-authored node MAY set it too; `validateOutputs`
  // / `storeOutputs` / `checkInboundOutputs` honour it uniformly (present-null).
  optional: z.boolean().optional(),
});
export type Output = z.infer<typeof OutputSchema>;

/**
 * #1483 — a PIPELINE-level output: an `Output` plus the `${}` expression that
 * gives it a value. The reducer evaluates `value` against the run's final state
 * when the run finishes and records it on `run.finished.outputs`; an Execute
 * Pipeline call reads it as `${nodes.<call>.output.outputs.<name>}`. Absent
 * `value` = declared only, as every output authored before #1483 is.
 *
 * Its own schema so a NODE output (`config.outputs`) cannot carry a `value`:
 * a node's outputs come from its activity, never from an expression.
 */
export const PipelineOutputSchema = OutputSchema.extend({
  value: z.string().optional(),
});
export type PipelineOutput = z.infer<typeof PipelineOutputSchema>;

/**
 * #844 V1 — a pipeline VARIABLE's type (spec
 * `2026-09-27-foundation-pipeline-variables.md` V-D1). Its OWN vocabulary, not
 * `ParamTypeSchema`: no `json` (an `array` is the one structured type a variable
 * needs, and its elements are untyped JSON values), and no `secret`, because a
 * variable's value is written to the run log in clear and a secret would have
 * nowhere safe to live. The names deliberately coincide with the `SigType`s
 * `matchesSig` checks, so the strict default rule reads the type directly.
 */
export const VariableTypeSchema = z.enum(['string', 'number', 'boolean', 'array']);
export type VariableType = z.infer<typeof VariableTypeSchema>;

/**
 * A declared pipeline variable. `default` is REQUIRED by the save gate
 * (`validateDoc`), checked strictly against `type` with no coercion, and is a
 * literal that is never substituted (as param defaults are, #844 item 3). It is
 * `z.unknown()` here, so a missing one reaches the gate as `undefined` and is
 * reported there, in the same list as every other doc defect, rather than as a
 * bare schema error.
 */
export const VariableDefSchema = z.object({
  name: z.string().min(1),
  type: VariableTypeSchema,
  default: z.unknown(),
  description: z.string().optional(),
});
export type VariableDef = z.infer<typeof VariableDefSchema>;

/**
 * What a NODE-level output name may be (`Node.config.outputs`, #1 F13a).
 *
 * `refRoot` (`engine/params.ts`) addresses `${nodes.<id>.output.<name>}` by
 * splitting on `.` and taking a SINGLE segment as the name — so an output named
 * `a.b` is unaddressable as itself: it silently aliases output `a` plus deep
 * field `b` (#6 E7). Constraining the name to an identifier keeps "declarable"
 * and "referenceable" the same set.
 *
 * Deliberately NOT applied to `OutputSchema` itself: that schema is shared with
 * PIPELINE-level `outputs`, which are not `${}`-addressable and are parsed on
 * the READ path (see `PipelineVersionSchema`) — tightening it there would brick
 * stored rows for a rule that does not apply to them.
 *
 * Not exported: `NodeOutputsSchema` is the seam every consumer should use, so
 * the rule has one enforcement point rather than a regex others can re-apply
 * inconsistently.
 */
const NODE_OUTPUT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Whether `name` is addressable as a `${nodes.<id>.output.<name>}` reference —
 * i.e. a single identifier segment (`NODE_OUTPUT_NAME_RE`). `NodeOutputsSchema`
 * below is the primary enforcer, but this predicate is EXPORTED for one other
 * legitimate consumer: #2 L4a's `outputSchema` subset validator
 * (`catalog/llm-config.ts`), which must apply the SAME rule to a structured
 * schema's top-level PROPERTY names — those names lower into `config.outputs`, so
 * an unaddressable property (`my-field`) would derive an unaddressable output and
 * be rejected downstream by `NodeOutputsSchema` with a confusing `config.outputs`
 * error the author never wrote. Enforcing it at the schema door instead keeps
 * "declarable" and "referenceable" the same set at BOTH producers, from one
 * predicate (the SSOT reason `refuseDuplicateNames` was extracted for #458). The
 * regex itself stays unexported so the rule has exactly one spelling.
 *
 * A third consumer reads it ADVISORILY, for pipeline PARAM names (#844):
 * `availableRefs` never offers a `${params.<name>}` that fails it, and the params
 * editor notes such a name on its row. Params are NOT refused at write for it —
 * some non-identifiers resolve (`${params.my name}` does), and stored versions
 * may hold them — so for params this is the set the picker can offer safely,
 * not the set the save gate accepts.
 *
 * A fourth applies it as a HARD rule: pipeline VARIABLE names (#844 V1,
 * `validateDoc`). A variable exists only to be read as `${vars.<name>}`, and no
 * stored version predates the rule, so an unaddressable one is refused at save.
 */
export function isAddressableOutputName(name: string): boolean {
  return NODE_OUTPUT_NAME_RE.test(name);
}

/**
 * A `superRefine` body that refuses duplicate `name`s in a list of named
 * declarations. A duplicate NAME is state corruption, not a style nit: every
 * consumer indexes these lists by name and so silently COLLAPSES a duplicate
 * last-wins — `resolveRunParams`'s `byName` map (`engine/params.ts`), the
 * `declared` maps in `validateDoc`/`validateRefs`, and `storeOutputs`'s
 * `Object.fromEntries` (`engine/reduce.ts`). So `${params.x}` with two `x`s
 * resolves to whichever is LAST, and a doc reorder (a canvas save, a git
 * round-trip) can change what a pipeline MEANS with no diff to its logic.
 *
 * Extracted so node-level `config.outputs` (#1 F13a) and pipeline-level
 * `params`/`outputs` (#458) enforce ONE rule, worded consistently, from one
 * place. `label`/`scope` shape the message (e.g. `'output'`/`'within a node'`);
 * the emitted issue `path` is `[i, 'name']` so callers can prefix their own
 * field name. Applied on the WRITE path only — see `NewPipelineVersionSchema`.
 */
function refuseDuplicateNames(label: string, scope: string) {
  return (items: readonly { name: string }[], ctx: z.RefinementCtx): void => {
    const seen = new Set<string>();
    for (const [i, item] of items.entries()) {
      if (seen.has(item.name)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'name'],
          message: `duplicate ${label} name '${item.name}' (${label} names must be unique ${scope})`,
        });
      }
      seen.add(item.name);
    }
  };
}

/**
 * A node's `config.outputs` declaration — the SSOT for what a VALID contract
 * looks like, used by BOTH the write-path schema (`StrictNodeSchema` below,
 * which refuses a corrupt one at save) and the run-time reader
 * (`engine/outputs.ts` `outputContract`, which fails the node on a corrupt one).
 * One schema so the two can never disagree about what "valid" means.
 */
const refuseDuplicateNodeOutputNames = refuseDuplicateNames('output', 'within a node');
const NodeOutputsSchema = z.array(OutputSchema).superRefine((outputs, ctx) => {
  for (const [i, o] of outputs.entries()) {
    if (!isAddressableOutputName(o.name)) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'name'],
        message:
          `output name '${o.name}' is not addressable: a \${nodes.<id>.output.<name>} ` +
          'reference takes a single identifier segment',
      });
    }
  }
  // Duplicate NAMES silently collapse last-wins in `storeOutputs`'s
  // Object.fromEntries — same rule as pipeline-level params/outputs (#458).
  refuseDuplicateNodeOutputNames(outputs, ctx);
});

/**
 * A node's `config.outputs` FIELD — `NodeOutputsSchema` plus the rule that the
 * field may be absent (`undefined` = "no contract", legal by design).
 *
 * This is the schema BOTH readers parse: `StrictNodeSchema` below (write path)
 * and `engine/outputs.ts` `outputContract` (run time). Putting the
 * absent-is-legal rule IN the schema — rather than each caller special-casing
 * `undefined` before parsing — is what keeps it a single fact. The two live in
 * different layers (`engine/` imports `schemas/`, never the reverse), so
 * without this they would be two copies of one rule that must change in
 * lockstep — the drift `engine/outputs.ts`'s SSOT rule exists to prevent.
 */
export const NodeOutputsFieldSchema = NodeOutputsSchema.optional();

export const PositionSchema = z.object({
  x: z.number(),
  y: z.number(),
});
export type Position = z.infer<typeof PositionSchema>;

/**
 * The `call_pipeline` config on a Node (P2c). A node carrying a `call` is a call
 * node: the engine emits `startChild` (a deterministic child run id) and holds
 * the node `waiting` until a `call.returned` event — or, when `wait` is `false`,
 * until `call.detached`. `pipelineVersionId` may be a
 * literal id or a `${}` param/output ref resolved at dispatch time. A FAILED
 * child still returns projected `outputs` (the findings loop).
 */
export const CallConfigSchema = z.object({
  pipelineVersionId: z.string().min(1),
  /** Param overrides passed to the child run (an empty object when none). */
  params: z.record(z.string(), z.unknown()),
  /**
   * #796 item 2 — absent or `true`: WAIT for the child and take its outcome and
   * outputs (the P2c behaviour, and so every version authored before this field
   * was read). `false`: DETACH — the node succeeds once the child run exists and
   * has been started, with no outputs, and the child's outcome never reaches the
   * parent. Read it through `callDetaches`, never `!call.wait`, which would read
   * an absent flag as a detach.
   */
  wait: z.boolean().optional(),
  /**
   * #1483 — how the call picks the child version (`VersionBindingSchema`).
   * ABSENT means `pin`, which is every call authored before this field, so no
   * stored version changes behaviour. Under `latest`/`live` the resolved
   * `pipelineVersionId` is the pipeline's anchor, and the child-run seam
   * resolves the version to run when it spawns the child (`run/child.ts`).
   */
  binding: VersionBindingSchema.optional(),
});
export type CallConfig = z.infer<typeof CallConfigSchema>;

/** #796 item 2 — does this call node fire and forget? Absent means WAIT. */
export function callDetaches(call: CallConfig): boolean {
  return call.wait === false;
}

/**
 * Per-activity execution policy (spec #1 D4). Every knob is optional: an absent
 * `policy` means "no policy", which is legal and is the default for every node
 * authored to date.
 *
 * **This field is INERT as of F2a — it is a declared, validated, persisted knob
 * that NOTHING reads yet.** Each consumer is a named, sequenced ticket, not an
 * open question: `retry`/`retryIntervalSeconds` → F2b (reducer retry-eligibility,
 * keyed off F0's failure `kind`) + F2c (driver durable scheduling via S1's
 * `scheduled_wakeups` outbox); `timeoutSeconds` → F3. This mirrors F9a, which
 * shipped `ActivityDefinition.kind` as honest metadata with a ZERO production
 * delta rather than guessing its consumer's shape. (All three consumers have
 * since shipped — F2b/F2c, and F3 with #1600 C0a — so no knob here is inert.)
 *
 * `secureInput`/`secureOutput` — which spec #1 D4 lists in this object — were
 * held back by F2a and shipped with **F4**, together with the emit-time
 * redaction that makes them true (`engine/secure.ts`). The ordering was the
 * point: a `secureOutput: true` accepted but not honoured is a fail-open — the
 * operator marks an output secret and it is still written to the event log in
 * plaintext — whereas an absent field fails loudly at save.
 */

/**
 * The ceiling (whole seconds) on a retry delay — spec #1 D4 verbatim (max of the
 * 30–86400 range). The SSOT for that bound: the policy `retryIntervalSeconds`
 * schema below caps here, and so does #2 L7's provider `Retry-After` hint (its
 * `MAX_RETRY_AFTER_SECONDS` and the `node.failed`/`scheduleRetry` schema caps all
 * import this) — a provider hint feeds the SAME retry-alarm `dueAt` an author
 * interval does, so both must be bounded by ONE value, not three copies of the
 * literal that could drift ("export once, import everywhere").
 */
export const MAX_RETRY_INTERVAL_SECONDS = 86400;

export const NodePolicySchema = z.object({
  /**
   * Wall-clock budget for one attempt. F3 terminalizes an over-budget attempt
   * via `node.failed{kind:'transient', code:'timeout'}` so retry policy then
   * applies uniformly and boot-recovery can tell timed-out from crashed
   * (`kind:'permanent'` where the adapter reports work may already be applied,
   * #1804).
   *
   * Named `timeoutSeconds`, not the spec's bare `timeout`, so this object never
   * mixes units with the spec-verbatim `retryIntervalSeconds`.
   *
   * Unbounded above 0 HERE, on purpose: spec #1 D4 bounds only
   * `retryIntervalSeconds`, and the real semantic ceiling is F3's to set from
   * enforcement experience. A read-path range can only ever be WIDENED (see
   * `NodeSchema.policy`), so inventing one here would be a guess F3 could not
   * take back. The fat-finger guard lives on the WRITE path instead
   * (`StrictNodePolicySchema`), where a bound can move freely in either
   * direction without making a stored row unreadable.
   *
   * ENFORCED since #1600 C0a (#1 F3), by the executor
   * (`server/src/run/timeout.ts`). It bounds ONE ATTEMPT, from the moment its
   * adapter starts, and each retry gets a fresh budget (ADF's per-attempt
   * timeout). Expiry aborts the attempt's signal and ends it
   * `node.failed{kind:'transient', code:'timeout'}`, so retry applies — or
   * `kind:'permanent'` when the adapter reports that a retry would repeat work
   * already in the store (`partialWritePossible`, #1804).
   * Enforcement is cooperative: an adapter that cannot stop mid-call (a
   * synchronous SQLite statement, one long Postgres batch) overruns it.
   * Execution activities only — `validateDoc` refuses it elsewhere.
   *
   * A connection-level `config.timeoutMs` still bounds a single HTTP/LLM
   * exchange (`connectors/http.ts`, `connectors/llm-shared.ts`). Both apply and
   * the smaller wins; the exchange's own timeout surfaces as a plain connector
   * `transient` with no `timeout` code.
   */
  timeoutSeconds: z.number().int().positive().optional(),
  /**
   * Max RETRIES after the first attempt (so `retry: 2` = up to 3 attempts).
   * `0` is meaningful and is NOT the same fact as absent: `0` is the operator
   * explicitly pinning "never retry this node", absent is "policy says nothing".
   * F2b must preserve that difference once a catalog/global default exists.
   */
  retry: z.number().int().min(0).optional(),
  /**
   * Delay between attempts. Bounds are spec #1 D4 verbatim (30–86400). F2c
   * stores the computed next-attempt time as `scheduled_wakeups.dueAt` — a
   * STORED fact, never recomputed at fold time (spec #5's spike block: the
   * reducer stays clock-free and replay-stable).
   *
   * Absent means "policy says nothing", and F2c resolves that to
   * `DEFAULT_RETRY_INTERVAL_SECONDS` below.
   */
  retryIntervalSeconds: z.number().int().min(30).max(MAX_RETRY_INTERVAL_SECONDS).optional(),
  /**
   * #1 F4 (D8) — this node's resolved input must never be persisted. This
   * withholds the input's own records, `node.dispatched.input` and `.params`
   * (#890, which `secureOutput` withholds too), and the places input ECHOES
   * into the log: an adapter's failure text and warning reason. Refused at save where the input
   * IS durable (a `call_pipeline`'s child params) or is echoed by an output (an
   * llm transcript without `secureOutput`) — see `validateDoc`.
   */
  secureInput: z.boolean().optional(),
  /**
   * #1 F4 (D8) — this node's outputs are redacted at EMIT time: every value is
   * replaced by a marker before the event reaches `run_events` —
   * `SECURE_REDACTED`, or `SECURE_REDACTED_INVALID` when it did not match its
   * declared type, so the reducer's contract check still fails it — and the
   * plaintext is never persisted, streamed or copied by a rerun (RS5). Because
   * the log holds only the marker, nothing downstream may read the value —
   * `validateRefs` refuses `${nodes.<id>.output…}` for such a node (resolved
   * question 2, the MVP half; an opaque secret handle is the later TARGET).
   */
  secureOutput: z.boolean().optional(),
});
export type NodePolicy = z.infer<typeof NodePolicySchema>;

/**
 * F2c — the delay used when a node sets `retry` but no `retryIntervalSeconds`.
 *
 * Neither spec #1 D4 nor the joint F1b/F2b spec states a default, and the two
 * knobs are independent optionals, so `{retry: 2}` with no interval is a legal
 * doc that needs an answer. `30` is the schema's own floor immediately above —
 * declared HERE, next to that `.min(30)`, precisely so the default and the floor
 * cannot drift into a default the schema itself would reject.
 *
 * It is also the conservative direction: the only other obvious reading of
 * "unspecified" is "retry immediately", which turns a transient failure into a
 * hot retry loop against a provider that is already throttling us.
 *
 * This is a v1 FALLBACK, not a policy decision: **F13b** (catalog defaults /
 * overrides) is where an activity gets to say "my sensible retry interval is
 * N". When it lands, this is the value it overrides — and, per `retry`'s note
 * above, absent must then resolve to F13b's default while an explicit value
 * still wins.
 */
export const DEFAULT_RETRY_INTERVAL_SECONDS = 30;

/**
 * `NodePolicySchema` + the rules a policy must pass to be SAVED. Applied ONLY
 * via `StrictNodeSchema` below (write path); `NodeSchema` stays read-tolerant.
 *
 * WHY `.strict()` is on the write path and not the read path: an unknown key is
 * silently STRIPPED by default, so a misspelt `{ secureOutputs: true }` would be
 * accepted, dropped, and the operator would believe redaction was on — the
 * reason F4's flags were held back until their redaction shipped. But the READ path must keep
 * stripping rather than throwing, or a row this version cannot parse is a
 * pipeline that cannot be opened in the UI to be repaired. Since every write is
 * gated here, such a row arises only from a version DOWNGRADE against an
 * existing DB (an import carrying a later studio's field is refused, not
 * stored). That is F13a's strict-on-write / tolerant-on-read asymmetry, applied
 * to a typed field.
 */
/**
 * A fat-finger guard on `timeoutSeconds`, NOT a semantic bound — F3 owns the
 * real one. One year is far past any legitimate single-attempt budget, so a
 * value above it is a typo (a stray zero, or ms passed where seconds were
 * meant), never an intent.
 *
 * WHY this is a write-path rule and not a `.max()` on `NodePolicySchema`: a
 * range on the read path can only ever be widened, so a ceiling there would be a
 * guess that could never be taken back. F3 (#1600 C0a) shipped with no bound
 * beyond this one; a write-path bound can tighten or relax freely, because no
 * stored row becomes unreadable.
 */
export const TIMEOUT_SECONDS_SANITY_CEILING = 31_536_000;

const StrictNodePolicySchema = NodePolicySchema.strict().superRefine((policy, ctx) => {
  if (
    policy.timeoutSeconds !== undefined &&
    policy.timeoutSeconds > TIMEOUT_SECONDS_SANITY_CEILING
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['timeoutSeconds'],
      message:
        `timeoutSeconds ${policy.timeoutSeconds} exceeds ${TIMEOUT_SECONDS_SANITY_CEILING} ` +
        '(one year) — that is a single attempt budget, so this is almost certainly a typo ' +
        '(milliseconds passed as seconds?)',
    });
  }
  // An interval with no retry to space out is dead config the operator almost
  // certainly believes is live. Cheap to refuse at save, and no stored row can
  // carry one yet. NB: if a later ticket gives `retry` a catalog/global DEFAULT
  // (the #456/F13b shape), this rule must relax — relaxing is back-compat-safe.
  if (policy.retryIntervalSeconds !== undefined && (policy.retry ?? 0) < 1) {
    ctx.addIssue({
      code: 'custom',
      path: ['retryIntervalSeconds'],
      message:
        'retryIntervalSeconds has no effect without retry >= 1 (it spaces out retries; ' +
        'set retry, or drop the interval)',
    });
  }
});

/**
 * #1 F8a (spec D1) — the bounds on a version's `description` and `annotations`.
 * Exported so the canvas (`propertyIssues`) and the write schema below refuse
 * the same thing with the same words.
 *
 * #1477 — a connection carries the same two fields (ADF's linked-service form)
 * under the same bounds, so `DESCRIPTION_MAX_CHARS` is the one limit and the
 * pipeline name stays as its alias for the code that already reads it.
 *
 * #1600 OR41 C0b — an activity's description shares it too, which is why this
 * sits ABOVE `NodeSchema`: `StrictNodeSchema` reads it when the module loads.
 */
export const DESCRIPTION_MAX_CHARS = 4000;
export const PIPELINE_DESCRIPTION_MAX_CHARS = DESCRIPTION_MAX_CHARS;

/**
 * #1600 OR41 C0d (catalogue spec §3; ADF "user properties") — an activity's
 * user properties: name/value pairs the monitor shows as activity-runs
 * columns. ADF allows five per activity. The value is a literal or a `${}`
 * template, resolved when the activity is dispatched. The value bound is
 * also where a resolved value is cut (`node.dispatched.userProperties`), so a
 * literal that saves is never shown truncated.
 */
export const MAX_USER_PROPERTIES = 5;
export const USER_PROPERTY_NAME_MAX_CHARS = 100;
export const USER_PROPERTY_VALUE_MAX_CHARS = 2000;

export const UserPropertySchema = z.object({ name: z.string(), value: z.string() });
export type UserProperty = z.infer<typeof UserPropertySchema>;

/** The write-path bounds; `NodeSchema` keeps the read-tolerant `UserPropertySchema`. */
const StrictUserPropertiesSchema = z
  .array(
    z.object({
      name: z
        .string()
        .refine((n) => n.trim() !== '', { message: 'a user property needs a name' })
        .refine((n) => n.length <= USER_PROPERTY_NAME_MAX_CHARS, {
          message: `a user property name can be at most ${USER_PROPERTY_NAME_MAX_CHARS} characters`,
        }),
      value: z.string().max(USER_PROPERTY_VALUE_MAX_CHARS, {
        message: `a user property value can be at most ${USER_PROPERTY_VALUE_MAX_CHARS} characters`,
      }),
    }),
  )
  .max(MAX_USER_PROPERTIES, {
    message: `an activity can have at most ${MAX_USER_PROPERTIES} user properties`,
  })
  .superRefine(refuseDuplicateNames('user property', 'within the activity'));

/**
 * An activity instance on the canvas. `type` names an entry in the Activity
 * Catalog (validated against the catalog elsewhere — this schema only checks
 * shape, not that `type` is a currently-known catalog entry, since an
 * imported pipeline authored on an older catalog must still *parse*; the
 * upgrade/validate pass is a separate concern). `config` is the typed
 * activity settings blob for that `type`.
 *
 * A node carrying a `call` config is a `call_pipeline` node (P2c) — a plain
 * activity node and a call node coexist via this OPTIONAL discriminant, so
 * existing docs (no `call`) still parse unchanged.
 */
/** #1600 OR41 C0c — the one stored value of `Node.state` (absent = active). */
export const INACTIVE_STATE = 'inactive';

/**
 * #1600 C0c — what an inactive activity records. The engine's terminal words
 * (`TerminalNodeStatusSchema` in `engine/types.ts`, pinned equal there), not
 * ADF's display words, so the recorded outcome IS the node's status.
 */
export const InactiveMarkAsSchema = z.enum(['success', 'failure', 'skipped']);
export type InactiveMarkAs = z.infer<typeof InactiveMarkAsSchema>;

/** #1600 OR41 C1q — one inline address: its kind, and that kind's config. */
export const InlineDatasetSchema = z.object({
  kind: InlineDatasetKindSchema,
  config: z.record(z.string(), z.unknown()),
});
export type InlineDataset = z.infer<typeof InlineDatasetSchema>;

/** #1600 OR41 C1q — `Node.inlineDatasets`, documented on the field. */
export const InlineDatasetsSchema = z.object({ source: InlineDatasetSchema });
export type InlineDatasets = z.infer<typeof InlineDatasetsSchema>;

export const NodeSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
  connectionId: z.string().min(1).optional(),
  /**
   * M1 (#1104) — the PAIRED binding: a source store and a sink store, for an
   * activity that is heterogeneous by definition (`copy` reads from one store
   * and writes to another, usually of a different kind). Sits BESIDE
   * `connectionId`, which remains the binding for every single-connection
   * activity; the two are mutually exclusive on one node (`engine/params.ts`
   * refuses both, since which one binds would otherwise be undecidable).
   *
   * ADDITIVE and optional deliberately, not as a preference: `pipeline_versions`
   * are immutable (`0002_p1a_data_model.sql`), so a re-interpretation of stored
   * docs would be unfixable. No stored node changes shape.
   *
   * Both ends are REQUIRED within the object — a pair with one end missing is
   * not a pair, and a `.partial()` here would let a half-bound copy reach
   * dispatch and fail there instead of at save. Either end may be a `${}`
   * expression (dynamic routing, #2 L13a), resolved by the reducer at dispatch
   * exactly as `connectionId` is; the existence/kind/readiness checks live at
   * DISPATCH, not save, for the same reason they do for `connectionId`
   * (connections are mutable rows, so a save-time check would go stale).
   *
   * NO `CATALOG_VERSION` bump, unlike `connectionParams` (17→18): that bump
   * existed because a pre-18 build silently DROPPED the field and dispatched on
   * unmodified config — a silent-WRONG run. This field has no consumer that
   * changes behaviour yet. Nothing in the catalog declares a sink
   * (`sinkConnectionKinds`), so the executor, the readiness gate and the
   * validator all leave it inert, in this build exactly as in a pre-M1 one.
   * `copy` (M5) introduces the first paired activity as a NEW runnable TYPE,
   * and bumps then — the point at which a doc first RUNS differently.
   *
   * #1600 OR41 C6c-1a — `log`, an OPTIONAL third end: the connection a session
   * log is written to (ADF's `logLocationSettings.linkedServiceName`), for an
   * activity the catalog gives `logConnectionKinds`. It lives INSIDE the pair,
   * not as a top-level field, because every portability site rebuilds
   * `{source, sink}` explicitly: a site that forgot it would DROP the end (and
   * the copy then refuses at dispatch), where a top-level field would ride
   * `...rest` into an export with its workspace-local id unremapped. It is not
   * required by a pair, and a pair is still `source` + `sink`. A `${}` end
   * resolves at dispatch as the others do.
   */
  connectionIds: z
    .object({
      source: z.string().min(1),
      sink: z.string().min(1),
      log: z.string().min(1).optional(),
    })
    .optional(),
  /**
   * M3 (#1117, data-movement spec §3) — the dataset ADDRESSES a `copy` reads
   * from and writes to. Sits BESIDE `connectionIds` and is deliberately NOT
   * mutually exclusive with it (nor with `connectionId`): a store and an address
   * within that store are two different facts, and a heterogeneous copy needs
   * both. The only inert combination refused at save is on a `call` node, whose
   * dispatch and refs belong to the child pipeline (`engine/params.ts`).
   *
   * A FIRST-CLASS FIELD, never a `config` key, and that is the whole ticket.
   * `config` is `z.record(z.string(), z.unknown())` — an opaque blob no
   * portability site remaps — so `config.sourceDatasetId` would commit ONE
   * workspace's local primary key into a shared repo and resolve to nothing, or
   * to something else, on import, with nothing thrown. Every other
   * cross-resource ref in this codebase is a named field for exactly that
   * reason, and this one is remapped alongside them at all four sites.
   *
   * Both ends are REQUIRED within the object, mirroring `connectionIds`: a pair
   * with one end missing is not a pair, and a `.partial()` would let a
   * half-addressed copy reach dispatch instead of failing at save.
   *
   * M12 slice 1 (#1220) DISCHARGED the widening this docblock used to prescribe:
   * `sink` is now `.optional()`, because `lookup` reads a SOURCE only and binds
   * one address rather than a pair. It is safe on immutable rows — no stored doc
   * changes shape and none becomes invalid. The instruction's two prohibitions
   * were honoured and still bind: NOT `.partial()` (which would also make
   * `source` droppable, and a sink-only address names no data to read) and NOT a
   * `config` key (which would reintroduce the unremapped-ref bug this field
   * exists to kill). `source` therefore stayed REQUIRED, and a sink-only object
   * was refused. #1600 C1q made `source` optional too, for a Copy whose source
   * is inline (`inlineDatasets`, below): the sink-only refusal moved to
   * `validateDoc`, which still refuses it when there is no inline source.
   *
   * WHICH activities may bind source-only is the CATALOG's to say, not this
   * schema's: an entry whose `datasetKinds.sink` is undefined is dataset-unpaired
   * (`catalog/types.ts`), and the executor refuses a mismatch at DISPATCH. That
   * split is deliberate and is the same one the paragraph below draws for
   * existence and ownership — a save-time check would need the catalog here and
   * would go stale against a mutable dataset row anyway.
   *
   * Either end may be a `${}` expression (dynamic routing, #2 L13a), and the
   * existence / ownership / kind-compatibility checks live at DISPATCH, not
   * save — datasets are mutable rows (a save-time check would go stale) and the
   * ref may itself be an expression, so the target is unknowable here. That is
   * `connectionId`'s argument verbatim; `call.pipelineVersionId`'s injected
   * `resolvePipeline` resolver is the right tool for an IMMUTABLE target and the
   * wrong one here (spec §3.1, which names it so a later ticket does not reach
   * for it by analogy).
   *
   * NO `CATALOG_VERSION` bump, on M1's identical argument (`schemas/version.ts`
   * carries the ledger entry): the field is inert at dispatch — no catalog entry
   * declares a dataset, so the executor never reads it and a doc authored here
   * runs identically on a pre-M3 build. `copy` (M5) is the first entry to
   * consume a dataset ref, and owes the bump then.
   */
  datasetIds: z
    .object({ source: z.string().min(1).optional(), sink: z.string().min(1).optional() })
    .optional(),
  /**
   * #1600 OR41 C1q (catalogue spec §4.1) — a SOURCE address declared on the node
   * itself rather than as a saved dataset: Use Table or Use Query in the
   * connection the node binds for its source (`connectionIds.source`, or the
   * singular `connectionId` on a source-only `lookup`). The executor turns it
   * into the same `ResolvedDataset` a saved one becomes, so every reader runs
   * unchanged.
   *
   * WHY `datasetIds.source` became optional above. A `copy` with an inline
   * source still binds a saved SINK dataset, so `{ sink }` alone must be
   * expressible. The rule that a sink-only address names no data to read moved
   * to `validateDoc`, which refuses a `datasetIds` with neither a source nor an
   * inline source. Widening a read schema is safe on immutable rows.
   *
   * A node-level field, not a `config` key, beside the refs it pairs with. It
   * carries no cross-resource id, so portability passes it through untouched.
   *
   * LITERAL by construction: the reducer substitutes `${}` in
   * `config.parameters` VALUES only, and passes `sql`, `table`, `schema` and
   * an inline file's `path` (#1478) through verbatim (`resolveInlineDatasets`). A value can never become SQL and
   * an identifier can never come from an expression, which is §8's rule for a
   * saved dataset's overrides, kept here by never evaluating those keys at all.
   * `validateDoc` refuses a `${` in `sql` so an author is told rather than
   * surprised. The kind's own config shape is checked at save and re-parsed at
   * dispatch, so the read schema stays a widen-only record.
   *
   * `source` only, inside an object, so the Database SINK's inline Table (C3)
   * can join it as `sink` without reshaping stored rows. Adding this field
   * bumped `CATALOG_VERSION` 37→38 (`schemas/version.ts`).
   */
  inlineDatasets: InlineDatasetsSchema.optional(),
  /**
   * #1144 — per-dispatch bindings for each bound DATASET's declared
   * `parameters` allowlist (`DatasetSchema.parameters`), per END, because a
   * `copy` binds two datasets and a flat record would name no side (the reason
   * `connectionParams` is refused on a paired node). Same mechanism as
   * `connectionParams` below, one layer down: string values may be `${}`
   * expressions the reducer resolves at dispatch (`resolveDatasetParams`), and
   * the EXECUTOR gates each end against its dataset's allowlist and
   * shallow-merges it over that dataset's stored `config`. The allowlist check
   * is dispatch-time for the same reason as the connection one: datasets are
   * mutable rows and `datasetIds` may itself be `${}`.
   *
   * Save-time rules (`engine/params.ts`): refs are scanned, an authored
   * `{$secret}` is refused, and an end with no matching `datasetIds` end — or
   * any binding on a `call` node — is refused as silently-inert config.
   * Adding this field bumped `CATALOG_VERSION` 31→32 (`schemas/version.ts`).
   */
  datasetParams: z
    .object({
      source: z.record(z.string(), z.unknown()).optional(),
      sink: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  /**
   * #2 L13b — per-dispatch bindings for the bound connection's declared
   * `parameters` allowlist (`ConnectionSchema.parameters`). String values may
   * be `${}` expressions; the reducer resolves them at dispatch (same env as
   * `config` — `prepDispatch` in `engine/reduce.ts`) and the EXECUTOR
   * shallow-merges the resolved record over the connection's static `config`.
   * The allowlist check lives at DISPATCH, not save: connections are mutable
   * rows (a save-time check would go stale) and `connectionId` may itself be a
   * `${}` ref, so the target connection is unknowable here. Save-time rules
   * (`engine/params.ts`): refs are scanned, and bindings without a
   * `connectionId` — or on a `call` node — are refused (silently-inert config
   * is refused, never ignored; the L12 call-node precedent). Adding this field
   * bumped `CATALOG_VERSION` 17→18 (`schemas/version.ts`).
   */
  connectionParams: z.record(z.string(), z.unknown()).optional(),
  position: PositionSchema,
  call: CallConfigSchema.optional(),
  /**
   * Per-activity execution policy (#1 D4/F2a) — INERT, see `NodePolicySchema`.
   *
   * Declared on the READ schema because `createPipelineVersion` spreads the
   * PARSED value into the stored row (`repo/pipeline-versions.ts`) and this is a
   * plain `z.object`, which strips unknown keys — a policy declared only on the
   * write-path `StrictNodeSchema` would never persist at all.
   *
   * Shape + ranges live here; `.strict()` + the cross-field rule are write-only
   * (`StrictNodeSchema`). A range is safe on the read path because this version
   * can already judge it — but only ever WIDEN one once rows carry policies:
   * narrowing makes a stored row unreadable, and an unreadable pipeline cannot
   * be opened to be repaired. A later narrowing belongs on `StrictNodeSchema`.
   */
  policy: NodePolicySchema.optional(),
  /**
   * #1600 OR41 C0b (catalogue spec §3) — what this activity is for, in the
   * author's words: shown on hover on the canvas and in the monitor's drawer.
   * Free text, never evaluated: a `${}` in it is just text. ABSENT, not `''`,
   * when there is none (the editor deletes the key on clear), so a doc without
   * one is byte-identical to a pre-C0b doc.
   *
   * Read-tolerant here; the length bound is on `StrictNodeSchema`, the policy
   * field's asymmetry. Counted by the content hash — it is authored content, so
   * editing it is drift a commit should carry.
   */
  description: z.string().optional(),
  /**
   * #1600 OR41 C0c (catalogue spec §3; ADF "deactivate an activity") — an
   * INACTIVE activity never runs. When the walk reaches it, the run records a
   * `node.inactive` placeholder whose outcome is `onInactiveMarkAs`, and that
   * outcome alone drives its outgoing edges. It is also left out of validation
   * (`validateDoc`, `validateRefs`) and of trigger connection readiness, so it
   * can stand in for an activity whose config is not finished.
   *
   * ABSENT means active: `'active'` is never stored, so an active doc is
   * byte-identical to a pre-C0c doc.
   */
  state: presented(z.literal(INACTIVE_STATE).optional(), {
    title: 'Activity state',
    description:
      'An inactive activity never runs. The run records it as inactive with the outcome in Mark as, and validation skips it.',
  }),
  /**
   * The outcome an inactive activity's run records — the engine's own terminal
   * words, so it IS the node's status (ADF: Succeeded · Failed · Skipped). ABSENT
   * means `success`. Kept when the activity is re-activated, as ADF does; inert
   * while it is active.
   */
  onInactiveMarkAs: presented(InactiveMarkAsSchema.optional(), {
    title: 'Mark as',
    description:
      'The outcome an inactive activity records. It decides which outgoing edges run. Defaults to Succeeded.',
    options: optionTitles(InactiveMarkAsSchema, {
      success: 'Succeeded',
      failure: 'Failed',
      skipped: 'Skipped',
    }),
  }),
  /**
   * #1600 OR41 C0d — up to `MAX_USER_PROPERTIES` name/value pairs, each value a
   * literal or a `${}` template resolved when the activity starts and recorded on
   * the first event its attempt appends (`node.dispatched` for an activity the
   * executor runs, #1673 for the rest), so the monitor shows them as
   * activity-runs columns. ABSENT, not `[]`, when there are none (the editor
   * deletes the key), so a doc without them is byte-identical to a pre-C0d doc.
   *
   * Read-tolerant here; the bounds are on `StrictNodeSchema`.
   */
  userProperties: z.array(UserPropertySchema).optional(),
});
export type Node = z.infer<typeof NodeSchema>;

/** `true` iff the node is switched off (#1600 C0c). The one reading of `state`. */
export function isInactive(node: Pick<Node, 'state'>): boolean {
  return node.state === INACTIVE_STATE;
}

/** An inactive node's recorded outcome (#1600 C0c); absent ⇒ `success`. */
export function inactiveMarkAs(node: Pick<Node, 'onInactiveMarkAs'>): InactiveMarkAs {
  return node.onInactiveMarkAs ?? 'success';
}

/**
 * `NodeSchema` + the semantic checks a node must pass to be SAVED (#1 F13a).
 * Today: `config.outputs`, if present, must be a valid `NodeOutputsSchema`; and
 * `policy`, if present, must pass `StrictNodePolicySchema` (#1 F2a).
 *
 * The two are enforced by DIFFERENT mechanisms, and the difference is forced by
 * Zod, not taste. `config` is a `z.record(z.string(), z.unknown())` — an opaque
 * blob that preserves every key — so `config.outputs` is still raw when
 * `superRefine` runs, and F13a can `safeParse` it there. But `policy` is a TYPED
 * field: `NodeSchema` has already parsed it, stripping unknown keys, before any
 * `superRefine` body runs. A `.strict()` re-parse inside `superRefine` would be
 * handed the already-cleaned object and could never see the unknown key it
 * exists to refuse — it would silently pass. Re-declaring `policy` via
 * `.extend()` puts the strict schema in the PARSE itself, the only place that
 * sees raw input.
 *
 * WHY a separate schema rather than refining `NodeSchema`: `NodeSchema` is
 * parsed on the READ path too (`PipelineVersionSchema.parse(row)` runs on every
 * stored row — `repo/pipeline-versions.ts`). Refining it would make an
 * already-stored row with a corrupt contract unreadable — the pipeline could not
 * be opened in the UI to be REPAIRED, and runs bound to that version could not
 * load. That would trade a silent fail-open for an unrecoverable brick. So:
 * **strict on write, tolerant on read, fail-safe at run time** (a corrupt
 * contract fails the node — `engine/outputs.ts`), which is defence in depth
 * rather than a single schema chokepoint.
 *
 * This mirrors `NodeSchema`'s existing shape-only stance on `type` (an older
 * catalog's doc must still parse) and the backward-tolerant `containers`
 * default — the validate/upgrade pass is deliberately a separate concern.
 */
export const StrictNodeSchema = NodeSchema.extend({
  policy: StrictNodePolicySchema.optional(),
  // #1600 C0b — the pipeline description's bound, in its words.
  description: z
    .string()
    .max(DESCRIPTION_MAX_CHARS, {
      message: `the description can be at most ${DESCRIPTION_MAX_CHARS} characters`,
    })
    .optional(),
  userProperties: StrictUserPropertiesSchema.optional(),
}).superRefine((node, ctx) => {
  const parsed = NodeOutputsFieldSchema.safeParse(node.config['outputs']);
  if (parsed.success) return; // valid, or absent (= no contract, legal)
  for (const issue of parsed.error.issues) {
    ctx.addIssue({
      code: 'custom',
      path: ['config', 'outputs', ...issue.path],
      message: issue.message,
    });
  }
});

/**
 * A predecessor's OPERATIONAL outcome — what the activity itself did. These are
 * ADF's four dependency conditions and they are deliberately distinct:
 * `completion` fires after the activity ran (success OR failure), while
 * `skipped` fires when the activity never ran at all. A skip is therefore NOT a
 * completion — it propagates until an `on:'skipped'` edge catches it.
 *
 * This enum is operational-only: business routing is the `branch` member of
 * `EdgeSchema` below, never a value here (spec #1 D5, #4 A0).
 */
export const EdgeOnSchema = z.enum(['success', 'failure', 'completion', 'skipped']);
export type EdgeOn = z.infer<typeof EdgeOnSchema>;

/**
 * What a back-edge's bounce cap may be — a NON-NEGATIVE INTEGER.
 *
 * Named and exported (U6e) rather than left inline on `edgeBase` so the canvas'
 * editor can gate on the schema ITSELF instead of hand-rolling the same three
 * constraints. Two copies of "what a cap may be" is exactly the drift that lets
 * a tightening here — an upper bound, say — silently stop being reflected in
 * the field the operator types into, leaving an editor that accepts a value the
 * write gate then refuses on an IMMUTABLE doc.
 *
 * Zero is deliberately legal: a back-edge that never bounces.
 */
export const MaxBouncesSchema = z.number().int().nonnegative();

const edgeBase = {
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  /** Traversal-only back-edge (loop), enforced against `maxBounces`. */
  back: z.boolean().optional(),
  /**
   * Bounce cap for a `back` edge. `validateDoc` REQUIRES one on every back-edge.
   * The engine also applies a hard ceiling (`DEFENSIVE_BOUNCE_CAP`, 10_000) and
   * CLAMPS a larger declared value down to it — a skip-only loop body runs every
   * bounce synchronously inside one `reduce()`, so an unbounded cap would block
   * the driver's event loop. Declaring more than the ceiling is not an error
   * (the doc stays savable) but is clamped, with a reducer diagnostic saying so.
   */
  maxBounces: MaxBouncesSchema.optional(),
};

/** An edge keyed off the predecessor's operational outcome. */
export const OperationalEdgeSchema = z.object({ ...edgeBase, on: EdgeOnSchema });
export type OperationalEdge = z.infer<typeof OperationalEdgeSchema>;

/**
 * An edge keyed off a BUSINESS decision the predecessor made: `if` → `true`/
 * `false`, `switch` → a named case/`default`. The `branch` label is the routing
 * key, so it is required. A branch edge may also be a capped back-edge — a
 * 3-way switch can loop on one arm (an approval's "needs-changes" → redraft).
 *
 * The activities that EMIT a branch outcome (`if`/`switch`) are spec #4
 * A0/A1/A2; this schema is settled here (spec #1 owns the union) so they build
 * against a final shape. Until then a branch edge is INERT — it can never be
 * satisfied, `validateDoc` reports it and the write path refuses it (#444;
 * PARSE stays permissive, so a pre-gate row still round-trips), and the reducer
 * emits a diagnostic rather than stranding the downstream silently.
 */
export const BranchEdgeSchema = z.object({
  ...edgeBase,
  on: z.literal('branch'),
  branch: z.string().min(1),
});
export type BranchEdge = z.infer<typeof BranchEdgeSchema>;

/**
 * Operational outcome vs business routing, discriminated on `on`. Keeping them
 * one union (rather than an optional `branch` field) is what stops `if`/`switch`
 * overloading `success`/`failure` for routing — which would poison both
 * pipeline-success semantics and monitoring.
 */
export const EdgeSchema = z.discriminatedUnion('on', [OperationalEdgeSchema, BranchEdgeSchema]);
export type Edge = z.infer<typeof EdgeSchema>;

/**
 * A control-flow CONTAINER (P2c): a `loop`, `stage`, or `foreach` grouping child
 * nodes into a namespace with its own lifecycle. `children` are node ids (unique
 * within the container, disjoint across containers — validated at save time).
 * `exitWhen` (a `${}` boolean over child outputs, loop only) and `maxRounds` bound
 * a loop; a `stage` exits once all children are terminal; a `foreach` (#4 A4)
 * iterates its body once per element of the `items` array, binding `${item}` and
 * aggregating the order-stable `results: Array<childOutputShape>` output. `join`
 * gates the container's own readiness from its incoming OUTER edges (default
 * `all`), mirroring a node's.
 */
export const ContainerKindSchema = z.enum(['loop', 'stage', 'foreach']);
export type ContainerKind = z.infer<typeof ContainerKindSchema>;

/** When a container may start: every incoming outer edge resolved, or the first. */
const containerJoinSchema = z.enum(['all', 'any']);

/**
 * #1396 — how a container kind is named to a person: the palette's word, the
 * ADF one. The stored kind (`loop`) stays what the doc holds and what the
 * validator's messages cite. Every surface naming a box reads this, so the box
 * an operator drops as "Until" is not then called "loop 1".
 */
export const CONTAINER_KIND_LABELS: Record<ContainerKind, string> = {
  loop: 'Until',
  stage: 'Stage',
  foreach: 'ForEach',
};

export const ContainerSchema = z.object({
  id: z.string().min(1),
  kind: ContainerKindSchema,
  children: z.array(z.string().min(1)),
  /** `${}` boolean over child outputs; evaluated only when a round is terminal. Loop only. */
  exitWhen: presented(z.string().optional(), {
    title: 'Exit when',
    description: "A whole ${} expression over the body's outputs, checked after each round.",
  }),
  /** Hard cap on loop rounds — reaching it without `exitWhen` caps the loop. */
  maxRounds: presented(z.number().int().positive().optional(), {
    title: 'Max rounds',
    description: 'The loop fails if it reaches this many rounds before Exit when is true.',
  }),
  /**
   * #4 A17 — whole-loop WALL-CLOCK bound in seconds, a durable-alarm safety net
   * ALONGSIDE the `maxRounds` count. When the timeout elapses while the loop is
   * still `active` (any round), the container FAILS with reason `timeout` and
   * fires its outer failure edge — so an `until`-loop gated on a human/external
   * event that never arrives is time-bounded, not merely round-bounded. Armed
   * ONCE at container-enter (consumes the #5 S1 alarm, like `wait`), so it caps
   * the loop's TOTAL wall-clock, not each round. Loop only (a `stage`/`foreach`
   * does not re-round, so a wall-clock bound is meaningless there — refused by
   * `validateDoc`). A STATIC number (unlike `wait`'s `${}` `seconds`): it is
   * resolved at enter, before the loop body has run, so a `${}` over child
   * outputs could not resolve anyway.
   */
  timeout: presented(z.number().int().positive().optional(), {
    title: 'Timeout',
    unit: DURATION_UNIT,
    description:
      'The loop fails if it is still running this long after it started, as D.HH:MM:SS (1.00:00:00 is a day) or whole seconds.',
  }),
  /**
   * `${}` whole-value expression resolving to an ARRAY over the container's OUTER
   * scope (params/trigger/upstream outputs — NOT its own children, which have not
   * run when it is evaluated). Foreach only: the body runs once per element with
   * `${item}` bound to that element. A4a runs items SEQUENTIALLY (one per round);
   * parallel `batchCount` is deferred to A4b.
   */
  items: presented(z.string().optional(), {
    title: 'Items',
    description:
      'A whole ${} expression giving the array to go through. Inside the box, item is the current element.',
  }),
  /**
   * #4 A4b (#566 slice 2) — foreach-only PARALLEL item cap: how many items may be
   * in flight at once. Absent or `1` = sequential (the A4a round machinery,
   * byte-identical). `>= 2` = parallel mode: each in-flight item's body-node
   * state lives under a per-item instance key (`<nodeId>@<i>`), and up to
   * `batchCount` items run concurrently — adapters are still bounded by the
   * pump's `PER_RUN_DISPATCH_CONCURRENCY`. Hard-capped at 50 so one foreach
   * cannot flood the run. `validateDoc` refuses `>= 2` combined with a back-edge
   * touching the body (bare-id machinery would be silently dead) or any doc id
   * containing `@` (instance-key collision).
   */
  batchCount: presented(z.number().int().min(1).max(50).optional(), {
    title: 'Batch count',
    description:
      'How many items run at once, from 1 to 50. Absent or 1 runs them one at a time, in order. Either way, each item runs its own activities in sequence.',
  }),
  /**
   * #844 V5 (spec V-D6) — foreach-only OPT-IN to nondeterministic variable
   * writes. The determinism guard refuses a `set_variable`/`append_variable`
   * inside a PARALLEL foreach body (`batchCount >= 2`), because its item
   * instances race with each other; `true` lifts that one rule for this body, so
   * e.g. appending each item's result to an array is legal and the element ORDER
   * is whatever order the items finished in. Every other guard rule still applies.
   * Refused by `validateDoc` on a loop or stage.
   */
  allowNondeterministicVars: presented(z.boolean().optional(), {
    title: 'Allow unordered variable writes',
    description: 'Lets parallel items set or append variables, in whatever order they finish.',
  }),
  /** Readiness rule over the container's own incoming OUTER edges (default `all`). */
  join: presented(containerJoinSchema.optional(), {
    title: 'Join',
    description: 'All waits for every incoming edge; Any starts on the first. Defaults to All.',
    options: optionTitles(containerJoinSchema, { all: 'All', any: 'Any' }),
  }),
  /**
   * #1600 OR41 C0e — the container's General fields, the same ones an activity
   * has (`Node.description`, `Node.state`, `Node.onInactiveMarkAs`, and since
   * #1673 `userProperties`, below) with the same meaning. They are not config:
   * `CONTAINER_GENERAL_FIELD_NAMES` lists them, and the panel's General tab
   * edits them outside the derived config form.
   *
   * `description` is free text, never evaluated, and absent rather than `''`.
   * Read-tolerant here; bounded by `StrictContainerSchema`.
   */
  description: z.string().optional(),
  /**
   * An inactive container never enters: no `items` or `exitWhen` is evaluated,
   * no alarm is armed and nothing inside it runs. The walk records it as
   * `onInactiveMarkAs` with `inactive: true`, and that outcome drives its
   * outgoing edges. It and everything inside it are left out of validation.
   * ABSENT means active, so an active container is byte-identical to a pre-C0e one.
   */
  state: presented(z.literal(INACTIVE_STATE).optional(), {
    title: 'Activity state',
    description:
      'An inactive container never runs, and nothing inside it does. The run records it as inactive with the outcome in Mark as, and validation skips it and its contents.',
  }),
  /** What an inactive container records (absent ⇒ `success`). Inert while active. */
  onInactiveMarkAs: presented(InactiveMarkAsSchema.optional(), {
    title: 'Mark as',
    description:
      'The outcome an inactive container records. It decides which outgoing edges run. Defaults to Succeeded.',
    options: optionTitles(InactiveMarkAsSchema, {
      success: 'Succeeded',
      failure: 'Failed',
      skipped: 'Skipped',
    }),
  }),
  /**
   * #1673 — the container's user properties, `Node.userProperties`' twin (a
   * General field too). Resolved once, when the container enters, in its OUTER
   * scope (no `${item}`: a ForEach resolves them before any item exists), and
   * held on its run state, so the activity runs grid shows them on the
   * container's group line. An inactive container records literals only.
   * ABSENT, not `[]`, when there are none. Read-tolerant here; bounded by
   * `StrictContainerSchema`.
   */
  userProperties: z.array(UserPropertySchema).optional(),
});
export type Container = z.infer<typeof ContainerSchema>;

/**
 * `ContainerSchema` + the bounds a container must pass to be SAVED (#1600 C0e),
 * the twin of `StrictNodeSchema`: the read schema stays tolerant.
 */
export const StrictContainerSchema = ContainerSchema.extend({
  description: z
    .string()
    .max(DESCRIPTION_MAX_CHARS, {
      message: `the description can be at most ${DESCRIPTION_MAX_CHARS} characters`,
    })
    .optional(),
  userProperties: StrictUserPropertiesSchema.optional(),
});

/**
 * #1600 C0e — the ids that never run because they are switched off: every
 * inactive node, and every child of an inactive container (containers do not
 * nest, so its direct children are its whole body). The one reading every
 * "leave it out of validation" site uses, so a body inside an inactive container
 * is skipped exactly as an inactive activity is.
 */
export function switchedOffNodeIds(
  nodes: readonly Pick<Node, 'id' | 'state'>[],
  containers: readonly Pick<Container, 'children' | 'state'>[],
): Set<string> {
  const off = new Set<string>();
  for (const n of nodes) if (isInactive(n)) off.add(n.id);
  for (const c of containers) if (isInactive(c)) for (const ch of c.children) off.add(ch);
  return off;
}

/**
 * Characters a short LABEL (an annotation, a folder) may not contain: control
 * characters (a newline among them), Unicode line/paragraph separators,
 * invisible format characters (zero-width space, joiners, BOM) and any space
 * other than U+0020 (a no-break space). Each renders as nothing, or as an
 * ordinary space, so it would make two labels that LOOK the same and are not.
 */
export const LABEL_REFUSED_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

export const PIPELINE_FOLDER_MAX_CHARS = 100;

/**
 * #1380 — one folder name. Refused rather than repaired, like an annotation:
 * the server never rewrites what an author wrote.
 *
 * FLAT, and `/` is refused to keep it that way for now. A folder path would be
 * the obvious way to nest later, and refusing the separator today means no
 * stored folder can ever be reinterpreted when it gains that meaning.
 */
export const PipelineFolderSchema = z
  .string()
  .min(1, { message: 'a folder name cannot be empty' })
  .max(PIPELINE_FOLDER_MAX_CHARS, {
    message: `a folder name can be at most ${PIPELINE_FOLDER_MAX_CHARS} characters`,
  })
  .refine((s) => s.trim() === s, {
    message: 'a folder name cannot start or end with a space',
  })
  .refine((s) => !LABEL_REFUSED_CHARS.test(s), {
    message:
      'a folder name cannot contain a line break, an invisible character, or a space other than an ordinary one',
  })
  .refine((s) => !s.includes('/'), {
    message: "a folder name cannot contain '/' (folders do not nest)",
  });

export const PipelineSchema = z.object({
  id: z.string().min(1),
  /**
   * #3 G1 — the STABLE cross-workspace identity (git-file identity is this,
   * never the DB `id`, never the file path). Server-minted once at creation,
   * never rewritten; migration 0024 backfilled every pre-G1 row. Required
   * with NO `.default()` (#473 — an absent fact is a loud parse failure, not
   * a manufactured value); uniqueness is per-owner (`(owner_id, resource_id)`
   * index) because workspace-git import (#3 G4/G5) PRESERVES resourceIds, so
   * two owners importing the same repo must not collide.
   */
  resourceId: z.string().min(1),
  ownerId: z.string().min(1).nullable(),
  name: z.string().min(1),
  /**
   * #5 S6b / #1 D1+F8b — per-PIPELINE concurrency cap: the max concurrent runs
   * across ALL the pipeline's triggers (admission is BOTH per-trigger AND
   * per-pipeline; overflow queues). `null` = uncapped — the default is a
   * genuine absence-means-uncapped semantic for pre-S6b rows, not a
   * manufactured value (#473's lesson does not apply).
   *
   * Lives on the MUTABLE pipeline row, NOT the immutable version doc: the cap
   * is a live operational gate read FRESH at every admission (#631's
   * precedent), must stay repairable (versions are immutable), and must not
   * race across triggers bound to different versions of the same pipeline.
   *
   * READ path is deliberately LENIENT (`z.number()`): a row corrupted
   * out-of-band (older-export restore, manual SQL) must not brick GET/PATCH —
   * strictness lives on the WRITE path (`NewPipelineSchema`), and the
   * launcher's use sites FAIL CLOSED on an invalid stored cap (same asymmetry
   * as `StrictNodeSchema`/F13a and trigger's `ConcurrencySchema` vs
   * `ConcurrencyWriteSchema`).
   */
  concurrency: z.number().nullable().default(null),
  /**
   * #1380 — the folder the Factory resources pane files this pipeline under;
   * `null` = top level. One flat label (see `PipelineFolderSchema`).
   *
   * On the MUTABLE row, beside `name`, and NOT on the immutable version doc
   * that spec #1 D1 first named: a folder is organisational, never behavioural.
   * On the doc, moving a pipeline would mint a version that changes nothing a
   * run does — yet a DB-only workspace's triggers bind to the LATEST version,
   * and the pane lists ROWS, so it would also need every row's latest version
   * just to group the list.
   *
   * REQUIRED with NO `.default()` (#473): the column is always present on a
   * read, so an absent key is a corrupt row, not a top-level pipeline. The
   * export envelope is the one place an absent key is legitimate, and
   * `PipelineExportSchema` says so for itself.
   */
  folder: z.string().nullable(),
  /**
   * #3 G5a (item ②) — a real ARCHIVED state on the MUTABLE pipeline row. An
   * archived pipeline is soft-deleted: its immutable versions + runs (audit
   * history) are PRESERVED, it drops off the default list, and it can never
   * dispatch a run (the launcher refuses it) — the buildable alternative to
   * hard-delete, which `PipelineHasRunsError` forbids once runs exist.
   *
   * REQUIRED with NO `.default()` (#473 — the column is `NOT NULL DEFAULT 0`,
   * so a read always carries a real value; a `.default(false)` would be dead
   * surface manufacturing an absent fact). Archive is a LOCAL runtime state,
   * NOT authoring content: git represents it as file ABSENCE, so it is OMITTED
   * from the export envelope (`PipelineExportSchema`) and never client-settable
   * on create (`NewPipelineSchema` omits it — always born `false`).
   */
  archived: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Pipeline = z.infer<typeof PipelineSchema>;

export const NewPipelineSchema = PipelineSchema.omit({
  id: true,
  // Server-minted, like `id` — no write path (create OR patch) may supply it.
  resourceId: true,
  // #3 G5a — a pipeline is always born un-archived; archive is a server-driven
  // lifecycle action (POST /archive · G5b import delete-classification), never
  // a create/patch field.
  archived: true,
  createdAt: true,
  updatedAt: true,
}).extend({
  // WRITE shape: only a positive-integer cap (or null = uncapped) may be
  // stored — see the read/write asymmetry note on `PipelineSchema.concurrency`.
  concurrency: z.number().int().positive().nullable().default(null),
  // #1380 — born at top level unless a folder is named.
  folder: PipelineFolderSchema.nullable().default(null),
});
// z.input, not z.infer/z.output — see the note on NewConnection in
// connection.ts for why every insert type in this package uses it.
export type NewPipeline = z.input<typeof NewPipelineSchema>;

/**
 * IMMUTABLE once written: a pipeline's graph, params, and outputs at a
 * specific `version`. Runs and triggers bind a specific version id, never
 * "latest" — there is deliberately no update path for this schema/table; a
 * new version is always a new row (see the repository layer).
 */
export const ANNOTATION_MAX_CHARS = 100;
export const MAX_ANNOTATIONS = 50;

/**
 * #1 F8a — one annotation: a short free-text tag (ADF's pipeline annotations).
 * Refused rather than repaired, because the server never rewrites what an author
 * wrote: surrounding whitespace and control characters (a newline included) are
 * errors, not something to trim. Write path only — the read schema stays
 * tolerant, like every other version field.
 */
export const AnnotationSchema = z
  .string()
  .min(1, { message: 'an annotation cannot be empty' })
  .max(ANNOTATION_MAX_CHARS, {
    message: `an annotation can be at most ${ANNOTATION_MAX_CHARS} characters`,
  })
  .refine((s) => s.trim() === s, {
    message: 'an annotation cannot start or end with a space',
  })
  // See `LABEL_REFUSED_CHARS`: such a character would make two annotations
  // that LOOK the same and pass the duplicate check below.
  .refine((s) => !LABEL_REFUSED_CHARS.test(s), {
    message:
      'an annotation cannot contain a line break, an invisible character, or a space other than an ordinary one',
  });

/**
 * #1 F8a — duplicates are refused CASE-INSENSITIVELY. An annotation is a label
 * the run list will filter and group by (U26, U29), so `Prod` and `prod` on one
 * pipeline could only ever be a typo that splits one group in two.
 */
function refuseDuplicateAnnotations(items: readonly string[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const [i, item] of items.entries()) {
    const key = item.toLowerCase();
    if (seen.has(key)) {
      ctx.addIssue({
        code: 'custom',
        path: [i],
        message: `duplicate annotation '${item}' (annotations must be unique, ignoring case)`,
      });
    }
    seen.add(key);
  }
}

/**
 * #1477 — the write-path list of annotations, for any resource that carries
 * them (a pipeline version, a connection): each one `AnnotationSchema`, at most
 * `MAX_ANNOTATIONS`, no case-insensitive duplicate. `subject` only words the
 * count refusal. No `.default()` here, deliberately: each caller decides, and a
 * PATCH body must not have one (Zod applies a default through `.partial()`).
 */
export function annotationsWriteSchema(subject: string) {
  return z
    .array(AnnotationSchema)
    .max(MAX_ANNOTATIONS, {
      message: `a ${subject} can have at most ${MAX_ANNOTATIONS} annotations`,
    })
    .superRefine(refuseDuplicateAnnotations);
}

export const PipelineVersionSchema = z.object({
  id: z.string().min(1),
  /**
   * #3 G1 — stable cross-workspace identity for THIS immutable version.
   * `(pipelineId, version#)` is NOT stable across machines (each workspace
   * numbers its own rows), and trigger→version, `call_pipeline`, and CAS
   * publish provenance (#3 G6) all need an identity that survives a git
   * round-trip. Unique per pipeline (`(pipeline_id, resource_id)` index;
   * owner scoping rides the pipeline FK). See `PipelineSchema.resourceId`.
   */
  resourceId: z.string().min(1),
  pipelineId: z.string().min(1),
  version: z.number().int().positive(),
  params: z.array(ParamSchema),
  outputs: z.array(PipelineOutputSchema),
  nodes: z.array(NodeSchema),
  edges: z.array(EdgeSchema),
  /** Control-flow containers (loop/stage). Default `[]` — backward-tolerant so
   * a pre-P2c doc with no `containers` key still parses. */
  containers: z.array(ContainerSchema).default([]),
  /**
   * #844 V1 — declared pipeline variables. `.default([])` for the reason
   * `containers` has one: this schema also parses old exports and old git blobs,
   * which carry no key. It is NOT the #473 hazard. The DB column is `NOT NULL`,
   * so a stored row never reaches this default, and on the import path an absent
   * key can only mean "no variables". An EMPTY list is omitted from the
   * serialized file and the content form (`omitEmptyLateFields`), so absent and
   * empty are the same content.
   */
  variables: z.array(VariableDefSchema).default([]),
  /**
   * #1 F8a (spec D1) — what the pipeline is for, and the tags it carries. On the
   * immutable VERSION, not the mutable row: a run binds a version, so a run is
   * filtered and grouped by the annotations it actually ran under (U26, U29).
   * The defaults exist for the reason `variables` has one — old exports and git
   * blobs carry no key — and are the true value for them. The columns are
   * `NOT NULL`, so a stored row never reaches either default, and an empty value
   * is omitted from the serialized file (`omitEmptyLateFields`).
   */
  description: z.string().default(''),
  annotations: z.array(z.string()).default([]),
  catalogVersion: z.number().int(),
  createdAt: z.number().int(),
  /**
   * #3 G6b — git provenance: the source commit / collaboration branch /
   * repo-relative file path / git blob SHA this immutable version was imported
   * from (`workspace-git` reconcile mint, G5c). `null` on any NON-git mint (the
   * `POST /api/pipelines/:id/versions` route, portable import) and on every
   * pre-G6b row. G6c's CAS Publish reads `sourceCommit`/`sourceBlobSha`; all four
   * answer "what is running, and where from?".
   *
   * `.default(null)` is BACKWARD-TOLERANT on READ, matching `containers` above
   * (not the required `concurrency` pattern): an immutable version doc is
   * re-parsed from stored/exported blobs that PREDATE G6b and legitimately carry
   * no provenance key, so a required key would BRICK reading them. This is NOT a
   * #473 fail-open — `null` is the honest, truthful value for "no git provenance"
   * (absence and `null` mean exactly the same thing here), so the default masks
   * no lost fact, unlike `containers: []` which once hid dropped data. Stamped at
   * mint from `CreateResourceOptions`; the WRITE shape omits it entirely
   * (`NewPipelineVersionSchema`). Never serialized to a git file (see
   * `PipelineVersionExportSchema`) and excluded from the version content form
   * (see `VERSION_VOLATILE`) so a re-pull from a different commit is not misread
   * as a content change.
   */
  sourceCommit: z.string().min(1).nullable().default(null),
  sourceBranch: z.string().min(1).nullable().default(null),
  sourceFilePath: z.string().min(1).nullable().default(null),
  sourceBlobSha: z.string().min(1).nullable().default(null),
  /** The authenticated principal who saved this version, if it was saved interactively. */
  authorId: z.string().min(1).nullable().default(null),
  /** An optional, operator-authored explanation of this immutable version. */
  changeNote: z.string().max(500).nullable().default(null),
});
export type PipelineVersion = z.infer<typeof PipelineVersionSchema>;

/**
 * Insert shape: server sets `id`, auto-increments `version` per `pipelineId`,
 * and stamps `createdAt`. `catalogVersion` defaults to the current
 * `CATALOG_VERSION` so callers authoring a brand-new version don't have to
 * name it explicitly (an import/upgrade path can still set an older value).
 */
export const NewPipelineVersionSchema = PipelineVersionSchema.omit({
  id: true,
  // Server-minted, like `id` (versions are immutable — there is no patch path).
  resourceId: true,
  version: true,
  createdAt: true,
  // #3 G6b — git provenance is server-stamped at mint from the workspace-git
  // import context (`CreateResourceOptions`), never client-authored; the write
  // shape omits it exactly like `resourceId`.
  sourceCommit: true,
  sourceBranch: true,
  sourceFilePath: true,
  sourceBlobSha: true,
  // F10 audit facts are stamped only by an interactive save route. Git/import
  // mints remain honestly un-attributed rather than accepting client values.
  authorId: true,
  changeNote: true,
}).extend({
  catalogVersion: z.number().int().default(CATALOG_VERSION),
  // The WRITE path is strict (#1 F13a) — `PipelineVersionSchema` above stays
  // read-tolerant. See `StrictNodeSchema` for why the asymmetry is deliberate.
  nodes: z.array(StrictNodeSchema),
  // #1600 C0e — the container description's bound; `.default([])` as on read.
  containers: z.array(StrictContainerSchema).default([]),
  // Duplicate pipeline-level param/output NAMES are refused on write (#458) —
  // the twin of the node-level `config.outputs` rule (F13a). Same asymmetry: the
  // read schema above stays tolerant so an already-stored duplicate-carrying row
  // (immutable, unrepairable-in-place) can still be opened in the UI to re-author.
  params: z.array(ParamSchema).superRefine(refuseDuplicateNames('param', 'within the pipeline')),
  outputs: z
    .array(PipelineOutputSchema)
    .superRefine(refuseDuplicateNames('output', 'within the pipeline')),
  // #844 V1 — the same rule for variable names, and for the same reason. The
  // other variable rules (addressable name, strict default) live in `validateDoc`.
  variables: z
    .array(VariableDefSchema)
    .superRefine(refuseDuplicateNames('variable', 'within the pipeline'))
    .default([]),
  // #1 F8a — the bounds the read schema above deliberately does not apply.
  description: z
    .string()
    .max(PIPELINE_DESCRIPTION_MAX_CHARS, {
      message: `the description can be at most ${PIPELINE_DESCRIPTION_MAX_CHARS} characters`,
    })
    .default(''),
  annotations: annotationsWriteSchema('pipeline').default([]),
});
export type NewPipelineVersion = z.input<typeof NewPipelineVersionSchema>;

/**
 * #904 — the `POST /api/pipelines/:id/versions` request body: the version doc,
 * plus the CAS basis the write is made against.
 *
 * ONE shape, here, for both sides. Until this ticket the FE and the route each
 * declared `NewPipelineVersionSchema.omit({ pipelineId: true })` independently
 * (`web/src/api/pipelines.ts`, `server/src/routes/pipelines.ts`) — two copies of
 * a contract that must agree, which is exactly what a shared schema exists to
 * prevent.
 *
 * `basedOnVersionId` is the id of the version the author's canvas is based on
 * (`canvasStore.loaded`), or `null` for "I expect this pipeline to have NO
 * versions yet". It is REQUIRED and deliberately NOT defaulted, for the same
 * reason `PublishPipelineBodySchema.expectedActiveVersionId` is not: a defaulted
 * basis would be a fail-open CAS, manufacturing "whatever is current" out of an
 * absent fact (the #473 rule). A caller that does not know what it is
 * overwriting must be made to say so.
 *
 * It is a REQUEST field only — nothing persists it. Recording the basis as a
 * COLUMN would give versions real lineage, but it is a migration plus an export
 * decision (import re-mints ids, so a persisted basis would dangle on a
 * round-trip), and the refusal below does not need it. Deliberately out of scope
 * for #904; see the ticket.
 */
export const CreatePipelineVersionBodySchema = NewPipelineVersionSchema.omit({
  pipelineId: true,
}).extend({
  basedOnVersionId: z.string().min(1).nullable(),
  changeNote: z
    .string()
    .trim()
    .max(500, { message: 'the change note can be at most 500 characters' })
    .nullable()
    .optional()
    .transform((value) => (value === undefined || value === null || value === '' ? null : value)),
});
export type CreatePipelineVersionBody = z.input<typeof CreatePipelineVersionBodySchema>;

/**
 * The editor's unsaved draft as a request body: the doc a save would send,
 * minus its CAS basis — Debug (#1395) and Validate (#1476) overwrite nothing,
 * so they have nothing to be stale against. `POST /api/pipelines/:id/validate`
 * takes it as the whole body; `DebugRunRequestSchema` as its `version`.
 */
export const PipelineDraftBodySchema = NewPipelineVersionSchema.omit({
  pipelineId: true,
});
export type PipelineDraftBody = z.input<typeof PipelineDraftBodySchema>;

/**
 * The Validate answer: the issues a save of that draft would be refused with,
 * in the save gate's order, the first `ISSUE_LIST_CAP` of them. `totalIssues`
 * is ALWAYS the true count, so a truncated list says so rather than reading as
 * complete. `issues: []` means a save would pass the gate.
 */
export const PipelineValidationSchema = z.object({
  issues: z.array(z.string()),
  totalIssues: z.number().int().nonnegative(),
});
export type PipelineValidation = z.infer<typeof PipelineValidationSchema>;

/**
 * #3 G6c-1 — the current active/deployable pointer for a pipeline, a PROJECTION
 * of the `pipeline.published` workspace-audit log (never a stored mutable row).
 * `versionId` is the concrete immutable DB version id a trigger/run would bind;
 * `commit`/`blob` are its git provenance ("what is running, and from where?").
 * `null` (in a response) means the pipeline has never been published.
 */
export const ActivePipelineVersionSchema = z.object({
  versionId: z.string().min(1),
  commit: z.string().min(1),
  blob: z.string().min(1),
});
export type ActivePipelineVersion = z.infer<typeof ActivePipelineVersionSchema>;

/**
 * `POST /api/pipelines/:id/publish` body. `toVersionId` is the version to make
 * active. `expectedActiveVersionId` is the CAS expected-previous active
 * (`null` = "expected never-published"); it is REQUIRED and NOT defaulted — a
 * missing expectation would be a fail-open CAS (the #473 shape: an absent fact
 * must never be manufactured, here as "whatever is current"), so the client
 * MUST state the active version it believes it is advancing from. A stale
 * expectation is refused ("pull/import first").
 */
export const PublishPipelineBodySchema = z.object({
  toVersionId: z.string().min(1),
  expectedActiveVersionId: z.string().min(1).nullable(),
});
export type PublishPipelineBody = z.infer<typeof PublishPipelineBodySchema>;

/**
 * `POST /api/pipelines/:id/publish` response. `published` is `false` for an
 * idempotent no-op (re-publishing the already-active version writes no event —
 * the audit records EFFECT, not attempts, like `import.applied`); `active` is
 * the pointer AFTER the call (always present on a 2xx — publish only succeeds
 * with a concrete active version).
 */
export const PublishPipelineResultSchema = z.object({
  published: z.boolean(),
  active: ActivePipelineVersionSchema,
});
export type PublishPipelineResult = z.infer<typeof PublishPipelineResultSchema>;

/** `GET /api/pipelines/:id/active` response — the projected pointer, or `null`
 * if the pipeline has never been published. */
export const ActivePipelineVersionResponseSchema = z.object({
  active: ActivePipelineVersionSchema.nullable(),
});
export type ActivePipelineVersionResponse = z.infer<typeof ActivePipelineVersionResponseSchema>;

/**
 * #1476 OR28 — one pipeline's saved head and live (active) version, for the
 * pipelines list's state column. `latestVersion` is the newest SAVED version
 * (a Debug is never the head, #1395), `null` when nothing is saved yet.
 * `active` is the projected pointer (`GET /api/pipelines/:id/active`'s rule),
 * `null` when never published; its `version` is `null` when the pointer names
 * no saved version of THIS pipeline — the history list's "not listed" case,
 * said rather than guessed.
 */
export const PipelineVersionStateSchema = z.object({
  pipelineId: z.string().min(1),
  latestVersion: z.number().int().positive().nullable(),
  active: z
    .object({
      versionId: z.string().min(1),
      version: z.number().int().positive().nullable(),
    })
    .nullable(),
});
export type PipelineVersionState = z.infer<typeof PipelineVersionStateSchema>;

/** `GET /api/pipelines/version-states` — every live (unarchived) pipeline the
 * owner has, one entry each. */
export const PipelineVersionStatesResponseSchema = z.object({
  items: z.array(PipelineVersionStateSchema),
});
export type PipelineVersionStatesResponse = z.infer<typeof PipelineVersionStatesResponseSchema>;

/**
 * #1410 OR19 — one saved version WITHOUT its doc: what a binding picker or a
 * call-node target needs (its id, number and declared params), not the nodes
 * and edges an editor needs. The doc is `GET /api/pipelines/:id/versions/:v`.
 */
export const PipelineVersionSummarySchema = PipelineVersionSchema.pick({
  id: true,
  pipelineId: true,
  version: true,
  params: true,
  createdAt: true,
});
export type PipelineVersionSummary = z.infer<typeof PipelineVersionSummarySchema>;

/**
 * #1410 OR19 — one row of a pipeline's own version list (`GET
 * /api/pipelines/:id/versions`): the summary, the version's stable
 * `resourceId`, and how many of each part its doc holds, for the editor's
 * history. Never the doc itself: that is `GET .../versions/:v` (or
 * `.../versions/latest`), read when a version is opened.
 */
export const PipelineVersionHistoryItemSchema = PipelineVersionSummarySchema.extend({
  resourceId: z.string().min(1),
  // Existing API fixtures and versions minted before F10 have no audit fields.
  // Defaulting them at the read boundary keeps that absence truthfully null.
  authorId: z.string().min(1).nullable().default(null),
  changeNote: z.string().max(500).nullable().default(null),
  nodeCount: z.number().int().nonnegative(),
  edgeCount: z.number().int().nonnegative(),
  containerCount: z.number().int().nonnegative(),
  outputCount: z.number().int().nonnegative(),
});
export type PipelineVersionHistoryItem = z.infer<typeof PipelineVersionHistoryItemSchema>;

/** One keyset page of `GET /api/pipelines/:id/versions`, oldest first. */
export const PipelineVersionHistoryPageSchema = paginatedResponseSchema(
  PipelineVersionHistoryItemSchema,
);

/** One summarised version and the pipeline it belongs to. */
export const PipelineVersionSummaryItemSchema = z.object({
  pipeline: z.object({ id: z.string().min(1), name: z.string() }),
  version: PipelineVersionSummarySchema,
});
export type PipelineVersionSummaryItem = z.infer<typeof PipelineVersionSummaryItemSchema>;

/**
 * `GET /api/pipelines/version-summaries` — every saved version of every live
 * (unarchived) pipeline the owner has, in the pipelines list's order and then by
 * version number. One read in place of the web's former per-pipeline N+1.
 */
export const PipelineVersionSummariesResponseSchema = z.object({
  items: z.array(PipelineVersionSummaryItemSchema),
});
export type PipelineVersionSummariesResponse = z.infer<
  typeof PipelineVersionSummariesResponseSchema
>;
