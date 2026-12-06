import type {
  Container,
  Edge,
  Node,
  Param,
  PipelineVersion,
  SubstitutionContext,
} from './types.js';
import { ParamResolveError, SubstituteError, TERMINAL_NODE } from './types.js';
import type { TriggerContext } from '../schemas/trigger-context.js';
import type { PipelineOutput } from '../schemas/pipeline.js';
import type {
  GlobalParamType,
  OutputType,
  ParamType,
  VariableDef,
  VariableType,
} from '../schemas/pipeline.js';
import {
  callDetaches,
  inactiveMarkAs,
  isAddressableOutputName,
  isInactive,
  switchedOffNodeIds,
} from '../schemas/pipeline.js';
import type { OutputContract } from './outputs.js';
import { containerOutputContract, outputContract } from './outputs.js';
import { hasSecureOutput } from './secure.js';
import type { Expr, ExprSegment, TemplateMode } from './expr.js';
import { infixOperatorHint, interpolationMode, parseExpr, restoreEscapes } from './expr.js';
import { getActivity, timeoutApplies } from '../catalog/registry.js';
import type { ActivityCatalog } from '../catalog/types.js';
import { GET_METADATA_ACTIVITY_TYPE } from '../catalog/types.js';
import { activityNodeErrors } from './activity-config-check.js';
import { MAX_CONFIG_DEPTH } from './limits.js';
import type { ExpressionTrace } from './expression-trace.js';
import {
  EXECUTE_PIPELINE_ACTIVITY_TYPE,
  FAIL_ACTIVITY_TYPE,
  FILTER_ACTIVITY_TYPE,
  FILTER_RESULT_OUTPUT,
  AGENT_TASK_ACTIVITY_TYPE,
  COPY_ACTIVITY_TYPE,
  SCRIPT_ACTIVITY_TYPE,
  COPY_FILES_ACTIVITY_TYPE,
  IF_ACTIVITY_TYPE,
  IF_BRANCH_TRUE,
  IF_BRANCH_FALSE,
  LLM_CALL_ACTIVITY_TYPE,
  SWITCH_ACTIVITY_TYPE,
  SWITCH_DEFAULT_BRANCH,
  WAIT_ACTIVITY_TYPE,
  WEB_ACTIVITY_TYPE,
  WEBHOOK_ACTIVITY_TYPE,
  isReturnValueNode,
  isVariableWriterType,
  RETURN_VALUE_TYPES,
  variableWriteOp,
  type ReturnValueType,
} from '../catalog/types.js';
import {
  findLlmMessagesRowIndex,
  llmCaptureSurfaceSchema,
  llmConversationSurfaceSchema,
  llmOutputSchemaSchema,
  llmStructuredOutputSurfaceSchema,
  llmToolDefSchema,
  llmToolsSurfaceSchema,
  lowerOutputSchema,
} from '../catalog/llm-config.js';
import {
  copyKeyColumnIssues,
  copyTableOptionIssue,
  copyMappingShapeIssues,
  copySkipIncompatibleIssue,
  copyVerifyConsistencyIssue,
  preCopyScriptIssue,
} from '../catalog/copy-config.js';
import { scriptBlockIssues } from '../catalog/script-config.js';
import type { GetMetadataField } from '../catalog/get-metadata-config.js';
import {
  GET_METADATA_FIELD_TITLES,
  untickedGetMetadataFields,
} from '../catalog/get-metadata-config.js';
import {
  inlineDatasetConfigIssues,
  inlineLiteralIssue,
  inlineRowsContentIssue,
  inlineSourceKindsFor,
} from '../catalog/dataset-config.js';
import { copyFilesIncrementalIssues } from '../catalog/copy-files-config.js';
import { SecretRefSchema, isSecretRef } from '../schemas/secret-ref.js';
import type { ContainerKind, Output } from '../schemas/pipeline.js';
import type { EvalIn, FnSpec, SigType } from './functions.js';
import {
  FUNCTIONS,
  MAX_ARRAY_ELEMENTS_TOTAL,
  MAX_PATH_DEPTH,
  argSigAt,
  arity,
  assignableTo,
  checkArgTypes,
  isPlainObject,
  listFunctions,
  matchesSig,
  sigOfDeclared,
  toStr,
  typeName,
  utf8ByteLength,
} from './functions.js';

// ---------------------------------------------------------------------------
// The `${...}` parameter language (ported from lib/pipeline.py's S3.1 resolver).
//
// The GRAMMAR (parser + AST) lives in `expr.ts`; this module is the EVALUATOR
// (`substitute`) + the static checker (`validateRefs`/`validateDoc`) built on
// it. Both read the one parser, so they can never disagree on what an
// expression means. There is NO `eval` and NO `new Function` anywhere:
// `${__import__(...)}` is simply an unknown function reference that RAISES.
//
// The security-critical property is INERTNESS — substitution scans a string
// ONCE and never rescans a replacement, so a resolved value that itself
// contains `${...}` is emitted literally (the no-injection guarantee). See
// `substitute`.
// ---------------------------------------------------------------------------

// The config-tree depth cap lives in a leaf module (`limits.ts`) so a module
// `params.ts` imports can share it without an import cycle; re-exported here
// for its existing importers.
export { MAX_CONFIG_DEPTH } from './limits.js';

/**
 * Closed field set readable via `${run.<field>}`. SSOT — extend here only.
 *
 * Reconciled to spec #6's names at E3 (its spike-hardened "SSOT bug (must fix)"):
 * the run id is `runId`, not `id`, and `startedAt` now exists — before this the
 * spec's own dynamic-filename example (`file_${params.env}_${run.runId}.json`)
 * was REJECTED by the shipped resolver.
 *
 * `run.id` is RENAMED, not aliased. The set is documented as closed, so carrying
 * two spellings of one field would be precisely the drift this fixes; no doc,
 * fixture or seed used the old spelling.
 *
 * `pipelineVersionId`/`triggerId` are kept beyond the spec's line-50 table (which
 * lists `runId, startedAt, parentRunId?, attempt`): they already worked, and
 * removing a live field is a bigger break than documenting the deviation. The
 * spec is amended to match. `attempt` awaits #1 D4 (retry) — there is no attempt
 * fact to read until a retry can happen.
 */
export const RUN_FIELDS = [
  'runId',
  'startedAt',
  'pipelineVersionId',
  'triggerId',
  'parentRunId',
] as const;

/**
 * The CLOSED `${trigger.<field>}` field set (#5 S12). `triggerId`/`scheduledTime`
 * are strings (nullable at run time — a manual/child run carries neither, and a
 * null throws only under deep addressing, exactly as the nullable `run` fields
 * do). `body` is the fire payload, typed `json` so `${trigger.body.x}` deep-walks
 * as the runtime-validated escape hatch (E7) rather than a static shape.
 */
export const TRIGGER_FIELDS = ['triggerId', 'scheduledTime', 'body'] as const;

/**
 * The CONTEXT-SCOPED `${trigger.<field>}` extension (#5 S11b): a fired tumbling
 * window's bounds `[windowStart, windowEnd)` (ISO-8601 UTC strings). NOT in
 * `TRIGGER_FIELDS` because they are not globally readable — the spec scopes them
 * to "tumbling-window-bound pipelines", and the one save-time surface where that
 * binding is a KNOWN fact is the tumbling trigger's own param bindings (a
 * pipeline doc does not know its triggers at save; triggers reference pipelines,
 * are created later, and change mode). So — mirroring ADF, whose
 * `@trigger().outputs.windowStartTime` is usable only in the trigger's
 * parameter mapping — these fields are legal ONLY where `ScanScope.
 * windowFieldsInScope` is set: a tumbling trigger's param bindings
 * (`validateTriggerBindings` with `windowFields: true`). A node config or a
 * non-tumbling binding is refused at save with a message naming this rule,
 * never accepted-then-null on a manual/schedule run. At RUN time `triggerRoot`
 * carries them unconditionally (null when the fire had none) — the fail-soft
 * backstop for a pre-gate stored row, same as `scheduledTime` on a manual fire.
 */
export const TRIGGER_WINDOW_FIELDS = ['windowStart', 'windowEnd'] as const;

/**
 * A value that ISN'T THERE — a distinct error so `default()` (the one rescuing
 * function) can treat data absence as "use the fallback" while a typo'd param,
 * an out-of-scope `item` or a wrong SHAPE stays a hard error. Internal to this
 * module (`EvalIn.soft` hands the catalog a yes/no, never the class).
 *
 * RENAMED from `MissingNodeOutputError` at #6 E7: it now also covers a missing
 * key or an out-of-range index anywhere a deep path walks — including into a
 * `json` param or a bound `item`, neither of which is a node output — so the old
 * name would have lied about three of its four sites.
 *
 * The line this class draws is DATA ABSENCE vs DOC DEFECT, and it is what E3/E4
 * were actually reasoning about when they refused to route a status race or an
 * unbound `item` through it: `default()` must rescue a value the data legitimately
 * may not carry, and must NEVER mask a defect whose fix is to edit the doc.
 */
class MissingValueError extends SubstituteError {
  constructor(message: string) {
    super(message);
    this.name = 'MissingValueError';
  }
}

// --- the closed pure-function allowlist --------------------------------------
//
// The catalog itself (one entry per fn, plus the eager/special calling
// convention and the per-fn type signatures) is `functions.ts` — #6 E4. This
// module is its only consumer: the evaluator below reads a spec's `call`/
// `lambdaArgs`, and the static checker reads `lambdaArgs`/`staticSoftArg`, so
// neither special-cases a function by NAME.

// --- reference shape (segments are the SSOT — `source` is never re-parsed) ---

/**
 * A ref's LEADING field names — the run of plain `.field` segments before the
 * first `[]` index, which is the region a namespace root can occupy.
 *
 * `segments` — not `source` — is the structural SSOT: a quoted index like
 * `m['b.c']` is ONE segment but TWO dot-parts, so splitting `source` on `.`
 * would disagree with the grammar on the doc's own meaning.
 */
function leadingFields(segments: ExprSegment[]): string[] {
  const names: string[] = [];
  for (const seg of segments) {
    if (seg.kind !== 'field') break;
    names.push(seg.name);
  }
  return names;
}

/**
 * What a reference NAMES, and how many leading segments say it (#6 E7).
 *
 * ONE answer to "where does the root end", read by all THREE consumers —
 * `resolveRef` (run), `checkExprStatic` (save) and `inferExprType` (E6). Before
 * E7 each re-derived it from its own `parts[0] === 'nodes' && parts.length === 4
 * && parts[2] === 'output'` predicate; E7 has to turn every one of those from
 * `=== N` into `>= N` (a root may now carry a deep TAIL), and three copies of one
 * new invariant is exactly the drift `typing.test.ts`'s "inference MUST agree
 * with checkExprStatic" test exists to catch.
 *
 * The root region is FIELDS ONLY: `leadingFields` stops at the first index, so
 * `${nodes[params.i].output.x}` matches nothing here and is refused outright. A
 * DYNAMIC output name would defeat the declared-name check (which is only
 * enforceable against a literal), and a dynamic namespace or node id is
 * meaningless. Consequence, recorded: an output name containing `.`/`[`/`]` stays
 * unaddressable — as it was before E7, since the grammar reserves those chars.
 */
type RefRoot =
  | { kind: 'item'; arity: 1 }
  | { kind: 'params'; name: string; arity: 2 }
  // #844 V2 — `${vars.<name>}`: a declared pipeline variable. Unlike a node
  // output it needs no availability check: a variable is seeded from its
  // declared default before anything dispatches, so it always has a value.
  | { kind: 'vars'; name: string; arity: 2 }
  // #844 GL3 — `${global.<name>}`: a workspace global parameter. The run reads
  // the value its `run.started` event logged (spec GL-D3), never the live table.
  | { kind: 'global'; name: string; arity: 2 }
  | { kind: 'nodeOutput'; id: string; name: string; arity: 4 }
  | { kind: 'nodeStatus'; id: string; arity: 3 }
  | { kind: 'run'; field: string; arity: 2 }
  | { kind: 'trigger'; field: string; arity: 2 }
  // #2 L10a — `${tool.args.<name>}`: a model-supplied tool-call argument, bound
  // ONLY while an llm_call tool expression evaluates (`evalToolExpression`).
  // Context-scoped like `${trigger.windowStart}` (S11b): save-time legality is
  // `scope.toolArgTypes` presence, run-time binding is `Env.toolArgs`.
  | { kind: 'tool'; name: string; arity: 3 };

function refRoot(fields: string[]): RefRoot | null {
  const [ns, a, b, c] = fields;
  if (ns === 'item') return { kind: 'item', arity: 1 };
  if (ns === 'params' && fields.length >= 2) return { kind: 'params', name: a as string, arity: 2 };
  if (ns === 'vars' && fields.length >= 2) return { kind: 'vars', name: a as string, arity: 2 };
  if (ns === 'global' && fields.length >= 2) return { kind: 'global', name: a as string, arity: 2 };
  if (ns === 'nodes' && fields.length >= 4 && b === 'output') {
    return { kind: 'nodeOutput', id: a as string, name: c as string, arity: 4 };
  }
  if (ns === 'nodes' && fields.length >= 3 && b === 'status') {
    return { kind: 'nodeStatus', id: a as string, arity: 3 };
  }
  if (ns === 'run' && fields.length >= 2) return { kind: 'run', field: a as string, arity: 2 };
  if (ns === 'trigger' && fields.length >= 2)
    return { kind: 'trigger', field: a as string, arity: 2 };
  // `${tool}` / `${tool.args}` (too short) fall through to `null` — an
  // unresolvable reference, matching every other under-specified root.
  if (ns === 'tool' && fields.length >= 3 && a === 'args') {
    return { kind: 'tool', name: b as string, arity: 3 };
  }
  return null;
}

/**
 * The path-length defect in a ref, or `null`. Both halves of the rule read this
 * (`resolveRef` throws it, `checkExprStatic` accumulates it), so save and run can
 * never disagree about which paths are too deep. See `MAX_PATH_DEPTH` for why the
 * cap is not decorative.
 */
function pathDepthDefect(expr: Extract<Expr, { kind: 'ref' }>): string | null {
  if (expr.segments.length <= MAX_PATH_DEPTH) return null;
  return (
    `\${${expr.source.slice(0, 40)}…}: reference path is too deep ` +
    `(${expr.segments.length} segments, max ${MAX_PATH_DEPTH})`
  );
}

// --- the evaluator ----------------------------------------------------------

/**
 * The evaluation scope: the run's facts (`ctx`) plus the LEXICAL binding of
 * `item` (#6 E4).
 *
 * `item` rides here rather than on `SubstitutionContext` because it is lexical,
 * not a run fact: it exists only inside a `filter`/`map`/`count` lambda arg, and
 * a nested array form must REBIND it for its own elements (spec #6 Round-2 M1:
 * "the nearest enclosing iteration binds it"). A child `Env` is created per
 * element, so the reducer's purity is untouched — nothing is mutated.
 *
 * The box (`{ value }`) distinguishes "bound to `undefined`" from "not bound".
 * When #4 A4 lands, a `foreach` body seeds this same field.
 */
interface Env {
  ctx: SubstitutionContext;
  item?: { value: unknown };
  /**
   * #2 L10a — the `${tool.args.*}` binding, present ONLY while a tool
   * expression evaluates (`evalToolExpression`). Lexical like `item`: it is not
   * a run fact, it exists only inside one tool call's evaluation. The validated
   * argument object (every declared parameter present — optionals as `null`,
   * per `validateStructuredOutput`'s present-null contract).
   */
  toolArgs?: Record<string, unknown>;
  /**
   * Elements materialised so far by THIS field's evaluation. Shared by every
   * child Env (the object is passed by reference, deliberately), so nesting
   * cannot escape it — see `charge`.
   */
  budget: { spent: number };
  /**
   * #1567 OR36 A2 — where this field's evaluation records each reference it
   * resolved, by source text (`nodes.a.output.rows[0].n` → `20`), for the run
   * log's expression record. Shared by reference, like `budget`. Absent when
   * the caller records nothing, and inside a lambda (`inLambda`), whose `item`
   * is rebound per element and so has no single value to record.
   */
  operands?: Record<string, unknown>;
  inLambda?: boolean;
}

/**
 * A fresh evaluation scope for one field. `item` seeds the `${item}` binding for
 * a #4 A4 `foreach` body — lexical, so it rides on `Env` (not `SubstitutionContext`,
 * per the settled decision at the `RefRoot`/`item` note above). A nested
 * `filter`/`map`/`count` lambda still rebinds `item` in its own child `Env`, so
 * the NEAREST enclosing iteration binds it.
 */
function newEnv(
  ctx: SubstitutionContext,
  item?: { value: unknown },
  operands?: Record<string, unknown>,
): Env {
  return {
    ctx,
    ...(item !== undefined ? { item } : {}),
    ...(operands !== undefined ? { operands } : {}),
    budget: { spent: 0 },
  };
}

/**
 * Charge an array flowing through the evaluation against the per-field budget.
 *
 * The per-array cap bounds ONE array; this bounds the whole field. Without it
 * `${length(map(range(0,10000), range(0,10000)))}` allocates 10^8 elements while
 * every individual array sits exactly AT the cap — the per-array check cannot
 * see the product. Called from `evalExpr`, the one node every value passes
 * through, so no fn can forget it and a fn added later inherits the bound free.
 */
function charge(env: Env, out: unknown): void {
  if (!Array.isArray(out)) return;
  env.budget.spent += out.length;
  if (env.budget.spent > MAX_ARRAY_ELEMENTS_TOTAL) {
    throw new SubstituteError(
      `expression materialises too many array elements ` +
        `(over ${MAX_ARRAY_ELEMENTS_TOTAL} in one field)`,
    );
  }
}

/**
 * Resolve a reference: its ROOT (a run fact or the lexical `item`), then the
 * deep `[]`/`.` TAIL over that value (#6 E7).
 */
function resolveRef(expr: Extract<Expr, { kind: 'ref' }>, env: Env): unknown {
  const root = refRoot(leadingFields(expr.segments));
  if (root === null) throw new SubstituteError(`unresolvable reference \${${expr.source}}`);
  const tooDeep = pathDepthDefect(expr);
  if (tooDeep !== null) throw new SubstituteError(tooDeep);
  const value = resolveRoot(expr, root, env);
  const out = walkPath(value, expr.segments.slice(root.arity), env, expr.source);
  if (env.operands !== undefined && env.inLambda !== true && !(expr.source in env.operands)) {
    env.operands[expr.source] = out;
  }
  return out;
}

/** The root value a reference names, before any deep addressing. */
function resolveRoot(expr: Extract<Expr, { kind: 'ref' }>, root: RefRoot, env: Env): unknown {
  const ctx = env.ctx;
  switch (root.kind) {
    // `${item}` / `${item.<path>}` (#6 E4) — bound ONLY inside a lambda arg.
    //
    // A bare `${item}` (no path) is the element itself: `filter(params.nums,
    // greater(item, 5))` over a scalar array is the spec's own v1 shape.
    //
    // Unbound is a plain `SubstituteError`, never `MissingValueError`:
    // `default()` catches the latter, so routing an out-of-scope `item` through
    // it would let `${default(item.x, 'fb')}` silently return the fallback for
    // what is really a scope error. Same reasoning as E3's status refusal.
    case 'item': {
      if (env.item === undefined) {
        throw new SubstituteError(
          `\${${expr.source}}: 'item' is only bound inside a filter/map/count ` +
            'predicate or a foreach body — it has no value here',
        );
      }
      return env.item.value;
    }
    case 'params': {
      if (!Object.prototype.hasOwnProperty.call(ctx.params, root.name)) {
        throw new SubstituteError(`unknown param reference \${params.${root.name}}`);
      }
      return ctx.params[root.name];
    }
    // #844 V2 — a plain `SubstituteError`, never `MissingValueError`: every
    // declared variable is seeded from its default, so an unknown one is an
    // authoring error, and `default()` must not turn it into a silent fallback.
    case 'vars': {
      if (!Object.prototype.hasOwnProperty.call(ctx.variables, root.name)) {
        throw new SubstituteError(`unknown variable reference \${vars.${root.name}}`);
      }
      return ctx.variables[root.name];
    }
    // #844 GL3 — a plain `SubstituteError` too: the run holds a snapshot of
    // exactly the globals its version reads, so an unknown one is an authoring
    // error, never a value `default()` may paper over.
    case 'global': {
      if (!Object.prototype.hasOwnProperty.call(ctx.globals, root.name)) {
        throw new SubstituteError(`unknown global parameter reference \${global.${root.name}}`);
      }
      return ctx.globals[root.name];
    }
    case 'nodeOutput': {
      const outs = ctx.nodeOutputs[root.id];
      if (outs === undefined || !Object.prototype.hasOwnProperty.call(outs, root.name)) {
        throw new MissingValueError(`unknown node output \${nodes.${root.id}.output.${root.name}}`);
      }
      return outs[root.name];
    }
    // `${nodes.<id>.status}` (#6 E3 T6) — the ADF `@activity().Status` fan-in/OR
    // handle. Its vocabulary is the TERMINAL set only.
    //
    // Both refusals below are plain `SubstituteError`s, NEVER `MissingValueError`:
    // `default()` catches that one, so routing through it would let
    // `${default(nodes.a.status, 'none')}` silently return "none" for a real
    // dispatch race or a typo'd node id — reporting a verdict the run never
    // reached. A status either IS settled or the expression is wrong.
    case 'nodeStatus': {
      const status = ctx.nodeStatuses[root.id];
      if (status === undefined) {
        throw new SubstituteError(`\${nodes.${root.id}.status}: no node '${root.id}' in this run`);
      }
      if (!TERMINAL_NODE.has(status)) {
        throw new SubstituteError(
          `\${nodes.${root.id}.status}: node '${root.id}' has not settled here — a status is ` +
            `readable only once it is success/failure/skipped`,
        );
      }
      return status;
    }
    case 'run': {
      if (!Object.prototype.hasOwnProperty.call(ctx.run, root.field)) {
        throw new SubstituteError(`unknown run field \${run.${root.field}}`);
      }
      return ctx.run[root.field];
    }
    // `${trigger.<field>}` (#5 S12) — the fire-time trigger context. `buildCtx`
    // always populates every TRIGGER_FIELDS name (null where the fire carried
    // none), so a plain `SubstituteError` here means the AUTHOR named a field
    // that does not exist — never a data-absence `default()` should rescue.
    case 'trigger': {
      if (!Object.prototype.hasOwnProperty.call(ctx.trigger, root.field)) {
        throw new SubstituteError(`unknown trigger field \${trigger.${root.field}}`);
      }
      return ctx.trigger[root.field];
    }
    // `${tool.args.<name>}` (#2 L10a) — bound only inside `evalToolExpression`.
    // Both refusals are plain `SubstituteError`s, never `MissingValueError`:
    // an unbound `tool` is a scope error and an undeclared name is a doc error
    // (save-time scoping enforces both) — `default()` must not rescue either.
    case 'tool': {
      if (env.toolArgs === undefined) {
        throw new SubstituteError(
          `\${${expr.source}}: 'tool' is only bound inside an llm_call tool expression — ` +
            'it has no value here',
        );
      }
      if (!Object.prototype.hasOwnProperty.call(env.toolArgs, root.name)) {
        throw new SubstituteError(
          `\${tool.args.${root.name}}: this tool declares no parameter named '${root.name}'`,
        );
      }
      return env.toolArgs[root.name];
    }
  }
}

// --- the deep walk (#6 E7) — the runtime-validated escape hatch --------------
//
// Spec #6 L48/L111: deep `[]`/`.` into a `json`/`any` value is `any` — there is
// no static type to check it against (E4: `SigType` has no element type), so the
// walk IS the validation. ONE walk serves every root, so `item` (whose bespoke
// `.`-only walk E4 shipped) and a node output cannot drift.
//
// The walk is INERT: it SELECTS a sub-value of an already-resolved value and
// never re-parses it, so a deep-resolved `"${secret}"` is still emitted
// literally. It is also READ-ONLY — it never assigns — so there is no
// prototype-pollution vector.
//
// The error CLASS carries the rule (see `MissingValueError`):
//   MISSING (rescuable by `default()`) — an absent own property, an out-of-range
//     index, or a step onto null/undefined: the data legitimately varies, and on
//     an untyped path `default()` is the author's ONLY tool.
//   SHAPE (plain, never rescued) — a field on a scalar or an array, an index into
//     a scalar, or a nonsense index: the DOC is wrong, and masking that would
//     hide a defect whose fix is to edit the doc.

/** Walk `tail` over `start`. `tail` is `[]` for an ordinary (non-deep) ref. */
function walkPath(start: unknown, tail: ExprSegment[], env: Env, source: string): unknown {
  let cur = start;
  for (const seg of tail) {
    cur =
      seg.kind === 'field'
        ? stepField(cur, seg.name, source)
        : stepIndex(cur, evalExpr(seg.expr, env), source);
  }
  return cur;
}

/**
 * `.field` — an own property of a plain object.
 *
 * `hasOwnProperty`, NEVER `in`: `in` walks the PROTOTYPE CHAIN, so
 * `${x.constructor}` would hand back a real host function as resolved node
 * config, escaping the data model and defeating `toStr`'s string contract.
 *
 * The `typeof` and array guards are LOAD-BEARING, not defensive tidying — a
 * primitive BOXES, so `hasOwnProperty` alone says yes to host surface:
 *   - `hasOwnProperty('abc', 'length')` is TRUE (and `('abc')[0]` is 'a'), so
 *     without the `typeof` guard `${run.runId[0]}` resolves to 'r' and
 *     `${nodes.a.output.text.length}` to a number;
 *   - `hasOwnProperty([], 'length')` is TRUE, so without the array guard
 *     `${nodes.a.output.rows.length}` becomes an accidental alias for the
 *     catalog's `length()`.
 * A field NEVER applies to an array: `[]` is the one way to index one. This
 * narrows two accidental capabilities of E4's item walk (`${item.length}` and
 * `${item.0}`, neither designed, tested nor documented) — `[]`, which E7 adds, is
 * the designed form for both.
 */
function stepField(cur: unknown, name: string, source: string): unknown {
  if (cur === null || cur === undefined) {
    throw new MissingValueError(
      withFieldHint(
        `\${${source}}: has no field '${name}' — the value before it is ${
          cur === null ? 'null' : 'absent'
        }`,
        name,
      ),
    );
  }
  if (Array.isArray(cur)) {
    throw new SubstituteError(
      withFieldHint(
        `\${${source}}: cannot read field '${name}' on an array — index it with ` +
          `[] (or use length()/first()/last())`,
        name,
      ),
    );
  }
  if (typeof cur !== 'object') {
    throw new SubstituteError(
      withFieldHint(
        `\${${source}}: cannot read field '${name}' — the value before it is a ` +
          `${typeof cur}, not an object`,
        name,
      ),
    );
  }
  if (!Object.prototype.hasOwnProperty.call(cur, name)) {
    throw new MissingValueError(withFieldHint(`\${${source}}: has no field '${name}'`, name));
  }
  return (cur as Record<string, unknown>)[name];
}

/**
 * #1553 — the run-time half of the tail-field operator rule. A version saved
 * before save refused `${item.score > 5}` still runs, and its field step fails
 * on the literal key `score > 5`; say what was meant. Only the message changes:
 * the error class (and so whether `default()` rescues it) is untouched, and a
 * key that really holds an operator still resolves above.
 */
function withFieldHint(message: string, name: string): string {
  const hint = infixOperatorHint(name);
  return hint === null ? message : `${message} (${hint})`;
}

/**
 * `[expr]` — an array index, or a dynamic/quoted object key (spec #6 L40-41).
 *
 * A null/undefined INDEX is refused rather than coerced: `toStr(null)` is `''`,
 * and a nullable field like `run.triggerId` is `null` on any run WITHOUT a
 * trigger (a child call_pipeline run, or a pre-S12 log), so
 * `${params.cfg[run.triggerId]}` would silently look up the own property `''`.
 * A null is never a key.
 */
function stepIndex(cur: unknown, idx: unknown, source: string): unknown {
  if (cur === null || cur === undefined) {
    throw new MissingValueError(
      `\${${source}}: cannot index — the value before it is ${cur === null ? 'null' : 'absent'}`,
    );
  }
  if (typeof idx !== 'number' && typeof idx !== 'string') {
    throw new SubstituteError(
      `\${${source}}: an index must be a number or a string, got ${
        idx === null ? 'null' : Array.isArray(idx) ? 'array' : typeof idx
      }`,
    );
  }
  // A non-finite number is refused for EVERY container shape, before the
  // array/object split — `String(Infinity)` is `'Infinity'`, so the object branch
  // would otherwise silently look up an own property spelled `Infinity`, which is
  // the same silent-wrong-key hazard the null refusal above exists to stop. It is
  // REACHABLE, not theoretical: `1e999` is valid JSON, so a `json` param or an
  // HTTP body carries `Infinity` straight through `JSON.parse` (E6 made `number`
  // mean FINITE at every other boundary for exactly this reason).
  if (typeof idx === 'number' && !Number.isFinite(idx)) {
    throw new SubstituteError(
      `\${${source}}: an index must be a finite number, got ${Number.isNaN(idx) ? 'NaN' : String(idx)}`,
    );
  }
  if (Array.isArray(cur)) {
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) {
      // `String`, not `JSON.stringify`: the latter renders a non-finite number as
      // `null`, so an Infinity index would report the baffling "got null".
      const got = typeof idx === 'string' ? `'${idx}'` : String(idx);
      throw new SubstituteError(
        `\${${source}}: an array index must be a non-negative whole number, got ${got}`,
      );
    }
    // Out of range is ABSENCE, not a doc defect — `default()` rescues it.
    if (idx >= cur.length) {
      throw new MissingValueError(
        `\${${source}}: index ${idx} is past the end of a ${cur.length}-element array`,
      );
    }
    return cur[idx];
  }
  if (typeof cur !== 'object') {
    throw new SubstituteError(
      `\${${source}}: cannot index into a ${typeof cur} — only an array or an object`,
    );
  }
  // A JSON object's keys are strings, so a number index addresses `{"0": …}`.
  // `String`, not `toStr`: `idx` is a string or a FINITE number by the guards
  // above, and `toStr` would coerce null/undefined to `''` — the silent-wrong-key
  // hazard those guards exist to refuse.
  const key = typeof idx === 'number' ? String(idx) : idx;
  if (!Object.prototype.hasOwnProperty.call(cur, key)) {
    throw new MissingValueError(`\${${source}}: has no field '${key}'`);
  }
  return (cur as Record<string, unknown>)[key];
}

/**
 * Evaluate one expression node and CHARGE its result against the budget.
 *
 * Charging wraps EVERY node — not just a call that returns an array — because
 * consuming an array is as much work as producing one: `sum(params.big)` scans
 * 10k elements and returns a scalar, so charging only array-shaped RESULTS of
 * CALLS would let `add(sum(a), add(sum(b), …))`, or a re-resolved array inside a
 * lambda (`count(a, contains(b, item))`, which resolves `b` once PER ELEMENT),
 * do the work the budget claims to bound while spending nothing. Charging at the
 * one node every value passes through keeps the bound honest: an array is
 * charged each time it is resolved OR produced.
 */
function evalExpr(expr: Expr, env: Env): unknown {
  const out = evalExprInner(expr, env);
  charge(env, out);
  return out;
}

function evalExprInner(expr: Expr, env: Env): unknown {
  switch (expr.kind) {
    case 'str':
    case 'num':
    case 'bool':
      return expr.value;
    case 'ref':
      return resolveRef(expr, env);
    case 'call': {
      const spec = FUNCTIONS[expr.name];
      if (spec === undefined) {
        throw new SubstituteError(`unknown function '${expr.name}' (allowed: ${allowedFnNames()})`);
      }
      checkArity(expr.name, spec, expr.args.length);
      try {
        return spec.call === 'special'
          ? spec.run(expr.args, evalIn(env))
          : callEager(expr.name, spec, expr.args, env);
      } catch (err) {
        if (err instanceof SubstituteError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        throw new SubstituteError(`function '${expr.name}' failed: ${msg}`);
      }
    }
  }
}

/** Resolve every arg, type-check against the signature, then apply. */
function callEager(
  name: string,
  spec: Extract<FnSpec, { call: 'eager' }>,
  args: Expr[],
  env: Env,
): unknown {
  const values = args.map((a) => evalExpr(a, env));
  checkArgTypes(name, spec, values);
  return spec.impl(values);
}

/**
 * The evaluator handed to a `special` fn. `soft` keeps the try/catch — and so
 * `MissingValueError` itself — PRIVATE to this module: the catalog gets a
 * yes/no answer instead of an error class, so `functions.ts` never imports back.
 */
function evalIn(env: Env): EvalIn {
  return {
    eval: (e) => evalExpr(e, env),
    soft: (e) => {
      try {
        return { ok: true, value: evalExpr(e, env) };
      } catch (err) {
        if (err instanceof MissingValueError) return { ok: false };
        throw err;
      }
    },
    // A fresh child Env per element: `item` is rebound, never mutated, so a
    // nested array form shadows its parent and nothing leaks to a sibling arg.
    withItem: (e, item) => evalExpr(e, { ...env, item: { value: item }, inLambda: true }),
    utcNow: () => env.ctx.utcNow,
  };
}

function allowedFnNames(): string {
  return listFunctions().join(', ');
}

function checkArity(name: string, spec: FnSpec, got: number): void {
  const { min, max } = arity(spec);
  if (got < min || (max !== null && got > max)) {
    throw new SubstituteError(
      `function '${name}' arity: expected ${arityText(min, max)}, got ${got}`,
    );
  }
}

function arityText(min: number, max: number | null): string {
  if (max === null) return `${min}+`;
  return max === min ? `${min}` : `${min}-${max}`;
}

// --- substitute (the security-critical inert single pass) -------------------

/**
 * Resolve every `${...}` in `value`. INERT SINGLE PASS: a string is scanned
 * once and each `${...}` is replaced with its resolved value; a replacement is
 * NEVER rescanned, so a resolved value containing `${...}` is emitted literally
 * (the no-injection guarantee). `$${` emits a literal `${`. An unterminated /
 * malformed `${` THROWS (never a silent literal).
 *
 * Type preservation: a WHOLE-string ref (`"${params.count}"`) keeps the native
 * type (number/bool/object/array); an EMBEDDED ref (`"n=${x}"`) coerces to
 * string. Arrays/objects recurse deterministically (object keys sorted). A
 * non-string scalar passes through untouched.
 */
export function substitute(
  value: unknown,
  ctx: SubstitutionContext,
  depth = 0,
  // The `${item}` binding for a #4 A4 `foreach` body, threaded UNCHANGED through
  // every recursion so a nested config value (`{a: {b: "${item}"}}`) sees the same
  // element as a top-level one. Undefined everywhere except a foreach child's
  // dispatch → `${item}` throws "only bound inside …" (the pre-A4 behaviour).
  item?: { value: unknown },
  // #1567 OR36 A2 — when given, each `${}` field this call resolves records its
  // template, value and operands in `trace.into`, keyed by its path under
  // `trace.path`. The same evaluation that produces the value records it.
  trace?: { into: ExpressionTrace; path: string },
): unknown {
  // Bound the config-TREE recursion so a pathologically nested config raises a
  // clean `SubstituteError` a node-failure catch handles, never a raw stack
  // overflow (the RUN half of #537; the SAVE half is `scan`/`scanSecretSinks`).
  if (depth > MAX_CONFIG_DEPTH) {
    throw new SubstituteError(`config nested too deep (over ${MAX_CONFIG_DEPTH} levels)`);
  }
  if (Array.isArray(value)) {
    return value.map((v, i) =>
      substitute(v, ctx, depth + 1, item, trace && { ...trace, path: `${trace.path}[${i}]` }),
    );
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = substitute(
        (value as Record<string, unknown>)[key],
        ctx,
        depth + 1,
        item,
        trace && { ...trace, path: trace.path === '' ? key : `${trace.path}.${key}` },
      );
    }
    return out;
  }
  if (typeof value !== 'string') return value;

  // Classify via the shared SSOT (#6 E2), so the evaluator and the static
  // checkers can never disagree on a field's mode. An unterminated opener (no
  // matching top-level `}`) is a typo — RAISE (never leave it a silent literal).
  // The classifier only REPORTS it; raising is this caller's policy.
  const mode = interpolationMode(value);
  if (mode.unterminatedAt !== null) {
    throw new SubstituteError(
      `unterminated \${...} reference in ${JSON.stringify(value)} ` +
        '(write $${ for a literal ${)',
    );
  }

  // Deliberately NOT trimmed: mode is decided on the field AS WRITTEN. The
  // canonical trim of spec #6 Round-2 I1 belongs to whole-value-REQUIRED fields
  // only (`validateWholeValue` / `evalExitWhen`) — trimming here would silently
  // re-type `"${x}\n"`, a normal template, and eat the newline.
  if (mode.mode === 'literal') return restoreEscapes(mode.scanned);

  // ONE Env — and so ONE element budget — for the whole field: a field with
  // several embedded refs must not get a fresh allowance per `${}`.
  const operands: Record<string, unknown> | undefined = trace && {};
  const env = newEnv(ctx, item, operands);
  const recorded = <T>(out: T): T => {
    if (trace !== undefined && operands !== undefined) {
      trace.into[trace.path] = { template: value, value: out, operands };
    }
    return out;
  };

  if (mode.mode === 'whole') {
    // Whole-value → preserve the resolved value's native type.
    const out = evalExpr(parseExpr(mode.body), env);
    return recorded(typeof out === 'string' ? restoreEscapes(out) : out);
  }

  // Embedded ref(s) → coerce each to string. Walking the SCANNED (protected)
  // string once and splicing in each match's resolved value keeps this pass
  // inherently inert — a resolved value is never itself rescanned. The offsets
  // index `mode.scanned`, never `value`.
  let result = '';
  let cursor = 0;
  for (const m of mode.matches) {
    result += mode.scanned.slice(cursor, m.start);
    result += toStr(evalExpr(parseExpr(m.body), env));
    cursor = m.end + 1;
  }
  result += mode.scanned.slice(cursor);
  return recorded(restoreEscapes(result));
}

// --- whole-value-REQUIRED fields (#6 E2) ------------------------------------
//
// A field where an embedded expression is not a choice but a BUG: the result can
// only ever be a STRING, so a boolean condition is never boolean-true. Spec #6's
// list: `exitWhen` (live today), `if.condition` / `foreach.items` / `switch` case
// selectors / `filter` predicates (#4).
//
// The rule needs BOTH halves — save-time (`validateWholeValue`: the canvas
// badge, and the write path, which refuses such a doc as of #444) and run-time
// (`wholeValueDefect`, binding: the reducer, since rows written before that gate
// never passed through save-time validation). Both read `defectOf` so the two
// halves can never word or judge the rule differently.

/**
 * The MODE defect in a whole-value-required field, or `null` if it is a proper
 * whole-value `${expr}`.
 *
 * `null` ALSO for an unterminated `${`: that is a GRAMMAR defect, and the grammar
 * scan already reports it precisely (`scan` at save time, `substitute` at run
 * time). Owning it here too would double-report it at save and mislabel it as a
 * mode defect at run time.
 *
 * `noun` names the field in the diagnostic (`exitWhen`, `condition`, `items`).
 */
function defectOf(mode: TemplateMode, noun: string): string | null {
  if (mode.unterminatedAt !== null) return null; // grammar's to report, not ours
  if (mode.mode === 'literal') return `${noun} must be a \${...} expression`;
  if (mode.mode === 'interpolated') {
    return (
      `${noun} must be a whole-value \${...} expression — text around the braces ` +
      'makes it an interpolated STRING, so a boolean result silently becomes ' +
      '"true"/"false" and never compares equal to a boolean'
    );
  }
  return null;
}

/**
 * The whole-value defect in `value`, or `null` if it is well-formed (or carries
 * an unterminated `${`, which the grammar reports). For the RUN-TIME half of the
 * rule, which throws rather than accumulating — see `reduce.ts` `evalExitWhen`.
 *
 * This is where spec #6 Round-2 I1's canonical trim lives: mode is decided AFTER
 * trimming, so a stray space or newline cannot demote a boolean to the string
 * `"true"`. Deliberately SCOPED here rather than applied inside `substitute`:
 * trimming every field would silently re-type `"${x}\n"` — an ordinary template
 * — and eat the newline.
 *
 * RAIL: only ever call this on DOC TEXT, never on a `substitute` result —
 * pointing it at a resolved value would re-read data as template and break the
 * no-injection guarantee.
 */
export function wholeValueDefect(value: string, noun: string): string | null {
  return defectOf(interpolationMode(value.trim()), noun);
}

/**
 * SAVE-TIME half: report a whole-value-required defect into `errors`. Returns the
 * classified `whole` result (so the caller reads `body` without rescanning), or
 * `null` if the field was not a clean whole-value expression.
 *
 * NB the returned `scanned`/match offsets index the TRIMMED text, not `value` —
 * this classifies `value.trim()`. Read `body`; do not splice these offsets
 * against the original field.
 *
 * PRECONDITION: callers must also `scan` the field for grammar/ref errors — this
 * checks MODE only, and stays silent on an unterminated `${` so it is reported
 * exactly once (by `scan`).
 */
export function validateWholeValue(
  where: string,
  value: string,
  errors: string[],
  noun: string,
): Extract<TemplateMode, { mode: 'whole' }> | null {
  const mode = interpolationMode(value.trim());
  const defect = defectOf(mode, noun);
  if (defect !== null) {
    errors.push(`${where}: ${defect}`);
    return null;
  }
  return mode.mode === 'whole' ? mode : null; // non-whole + no defect = unterminated
}

/**
 * #2 L10a — evaluate an llm_call TOOL EXPRESSION against the model-supplied,
 * schema-validated call arguments. The RUN-TIME half of the tool contract; the
 * save-time half is `scanLlmToolRefs` (whole-value + `${tool.args.*}`-only,
 * declared-name checked).
 *
 * The env binds ONLY `toolArgs` — `ctx` is EMPTY by construction, so a
 * run-state ref that slipped past save (`${params.x}`, `${run.runId}`, …)
 * throws its ordinary unknown-reference error rather than resolving. That is
 * what makes a v1 tool PURE + read-only (T11): the closed function catalog has
 * no side effects, and the env carries no run state, no I/O, no secrets.
 * `${item}` still binds inside a `filter`/`map`/`count` lambda over a tool-args
 * array (the `withItem` child-env spread carries `toolArgs` through).
 *
 * Whole-value REQUIRED, re-checked here (mirroring `filterFieldBody`): rows
 * written before the save gate existed never passed through it, and an
 * interpolated expression would coerce a non-string result to a string. Throws
 * `SubstituteError` on any defect; the caller (`executeLocalTool`, server)
 * turns it into an error tool_result for the model, never a node failure.
 */
export function evalToolExpression(expression: string, args: Record<string, unknown>): unknown {
  const defect = wholeValueDefect(expression, 'tool expression');
  if (defect !== null) throw new SubstituteError(defect);
  const mode = interpolationMode(expression.trim());
  // No defect yet NOT `whole` = an unterminated `${` (`defectOf` stays silent
  // on it at this layer). Fail LOUD rather than evaluate a broken body.
  if (mode.mode !== 'whole') {
    throw new SubstituteError('tool expression has an unterminated ${...} reference');
  }
  const env: Env = {
    ctx: {
      params: {},
      nodeOutputs: {},
      nodeStatuses: {},
      run: {},
      trigger: {},
      variables: {},
      globals: {},
    },
    toolArgs: args,
    budget: { spent: 0 },
  };
  return evalExpr(parseExpr(mode.body), env);
}

/**
 * #4 A8 — the composed `${filter(items, predicate)}` expression a `filter` control
 * node evaluates. A `filter` carries TWO whole-value `${}` config fields; their
 * bodies splice as the two arguments of the inert expression language's EXISTING
 * `filter(array, predicate)` closed-fn. This is the SINGLE SSOT for both halves:
 *  - RUN (`reduce.ts` `evalFilter`) passes the result to `substitute`, so the
 *    predicate re-evaluates per element with `${item}` bound (the fn's `withItem`),
 *    the array-element budget is charged ONCE (one `${}`/one `Env`), order is
 *    `Array.prototype.filter`'s, a non-array `items` / non-boolean predicate throw
 *    `SubstituteError` → `invalid_event`;
 *  - SAVE (`validateRefs`) scans this SAME string, so `checkExprStatic` gives the
 *    predicate (a `filter` `lambdaArg`) `${item}` scope while `items` (arg0) keeps
 *    only the outer/foreach scope — the field-aware `${item}` rule for free.
 *
 * Throws `SubstituteError` if either field is missing, non-string, empty, or not a
 * WHOLE-value `${}` (an embedded template like `"a${x}"` would splice as garbage).
 * On the SAVE path the SAME defects are reported first, with a per-field message,
 * by `validateFilterConfig` — this thrower is the run-time half (mirrors the
 * `wholeValueDefect` vs `validateWholeValue` split).
 *
 * RAIL: each body is one balanced whole-value expression. A body CAN contain a
 * top-level `,` (e.g. `${a, b}`), but that only splices a THIRD arg into the
 * fixed-arity (`minArgs:2`, non-variadic) `filter` call, which then fails LOUD at
 * both save (`checkArity`) and run — never a silent mis-parse. Never call on
 * resolved data (that would re-read output as template, breaking no-injection).
 */
export function composeFilterExpr(config: Record<string, unknown>): string {
  const args = FILTER_FIELDS.map((noun) => filterFieldBody(config[noun], noun));
  return `\${filter(${args.join(', ')})}`;
}

/**
 * A `filter` node's two config fields, IN ARGUMENT ORDER of the `filter(items,
 * predicate)` call `composeFilterExpr` builds. The order is load-bearing: it is
 * what maps a FIELD onto the catalog's `lambdaArgs`, and so onto `${item}` scope
 * (`filterFieldBindsItem`).
 */
const FILTER_FIELDS = ['items', 'predicate'] as const;

/**
 * Whether a `filter` node's config `field` binds `${item}` on its own — i.e. it
 * is a LAMBDA argument of the composed call, as the predicate is. Derived from
 * the catalog's `FUNCTIONS.filter.lambdaArgs` through {@link FILTER_FIELDS}
 * rather than naming `'predicate'`, so the save gate (`scanFilterRefs`) and the
 * picker (`availableRefs`) read one answer that cannot drift from the evaluator.
 * `items` binds `${item}` only through foreach membership, which is the
 * caller's separate half.
 */
function filterFieldBindsItem(field: string): boolean {
  const index = (FILTER_FIELDS as readonly string[]).indexOf(field);
  return index >= 0 && (FUNCTIONS['filter']?.lambdaArgs ?? []).includes(index);
}

/** Extract a filter field's whole-value `${}` body, or throw (run-time policy). */
function filterFieldBody(value: unknown, noun: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SubstituteError(
      `filter node has no '${noun}' — a filter needs a non-empty \${} ${noun} expression`,
    );
  }
  // Reuse the whole-value SSOT (`wholeValueDefect`), exactly as `evalIfBranch`
  // does — one "not whole-value" message shared across the control activities.
  const defect = wholeValueDefect(value, noun);
  if (defect !== null) throw new SubstituteError(defect);
  const mode = interpolationMode(value.trim());
  // No defect yet NOT `whole` = an unterminated `${` (`defectOf` stays silent on
  // it, leaving the grammar to the save-time scan — `scanFilterRefs`'s fallback).
  // Fail LOUD at run rather than splice a broken body.
  if (mode.mode !== 'whole') {
    throw new SubstituteError(`filter '${noun}' has an unterminated \${...} reference`);
  }
  return mode.body;
}

// --- resolveRunParams -------------------------------------------------------

/**
 * Resolve a run's params at run start (PURE): precedence is pipeline default <
 * caller override; each value is coerced to its declared `Param` type. A
 * required-unset param or a type mismatch THROWS `ParamResolveError`. An
 * override for an undeclared param THROWS.
 *
 * SECURITY: a SECRET-typed param is validated (required/label charset) but its
 * value is STRIPPED — it never enters the returned map, so it can never reach a
 * `SubstitutionContext.params`. Secret resolution is the executor's job (P3),
 * at the env sink, just-in-time — never through the `${}` language.
 */
export function resolveRunParams(
  doc: Pick<PipelineVersion, 'params'>,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  // LAST-WINS on duplicate names, deliberately left tolerant here: the WRITE
  // gate (`NewPipelineVersionSchema`, #458) refuses duplicate param names, so a
  // fresh doc can't reach this map with a collision. A pre-gate STORED row still
  // can (the read schema stays tolerant to keep it repairable), and last-wins is
  // the defined behaviour for those — not a silent bug to re-detect here.
  const byName = new Map<string, Param>();
  for (const p of doc.params) byName.set(p.name, p);

  for (const key of Object.keys(overrides)) {
    if (!byName.has(key)) {
      throw new ParamResolveError(`override for undeclared param '${key}'`);
    }
  }

  const out: Record<string, unknown> = {};
  for (const [name, p] of byName) {
    let value: unknown;
    if (Object.prototype.hasOwnProperty.call(overrides, name)) {
      value = overrides[name];
    } else if (Object.prototype.hasOwnProperty.call(p, 'default')) {
      value = p.default;
    } else if (p.required) {
      throw new ParamResolveError(`required param '${name}' has no value`);
    } else {
      continue; // optional, unset → absent
    }

    if (p.type === 'secret') {
      // NEVER echo the value: a misconfigured caller may have pasted a real
      // credential where a secret's LABEL belongs. Validate shape, then strip.
      if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(value)) {
        throw new ParamResolveError(
          `param '${name}': a secret's value must be a credential label ` +
            '(charset [A-Za-z0-9._-]{1,64}); it never enters substitution',
        );
      }
      continue; // stripped — never enters the substitution context
    }

    out[name] = coerce(name, p.type, value);
  }
  return out;
}

/**
 * #843 — what is wrong with a param's stored `default`, or `null` if nothing is.
 *
 * This does not MIRROR run-start resolution, it IS run-start resolution, run
 * over one param with no overrides. That distinction is the whole point: the
 * canvas row, the canvas badge and the server write gate all ask this one
 * question, so none of them can drift from `coerce` — an earlier client-side
 * copy of these rules needed a 26-row table asserting the two agreed, and a
 * table only catches a drift someone remembered to add a row for.
 *
 * The absent-`default` guard is load-bearing rather than an optimization:
 * `resolveRunParams` throws `required param '<name>' has no value` for a
 * required param with no default, which is a perfectly good declaration. Only a
 * param that HAS a default is making a claim this can falsify.
 *
 * `required` is deliberately NOT an early-out. `resolveRunParams` reads
 * `hasOwnProperty(p, 'default')` BEFORE `p.required`, so a required param
 * carrying a default resolves from that default and is never asked for a value —
 * a bad default fails at run exactly like an optional one's.
 *
 * PURE: `resolveRunParams` reads no clock and does no I/O, and the single-param
 * doc constructed here is local, so nothing observable escapes.
 */
export function paramDefaultDefect(p: Param): string | null {
  if (!Object.prototype.hasOwnProperty.call(p, 'default')) return null;
  try {
    resolveRunParams({ params: [p] }, {});
    return null;
  } catch (e) {
    // A non-`ParamResolveError` is a bug in the resolver, not a verdict about
    // the author's doc — never launder it into a validation issue.
    if (e instanceof ParamResolveError) return e.message;
    throw e;
  }
}

function coerce(
  name: string,
  type: Param['type'],
  value: unknown,
  // #844 V5 — `set_variable` reuses this coercion for a literal value, and its
  // errors must say "variable", not "param".
  // #1600 C12b — and a return value's, "return value".
  noun: 'param' | 'variable' | 'return value' = 'param',
): unknown {
  switch (type) {
    case 'number': {
      // Deliberately independent of `expr.ts`'s number-LITERAL grammar, which
      // this currently happens to match: that governs what an author may write
      // inside `${}`, this governs what an inbound param VALUE may be coerced
      // from. The two are free to diverge — don't merge them into one constant.
      //
      // FINITE, not merely `!isNaN` (#6 E6): `number` means finite everywhere
      // else in this engine (`matchesSig` has always enforced it on every fn
      // arg), and E6 types `${params.n}` from this very declaration. Accepting
      // `Infinity` here seeded a declared-`number` param that then FAILED its own
      // arg check at run — and it is reachable over HTTP, because `1e400` is
      // valid JSON and `JSON.parse` yields `Infinity`.
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) {
        // The regex has no exponent, but 310 digits overflow anyway — so the
        // finite check belongs on the RESULT, not on the shape of the input.
        const n = Number(value.trim());
        if (Number.isFinite(n)) return n;
      }
      throw new ParamResolveError(`${noun} '${name}': expected a finite number`);
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      if (value === 'true') return true;
      if (value === 'false') return false;
      throw new ParamResolveError(`${noun} '${name}': expected boolean`);
    }
    case 'string': {
      if (typeof value === 'string') return value;
      throw new ParamResolveError(`${noun} '${name}': expected string`);
    }
    case 'json':
      // A `json` param accepts any already-parsed structured value as-is.
      return value;
    case 'secret':
      // Handled (and stripped) by the caller; never reaches here.
      throw new ParamResolveError(`param '${name}': secret must not be coerced`);
  }
}

// --- JSON-replay safety (#547) ----------------------------------------------

/**
 * The studio run model is EVENT-SOURCED: `run.params` and (once S8 feeds it)
 * `${trigger.body}` land in the `run.started` / `run.triggerContext` events,
 * which are `JSON.stringify`-ed to persist and replayed to rebuild `RunState`.
 * `JSON.stringify` renders every non-finite number (`Infinity` / `-Infinity` /
 * `NaN`) as `null`, so a non-finite value that enters a durable, replayed
 * structure SILENTLY changes value on append→replay — a fidelity break
 * indistinguishable from an authored `null`. And a non-finite is reachable over
 * HTTP: `1e999` is valid JSON and `JSON.parse('{"x":1e999}')` yields
 * `{x: Infinity}`.
 *
 * So every param INGESTION boundary refuses a non-finite number at entry
 * (validate at system boundaries; never silently manufacture a lossy fact — the
 * same posture as `coerce`'s finite-`number` check above, and F13a's fail-open
 * contract). This is the ONE shared check every boundary reuses:
 * `jsonReplaySafetyErrors` collects one path-labelled error per offending number
 * (for the write schemas, which surface them as Zod issues → 400);
 * `assertJsonReplaySafe` throws the first as a `SubstituteError` (for the
 * fire-time resolution backstop, which every fire caller already maps:
 * manual→400, schedule/webhook→skip-and-log).
 *
 * ONLY numbers are inspected — a string (a `${}` expression or a literal),
 * boolean, `null`, or nested container is walked but never rejected on its own
 * account. `-0` and any finite magnitude (e.g. `1e308`) pass; only `NaN` and
 * `±Infinity` are refused. The tree walk is bounded by `MAX_CONFIG_DEPTH` (the
 * same axis the config walkers use), so a pathologically nested value is
 * reported, never a raw `RangeError`. The message is PATH-ONLY and never echoes
 * the numeric value: the manual fire route surfaces a resolved binding's message
 * in a client-facing 400 (`routes/triggers.ts`), whose contract is to never echo
 * a resolved value.
 */
export function jsonReplaySafetyErrors(where: string, value: unknown): string[] {
  const errors: string[] = [];
  walkReplaySafe(where, value, 0, errors);
  return errors;
}

function walkReplaySafe(where: string, value: unknown, depth: number, errors: string[]): void {
  if (depth > MAX_CONFIG_DEPTH) {
    errors.push(`${where}: config nested too deep (over ${MAX_CONFIG_DEPTH} levels)`);
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      errors.push(`${where}: non-finite number refused (cannot be durably replayed)`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => walkReplaySafe(`${where}[${i}]`, v, depth + 1, errors));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      walkReplaySafe(`${where}.${key}`, (value as Record<string, unknown>)[key], depth + 1, errors);
    }
  }
}

/**
 * Throwing form for the FIRE-TIME resolution backstop (boundary 3). A resolved
 * trigger binding (or, once S8 feeds it, a `${trigger.body}` passthrough) — or a
 * PRE-GATE stored literal that `substitute` passes through untouched — that came
 * to rest a non-finite number is refused BEFORE it can be frozen into a run's
 * params. Throws `SubstituteError`: the same class an unresolvable binding
 * throws, so every fire caller maps it with no new catch arm.
 */
export function assertJsonReplaySafe(where: string, value: unknown): void {
  const [first] = jsonReplaySafetyErrors(where, value);
  if (first !== undefined) {
    throw new SubstituteError(first);
  }
}

// --- variable writes (#844 V5) --------------------------------------------

/**
 * #844 V5 (spec V-D4) — how a `set_variable`/`append_variable` `value` field is
 * evaluated: its interpolation mode, classified on the field AS WRITTEN. NOT
 * trimmed, unlike the whole-value-REQUIRED fields (`validateWholeValue`):
 * `substitute`, which evaluates the value at run time, does not trim, so
 * `" ${vars.n} "` IS an interpolated string there, and a save-time verdict that
 * trimmed would accept a number write that fails every run. One classifier for
 * both halves. `null` for an unterminated `${`, which the grammar reports.
 */
export function variableValueMode(raw: string): 'literal' | 'whole' | 'interpolated' | null {
  const mode = interpolationMode(raw);
  return mode.unterminatedAt !== null ? null : mode.mode;
}

/**
 * #844 V5 (spec V-D4) — the text a LITERAL `value` (no `${}`) stands for:
 * `$${` escapes restored, exactly what `substitute` returns for it.
 */
export function variableLiteralText(raw: string): string {
  return restoreEscapes(interpolationMode(raw).scanned);
}

/**
 * #844 V5 (spec V-D4) — a `set_variable` value, resolved in `mode`, as the
 * variable's declared type, or why it cannot be. ONE rule for save (the literal
 * and interpolated cases, which are decided by the text alone) and run (every
 * case):
 *  - a whole-value `${expr}` keeps its native type and must already have the
 *    declared one — no silent conversion, so `"5"` for a `number` is a mismatch;
 *  - a literal is coerced as a param would be (`5` → 5, `true` → true), except
 *    that an `array` has no literal form and must be set from a whole-value `${}`;
 *  - an interpolated template (`a-${x}`) can only produce a string.
 * An `append` value is an untyped element and never comes here.
 */
export function coerceVariableValue(
  def: Pick<VariableDef, 'name' | 'type'>,
  mode: 'literal' | 'whole' | 'interpolated',
  resolved: unknown,
  // #1600 C12b — what the messages call the value (a return value reuses this).
  kind: 'variable' | 'return value' = 'variable',
): { ok: true; value: unknown } | { ok: false; error: string } {
  const noun = `${kind} '${def.name}'`;
  if (mode === 'whole') {
    return matchesSig(resolved, def.type)
      ? { ok: true, value: resolved }
      : { ok: false, error: `${noun}: expected ${articled(def.type)}, got ${typeName(resolved)}` };
  }
  if (mode === 'interpolated') {
    return def.type === 'string'
      ? { ok: true, value: resolved }
      : {
          ok: false,
          error:
            `${noun} is ${articled(def.type)}, but text around the \${...} makes the value ` +
            'a string — write the value as one whole-value ${...} expression',
        };
  }
  if (def.type === 'array') {
    return {
      ok: false,
      error: `${noun} is an array, which is set from a whole-value \${...} expression, not a literal`,
    };
  }
  try {
    return { ok: true, value: coerce(def.name, def.type, resolved, kind) };
  } catch (e) {
    if (e instanceof ParamResolveError) return { ok: false, error: e.message };
    throw e;
  }
}

function articled(type: string): string {
  return `${type === 'array' || type === 'object' ? 'an' : 'a'} ${type}`;
}

/**
 * #1600 OR41 C12b — one *Pipeline return value* row's value, resolved in `mode`,
 * as its type, or why it cannot be. ONE rule for save (literal and interpolated,
 * decided by the text) and run (every case), like `coerceVariableValue`, which
 * it reuses for String, Number and Boolean:
 *  - Array and Object take a whole-value `${}` of that kind, or JSON text of
 *    that kind (ADF types an array or an object in; a variable's array has no
 *    literal form, but a return value is typed per row, so its text is decided);
 *  - Null is always `null` (the save rules refuse a value on it);
 *  - an interpolated template can only produce a String.
 */
export function coerceReturnValue(
  key: string,
  type: ReturnValueType,
  mode: 'literal' | 'whole' | 'interpolated',
  resolved: unknown,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const noun = `return value '${key}'`;
  if (type === 'null') return { ok: true, value: null };
  if (type !== 'array' && type !== 'object') {
    return coerceVariableValue({ name: key, type }, mode, resolved, 'return value');
  }
  const isKind = (v: unknown) => (type === 'array' ? Array.isArray(v) : isPlainObject(v));
  if (mode === 'whole') {
    return isKind(resolved)
      ? { ok: true, value: resolved }
      : { ok: false, error: `${noun}: expected ${articled(type)}, got ${typeName(resolved)}` };
  }
  if (mode === 'interpolated') {
    return {
      ok: false,
      error:
        `${noun} is ${articled(type)}, but text around the \${...} makes the value a string — ` +
        'write the value as one whole-value ${...} expression',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(resolved));
  } catch {
    parsed = undefined;
  }
  return isKind(parsed)
    ? { ok: true, value: parsed }
    : {
        ok: false,
        error:
          `${noun} is ${articled(type)}: write JSON text such as ` +
          `${type === 'array' ? '[1, 2]' : '{"a": 1}'}, or one whole-value \${...} expression`,
      };
}

/** #1600 C12b — the fields a return value row may hold. */
const RETURN_VALUE_ROW_KEYS = new Set(['key', 'type', 'content']);

/**
 * #1600 OR41 C12b — the save-time rules of a *Pipeline return value* node:
 * at least one row; each key an identifier, not `__proto__`, and unique; each
 * type one of `RETURN_VALUE_TYPES`; a value as text (absent only for Null, which
 * takes none, and String, which is then `""`); a literal or template that can
 * have the row's type. No Variable or Value, which it would ignore. Not inside a
 * ForEach, at any depth: each item would replace the map, and in a parallel body
 * the per-item outputs are dropped at the end of each item, so the caller would
 * get nothing.
 */
function validateReturnValueConfig(node: Node, foreachOwned: boolean, errors: string[]): void {
  const at = `node.${node.id}`;
  if (node.config['variable'] !== undefined) {
    errors.push(`${at}.variable: Pipeline return value has no variable — remove it`);
  }
  if (node.config['value'] !== undefined) {
    errors.push(`${at}.value: Pipeline return value has no value — its values are in Return keys`);
  }
  if (foreachOwned) {
    errors.push(
      `${at}.operation: Pipeline return value cannot run inside a ForEach — each item would ` +
        'replace it; return the values after the loop',
    );
  }
  const rows = node.config['returnValues'];
  if (!Array.isArray(rows) || rows.length === 0) {
    errors.push(`${at}.returnValues: add at least one return value`);
    return;
  }
  const seen = new Set<string>();
  for (const [i, row] of rows.entries()) {
    const here = `${at}.returnValues[${i}]`;
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      errors.push(`${here}: must be a key, a type and content`);
      continue;
    }
    const { key, type, content } = row as Record<string, unknown>;
    // A mis-keyed row (`value` for `content`) would otherwise return "" quietly.
    for (const extra of Object.keys(row).filter((k) => !RETURN_VALUE_ROW_KEYS.has(k))) {
      errors.push(`${here}.${extra}: not a return value field — use key, type and content`);
    }
    let keyOk = false;
    if (typeof key !== 'string' || !isAddressableOutputName(key)) {
      errors.push(
        `${here}.key: must be letters, digits and _, not starting with a digit` +
          (typeof key === 'string' ? ` (got '${key}')` : ''),
      );
    } else if (key === '__proto__') {
      errors.push(`${here}.key: cannot be __proto__`);
    } else if (seen.has(key)) {
      errors.push(`${here}.key: '${key}' is already returned`);
    } else {
      seen.add(key);
      keyOk = true;
    }
    const known = RETURN_VALUE_TYPES.find((t) => t === type);
    if (known === undefined) {
      errors.push(`${here}.type: must be one of ${RETURN_VALUE_TYPES.join(', ')}`);
      continue;
    }
    if (known === 'null') {
      if (content !== undefined)
        errors.push(`${here}.content: a Null return value takes no content`);
      continue;
    }
    if (content === undefined) {
      if (known !== 'string') errors.push(`${here}.content: ${articled(known)} needs content`);
      continue;
    }
    if (typeof content !== 'string') {
      errors.push(
        `${here}.content: must be text — a literal or a \${...} expression, got ${typeName(content)}`,
      );
      continue;
    }
    const mode = variableValueMode(content);
    // `whole` is typed by `scanReturnValueTypes`; an unterminated `${` by `scan`.
    if (!keyOk || (mode !== 'literal' && mode !== 'interpolated')) continue;
    const verdict = coerceReturnValue(
      key as string,
      known,
      mode,
      mode === 'literal' ? variableLiteralText(content) : '',
    );
    if (!verdict.ok) {
      errors.push(`${here}.content: ${verdict.error}`);
      continue;
    }
    // The run checks the whole map's replay safety; a literal decides it here (`[1e999]`).
    const [unsafe] = jsonReplaySafetyErrors(`return value '${key as string}'`, verdict.value);
    if (unsafe !== undefined) errors.push(`${here}.content: ${unsafe}`);
  }
}

/**
 * #1600 OR41 C12b — the static TYPE half of a return value row: a whole-value
 * `${expr}` whose inferred type is definitely not the row's is refused at save,
 * as `scanVariableWriteValue` does for a Set. An Object row refuses a definite
 * scalar or array (the checker has no object type); an `any` passes, and its
 * run-time check is `coerceReturnValue`.
 */
function scanReturnValueTypes(node: Node, scope: ScanScope, errors: string[]): void {
  if (!isReturnValueNode(node)) return;
  const rows = node.config['returnValues'];
  if (!Array.isArray(rows)) return;
  for (const [i, row] of rows.entries()) {
    if (typeof row !== 'object' || row === null) continue;
    const { key, type, content } = row as Record<string, unknown>;
    if (typeof content !== 'string' || variableValueMode(content) !== 'whole') continue;
    const known = RETURN_VALUE_TYPES.find((t) => t === type);
    if (known === undefined || known === 'null') continue;
    const mode = interpolationMode(content);
    if (mode.mode !== 'whole') continue;
    const typed = wholeValueType(mode.body, scope);
    if (typed === null || typed.type === 'any') continue;
    const wrong = known === 'object' ? true : !assignableTo(typed.type, known);
    if (wrong) {
      errors.push(
        `node.${node.id}.returnValues[${i}].content: return value '${String(key)}' is ` +
          `${articled(known)}, but this expression is ${articled(typed.type)}`,
      );
    }
  }
}

/**
 * #844 V5 (spec V-D4) — the save-time CONFIG rules of a `set_variable` /
 * `append_variable` node (`validateDoc`; the whole-value TYPE rule needs a scan
 * scope and is `scanVariableWriteValue`, and the no-self-reference rule reads the
 * validators' own reads and lives with the determinism guard):
 *  - `variable` is the literal name of a declared variable (never `${}` — the
 *    guard matches writers by name), and an `append` targets an `array`;
 *  - `value` is text: a literal or a `${}` expression. A structured value (a
 *    `{$secret}` marker included, which `scanSecretSinks` also refuses) is not;
 *  - a `set` literal or template must be able to have the variable's type.
 */
function validateVariableWriteConfig(
  node: Node,
  variables: ReadonlyMap<string, VariableDef>,
  foreachOwned: boolean,
  errors: string[],
): void {
  // #1600 C12a — Set variable's Operation is a literal choice: it decides which
  // event the write is and what the guard counts, so a `${}` cannot hold it.
  const op = variableWriteOp(node);
  if (op === undefined) {
    errors.push(
      `node.${node.id}.operation: must be Set, Append or Pipeline return value ` +
        "('set', 'append' or 'return')",
    );
  }
  // #1600 C12b — a return value writes no variable: its own rules, and nothing below.
  if (op === 'return') {
    validateReturnValueConfig(node, foreachOwned, errors);
    return;
  }
  if (node.config['returnValues'] !== undefined) {
    errors.push(
      `node.${node.id}.returnValues: only Pipeline return value has return values — remove it`,
    );
  }
  const name = node.config['variable'];
  let def: VariableDef | undefined;
  if (typeof name !== 'string' || name === '' || name.includes('${')) {
    errors.push(
      `node.${node.id}.variable: must be the literal name of a declared variable ` +
        '(not a ${...} expression)',
    );
  } else {
    def = variables.get(name);
    if (def === undefined) {
      errors.push(`node.${node.id}.variable: '${name}' is not a declared variable`);
    } else if (op === 'append' && def.type !== 'array') {
      errors.push(
        `node.${node.id}.variable: Append needs an array variable, but '${name}' ` +
          `is ${articled(def.type)} — use Set`,
      );
      def = undefined;
    }
  }
  const raw = node.config['value'];
  if (typeof raw !== 'string') {
    errors.push(
      `node.${node.id}.value: must be text — a literal or a \${...} expression` +
        (raw === undefined ? '' : `, got ${typeName(raw)}`),
    );
    return;
  }
  if (op !== 'set' || def === undefined) return;
  const mode = variableValueMode(raw);
  // `whole` is typed by `scanVariableWriteValue`; an unterminated `${` by `scan`.
  if (mode === 'literal' || mode === 'interpolated') {
    const verdict = coerceVariableValue(
      def,
      mode,
      mode === 'literal' ? variableLiteralText(raw) : '',
    );
    if (!verdict.ok) errors.push(`node.${node.id}.value: ${verdict.error}`);
  }
}

/**
 * #844 V5 (spec V-D4) — the static TYPE half of a `set_variable` value: a
 * whole-value `${expr}` whose inferred type is definitely not the variable's
 * declared type is refused at save. An `any` passes (its run-time check is
 * `coerceVariableValue`). Undeclared names and non-text values are
 * `validateVariableWriteConfig`'s; grammar and ref defects are `scan`'s, which
 * already walked the field.
 */
function scanVariableWriteValue(node: Node, scope: ScanScope, errors: string[]): void {
  if (variableWriteOp(node) !== 'set') return;
  const name = node.config['variable'];
  const raw = node.config['value'];
  if (typeof name !== 'string' || typeof raw !== 'string') return;
  const def = scope.variables.get(name);
  if (def === undefined || variableValueMode(raw) !== 'whole') return;
  const mode = interpolationMode(raw);
  if (mode.mode !== 'whole') return;
  const typed = wholeValueType(mode.body, scope);
  if (typed !== null && !assignableTo(typed.type, def.type)) {
    errors.push(
      `node.${node.id}.value: variable '${name}' is ${articled(def.type)}, but this ` +
        `expression is ${articled(typed.type as VariableDef['type'])}`,
    );
  }
}

// --- trigger param bindings (#5 S12b) ---------------------------------------

/**
 * Flatten a `TriggerContext` to the CLOSED `${trigger.*}` root object every
 * consumer resolves against — the SSOT for that shape, so a `TRIGGER_FIELDS`
 * addition updates ONE site. `null` (a run with no trigger) yields all-null
 * fields rather than an absent root, so `${trigger.scheduledTime}` resolves to
 * `null` instead of throwing an unknown-field error. Shared by the reducer's
 * `buildCtx` (RUN-time reads) and `resolveTriggerBindings` (FIRE-time binding
 * resolution), so the two can never disagree about a trigger field's value.
 */
export function triggerRoot(tc: TriggerContext | null): {
  triggerId: string | null;
  scheduledTime: string | null;
  body: unknown;
  windowStart: string | null;
  windowEnd: string | null;
} {
  return {
    triggerId: tc?.triggerId ?? null,
    scheduledTime: tc?.scheduledTime ?? null,
    body: tc?.body ?? null,
    // #5 S11b — the window bounds, null for every non-window fire. Save-time
    // context-scoping (`TRIGGER_WINDOW_FIELDS`) means no legal doc/binding reads
    // them outside a tumbling trigger's bindings; carrying them here
    // unconditionally makes a pre-gate stored row fail SOFT (null — the
    // scheduledTime-on-manual semantic) rather than throw at fire time.
    // `windowEpoch` stays deliberately ABSENT: internal linkage, never readable.
    windowStart: tc?.windowStart ?? null,
    windowEnd: tc?.windowEnd ?? null,
  };
}

/**
 * Resolve a trigger's expression-valued param bindings at FIRE time (#5 S12b).
 * A `trigger.params` value may be a `${trigger.*}` expression (e.g. `{when:
 * "${trigger.scheduledTime}"}`); this evaluates every one against the fire-time
 * trigger context, so a schedule fire binds the occurrence it fired for.
 *
 * The substitution context carries ONLY the `trigger` root: a binding may
 * reference nothing else, and the save-time gate (`validateTriggerBindings`)
 * enforces that statically. The other roots are empty here so a stored,
 * pre-gate binding referencing `${params.*}`/`${run.*}` throws (fail-safe)
 * rather than resolving against a stale/absent value.
 *
 * PURE: reuses `substitute`, so it inherits the inert single-pass no-injection
 * guarantee (a resolved value that itself contains `${...}` is emitted
 * literally) and whole-value native-type preservation (a bare `${trigger.body}`
 * keeps its json shape). Whole-value type preservation is why the result feeds
 * `resolveRunParams` as the override layer directly, with no re-coercion here.
 */
export function resolveTriggerBindings(
  triggerParams: Record<string, unknown>,
  tc: TriggerContext,
): Record<string, unknown> {
  const ctx: SubstitutionContext = {
    params: {},
    nodeOutputs: {},
    nodeStatuses: {},
    run: {},
    trigger: triggerRoot(tc),
    variables: {},
    globals: {},
  };
  const resolved = substitute(triggerParams, ctx) as Record<string, unknown>;
  // #547 — boundary 3 (fire-time backstop). A binding whose whole-value result
  // is a non-finite number (a pre-gate stored literal `substitute` passes
  // through untouched, or a `${trigger.body.n}` passthrough once S8 feeds a body)
  // must not be frozen into a run's params, where it would `JSON.stringify` to
  // `null` on the `run.started` append and replay as a silent-wrong `null`. The
  // save-time boundary 1 (`TriggerParamsWriteSchema`) refuses a LITERAL non-finite
  // on write; this catches the pre-gate/expression-produced cases fail-safe.
  assertJsonReplaySafe('trigger param binding', resolved);
  return resolved;
}

// --- validateRefs (pure static validation, run at pipeline-SAVE time) -------

/**
 * PURE static validation of every `${...}` in a pipeline's node configs.
 * Returns a list of error strings (`[]` = valid). Enforces: declared params
 * only; a secret-typed param ref ANYWHERE is refused; the fn allowlist + arity;
 * unterminated `${` is an error; and node-output refs are validated by
 * AVAILABILITY / DOMINANCE over the doc's edge graph (see `computeGraph`).
 */
export function validateRefs(
  doc: ValidatedDoc,
  reads?: VariableReads,
  globalsIn: Pick<ValidateDocOptions, 'globals' | 'globalReads' | 'advisories'> = {},
): string[] {
  const errors: string[] = [];
  const declared = new Map<string, Param>();
  for (const p of doc.params) declared.set(p.name, p);
  const variables = variableMapOf(doc.variables);
  const g = globalScopeOf(globalsIn, doc.nodes, doc.containers ?? []);

  const graph = computeGraph(doc);

  // Each producer's declared outputs (req c + E6 typing), computed once. The
  // SSOT is the same `config.outputs` the reducer stores/validates against, so a
  // name static validation accepts is exactly one the run would keep at
  // `succeeded`, and the TYPE it infers is the one the reducer enforces there.
  const outputsById = outputsByIdOf(doc.nodes, doc.containers ?? []);
  // #1 F4 — producers whose outputs the log holds only as markers.
  const secureOutputIds = secureOutputIdsOf(doc.nodes, doc.containers ?? []);

  // #4 A4 — nodes that are children of a `foreach` body may reference `${item}`.
  // `scan` refuses `${item}` by default (it is "only bound inside a filter/map/
  // count predicate"), so a foreach body node is scanned with `itemInScope=true`
  // — the SAVE-TIME half of the binding the reducer seeds at dispatch
  // (`foreachItemOf`). First-declared-wins ownership is handled by the reducer's
  // `containerMembership`; here a plain membership set suffices (a node in two
  // foreach bodies would be a disjointness error `validateDoc` already reports).
  const foreachChildIds = new Set<string>();
  for (const c of doc.containers ?? []) {
    if (c.kind === 'foreach') for (const ch of c.children) foreachChildIds.add(ch);
  }

  // #1600 C0e — and so is everything inside an inactive container.
  const switchedOff = switchedOffNodeIds(doc.nodes, doc.containers ?? []);
  for (const node of doc.nodes) {
    // #1600 C0c — an inactive node never runs, so nothing in its config is ever
    // resolved: its refs are neither checked nor counted as reads (ADF leaves an
    // inactive activity out of validation, so it can hold an unfinished config).
    if (switchedOff.has(node.id)) continue;
    const guaranteed = graph.guaranteed.get(node.id) ?? new Set<string>();
    const settled = graph.settled.get(node.id) ?? new Set<string>();
    const reachable = graph.reachable.get(node.id) ?? new Set<string>();
    const soft = graph.soft.get(node.id) ?? new Set<string>();
    const scope: ScanScope = {
      declared,
      variables,
      utcNowOk: bindsUtcNow(node),
      ...g,
      guaranteed,
      settled,
      reachable,
      soft,
      outputsById,
      secureOutputIds,
      ...readsFor(reads, node.id),
    };
    if (node.type === FILTER_ACTIVITY_TYPE) {
      // #4 A8 — a `filter`'s two `${}` fields must be scanned as ONE composed
      // `filter(items, predicate)` expression, NOT field-by-field: only then does
      // `checkExprStatic` give the predicate (a `filter` `lambdaArg`) `${item}`
      // scope while `items` (arg0) keeps the outer/foreach scope. Scanning the raw
      // `predicate` field via the generic path would wrongly REFUSE its `${item}`
      // outside a foreach. `items`+`predicate` are the filter's only `${}` config,
      // so the composed scan replaces the generic one with no loss (`outputs` is
      // inert to `scan`; `scanSecretSinks` still runs below). A malformed field
      // (missing/non-whole-value) is skipped here and reported by
      // `validateFilterConfig` — scanning garbage would double-report or mis-parse.
      scanFilterRefs(node, scope, errors, foreachChildIds.has(node.id));
    } else if (node.type === LLM_CALL_ACTIVITY_TYPE && node.config['tools'] !== undefined) {
      // #2 L10a — an llm_call's `tools` subtree is DEFERRED-EVAL (its
      // expressions reference `${tool.args.*}`, bound only when the model calls
      // the tool), so the generic scan must not walk it: it would refuse the
      // `tool` root as context-scoped. Scan the REST of the config normally,
      // then each tool expression with the `tool` root in scope + restricted
      // (`scanLlmToolRefs`). `scanSecretSinks` (below) still walks the whole
      // config including `tools` — correct fail-closed behaviour (`llm_call`
      // declares no secret sink, so a `{$secret}` marker anywhere is refused).
      const rest: Record<string, unknown> = { ...node.config };
      delete rest['tools'];
      scan(
        `nodes.${node.id}.config`,
        rest,
        scope,
        errors,
        0,
        undefined,
        foreachChildIds.has(node.id),
      );
      scanLlmToolRefs(node, errors);
    } else {
      scan(
        `nodes.${node.id}.config`,
        node.config,
        scope,
        errors,
        0,
        undefined,
        foreachChildIds.has(node.id),
      );
    }
    // #2 L12 — an llm_call's `history` is whole-value-REQUIRED and must not be a
    // definite scalar. Runs on BOTH scan branches above (with or without `tools`
    // — `history` is never part of the deferred-eval subtree): the generic walk
    // just scanned its refs; this adds the MODE + TYPE halves, which need the
    // node's `scope`.
    if (node.type === LLM_CALL_ACTIVITY_TYPE) scanLlmHistoryRef(node, scope, errors);
    // #844 V5 — a `set_variable`'s whole-value value must be able to have the
    // variable's type (the MODE half is `validateDoc`'s).
    scanVariableWriteValue(node, scope, errors);
    // #1600 C12b — and each return value row's, against the row's type.
    scanReturnValueTypes(node, scope, errors);
    // #1600 C0d — a user property's value is resolved when the node starts against the
    // same env as `config` (the node's scope, `${item}` in a foreach body), so it
    // is scanned the same way: refs, types, secure-output reads and secret refs
    // refused, and its variable reads counted. Not a secret sink. Indexed by row,
    // not by name: names are free text and may be duplicated mid-edit.
    for (const [i, prop] of (node.userProperties ?? []).entries()) {
      scan(
        `nodes.${node.id}.userProperties[${i}].value`,
        prop.value,
        scope,
        errors,
        0,
        undefined,
        foreachChildIds.has(node.id),
      );
    }
    // #2 L13a — a node's top-level `connectionId` may be a `${}` expression
    // (dynamic connection routing), resolved at dispatch by the reducer against
    // the SAME env `scan` scopes here (params/nodes/run/trigger, plus `${item}`
    // for a foreach body child). Validate its refs at SAVE so a bad ref is badged
    // rather than deferred to a run-time `invalid_event`. A literal id has no
    // `${}` and `scan` no-ops on it; it is NOT a secret sink (no `$secret` marker
    // — a secret-typed ref is refused by `scan` itself), so no `scanSecretSinks`.
    if (node.connectionId !== undefined) {
      scan(
        `nodes.${node.id}.connectionId`,
        node.connectionId,
        scope,
        errors,
        0,
        undefined,
        foreachChildIds.has(node.id),
      );
    }
    // M1 (#1104) — the PAIRED binding's two ends, each scanned exactly as the
    // singular above (same env, same no-secret-sink posture). Scanned per END so
    // the diagnostic names which one is wrong: "the connection ref is bad" on a
    // heterogeneous copy is the same support problem the side-labelled dispatch
    // failure exists to prevent.
    if (node.connectionIds !== undefined) {
      // #1600 OR41 C6c-1a — and the optional log end, scanned the same way.
      for (const side of ['source', 'sink', 'log'] as const) {
        const ref = node.connectionIds[side];
        if (ref === undefined) continue;
        scan(
          `nodes.${node.id}.connectionIds.${side}`,
          ref,
          scope,
          errors,
          0,
          undefined,
          foreachChildIds.has(node.id),
        );
      }
    }
    // M3 (#1117) — the paired dataset ADDRESS's two ends, scanned exactly as the
    // connection pair above: same env, same per-END path so the diagnostic names
    // which side is wrong, and the same `foreachChildIds` argument (dropping it
    // would strip `${item}` from the scope inside a foreach body and badge a
    // VALID ref as invalid). Not a secret sink — `scan` itself refuses a
    // secret-typed ref, and a dataset address carries no credential (its store's
    // credential lives on the connection the dataset names).
    if (node.datasetIds !== undefined) {
      for (const side of ['source', 'sink'] as const) {
        // M12 slice 1 (#1220) — `sink` is now optional, so `end` may be
        // `undefined` for a source-only binding. Deliberately NO guard here:
        // `scan` already no-ops on an undefined value (it matches no branch and
        // pushes no error), which was MEASURED rather than assumed — an explicit
        // `continue` produced byte-identical output and would have been a guard
        // that guards nothing. The contract is pinned by test instead, so a
        // future `scan` that started erroring on undefined is caught here rather
        // than by a spurious diagnostic on a valid source-only node.
        scan(
          `nodes.${node.id}.datasetIds.${side}`,
          node.datasetIds[side],
          scope,
          errors,
          0,
          undefined,
          foreachChildIds.has(node.id),
        );
      }
    }
    // #2 L13b — per-dispatch connection-parameter bindings. `scan` walks the
    // whole record (nested records/arrays included), so an embedded `${}`
    // string anywhere in a binding value is validated against the SAME env the
    // reducer resolves it in at dispatch (`resolveConnectionParams`). Like
    // `connectionId` above: literals no-op, and values are NOT secret sinks
    // (the executor separately refuses a `$secret`-marker-shaped resolved
    // value — parameters are non-secret by design). The allowlist check
    // (which keys the target connection declares) is dispatch-time only:
    // connections are mutable rows and `connectionId` may itself be a `${}`
    // ref, so the target is unknowable at save (see `schemas/pipeline.ts`).
    if (node.connectionParams !== undefined) {
      scan(
        `nodes.${node.id}.connectionParams`,
        node.connectionParams,
        scope,
        errors,
        0,
        undefined,
        foreachChildIds.has(node.id),
      );
      // Bindings are NEVER secret sinks (parameters are non-secret by design),
      // so an empty sink list refuses every authored `{$secret}` marker here
      // with a save-time diagnostic. The executor separately refuses a marker
      // in the RESOLVED value (`containsSecretMarker`) — a `${}` binding can
      // resolve run-supplied json this gate never sees.
      scanSecretSinks(`nodes.${node.id}.connectionParams`, node.connectionParams, [], errors);
    }
    // #1144 — per-end dataset-parameter bindings, on `connectionParams`'
    // argument exactly: validated against the env the reducer resolves them in
    // (`resolveDatasetParams`), and never secret sinks, so an authored
    // `{$secret}` is refused here and a resolved one at dispatch.
    if (node.datasetParams !== undefined) {
      for (const side of ['source', 'sink'] as const) {
        const binding = node.datasetParams[side];
        if (binding === undefined) continue;
        const path = `nodes.${node.id}.datasetParams.${side}`;
        scan(path, binding, scope, errors, 0, undefined, foreachChildIds.has(node.id));
        scanSecretSinks(path, binding, [], errors);
      }
    }
    // #1600 OR41 C1q — an inline source's parameter VALUES are resolved in the
    // same env (`resolveInlineDatasets`), so they are scanned here. Only
    // `parameters` is ever evaluated; `validateDoc` refuses a `${` in `sql`. The
    // secret refusal covers the WHOLE config, since none of it is a secret sink.
    if (node.inlineDatasets !== undefined) {
      const path = `nodes.${node.id}.inlineDatasets.source.config`;
      const { config } = node.inlineDatasets.source;
      if (config['parameters'] !== undefined) {
        scan(
          `${path}.parameters`,
          config['parameters'],
          scope,
          errors,
          0,
          undefined,
          foreachChildIds.has(node.id),
        );
      }
      // #1600 C2b — Inline rows' content is resolved too (ⓕ).
      if (node.inlineDatasets.source.kind === 'inline' && config['content'] !== undefined) {
        scan(
          `${path}.content`,
          config['content'],
          scope,
          errors,
          0,
          undefined,
          foreachChildIds.has(node.id),
        );
      }
      scanSecretSinks(path, config, [], errors);
    }
    // #952 — a call node's `call` refs. `call` sits BESIDE `config`, not inside
    // it (`schemas/pipeline.ts`), so neither the config scan above nor
    // `scanSecretSinks` below has ever reached it: a `${}` target id or param
    // arg got NO save-time checking and surfaced only as a run-time failure.
    // The pre-run inspection that does exist (`literalCallTargets` /
    // `validateCallGraph`) only classifies literal-vs-`${}` for the cycle and
    // depth guards, and drops a `${}` target — so this scan is the sole
    // reporter of a bad ref here, and cannot double-report one.
    //
    // The SAME `scope` and `itemInScope` as this node's config, because the
    // reducer resolves both halves from the same env: `prepDispatch` builds
    // `buildCtx(scopedEvalState(state, sid))` + `foreachItemOf(state, sid)` for
    // `config`, and the call branch (`reduce.ts`) builds it identically for
    // `pipelineVersionId` and `params`. So availability is dominance here too —
    // a merely-reachable producer is refused with the same `default()` advice.
    if (node.call !== undefined) {
      scan(
        `nodes.${node.id}.call.pipelineVersionId`,
        node.call.pipelineVersionId,
        scope,
        errors,
        0,
        undefined,
        foreachChildIds.has(node.id),
      );
      scan(
        `nodes.${node.id}.call.params`,
        node.call.params,
        scope,
        errors,
        0,
        undefined,
        foreachChildIds.has(node.id),
      );
      // Call params are NEVER secret sinks, so an empty sink list refuses every
      // authored `{$secret}` marker here — the `connectionParams` treatment
      // above, for the same fail-closed reason. Landing it NOW rather than with
      // P3b is deliberate: `startChild` is not implemented yet (the executor
      // yields an immediate `call.returned{failure}`), so no stored doc's call
      // params have ever reached a child and this refusal cannot break anything
      // live. Adding it after P3b would instead refuse docs authored in the
      // meantime. Nothing else would catch a marker on this path — the
      // executor's runtime marker refusal covers CONNECTION parameters only —
      // so omitting it is a genuine fail-open, not a symmetry argument.
      scanSecretSinks(`nodes.${node.id}.call.params`, node.call.params, [], errors);
    }
    // Item 7 / S2: a `{ "$secret": "<name>" }` marker is valid ONLY within a
    // declared sink field of this node's activity. `getActivity` reads the
    // shared module catalog (no signature change to this fn or its callers,
    // spec §3.2). An unknown type ⇒ no sinks ⇒ every marker refused. Because
    // BOTH gates reach this via `validatePipelineDoc`, the canvas badge and the
    // server write-gate refuse an ill-placed marker identically (the #473
    // lesson, by construction).
    scanSecretSinks(
      `nodes.${node.id}.config`,
      node.config,
      getActivity(node.type)?.secretSinkFields ?? [],
      errors,
    );
  }
  return errors;
}

// --- U8a: the reference catalog behind the expression flyout -----------------

/**
 * One `${}` reference an author may legally write at a given site (U8a).
 *
 * DELIBERATELY carries no display label. Naming a node is the WEB layer's job
 * (`activityLabel` reads the activity catalog's title, `containerLabels` mints
 * the `loop 1`/`loop 2` ordinals) and neither is reachable from `shared` — so a
 * label computed here would be a second, drifting answer to "what is this node
 * called". This returns identity + legality; the picker formats it.
 */
export type RefSuggestion = {
  /** The bare reference path, no braces — e.g. `nodes.fetch.output.body`. */
  ref: string;
  /** The exact text to write into a config field, braces (and any wrapper) included. */
  insert: string;
  /** WHAT this references — a semantic kind, not a display heading. */
  kind: 'item' | 'param' | 'variable' | 'global' | 'nodeOutput' | 'nodeStatus' | 'run' | 'trigger';
  /** The producing node or container id. `nodeOutput`/`nodeStatus` only. */
  producerId?: string;
  /** Output, param, variable or global name, or run/trigger field. Absent for `${item}`. */
  name?: string;
  /**
   * The type as DECLARED where the reference is declared — a param's `type`, an
   * output's `type`, a global's stored `type` (a `ParamType` minus `secret`), or
   * the fixed shape of a run/trigger field. For the author's
   * orientation, so it is the type they WROTE.
   *
   * Deliberately NOT `refRootType`'s answer, which is the type the static
   * checker INFERS, and which differs: `refRootType` reports `${trigger.body}`
   * as `any` (E7's deep-address escape hatch), where the field is declared
   * `json`. Naming that divergence rather than quietly picking one — a caller
   * reasoning about assignability must ask `refRootType`, not this.
   */
  declaredType: ParamType | OutputType | VariableType | 'any';
  /**
   * `needs-default` — the reference is legal ONLY inside `default()`'s first
   * argument, and `insert` is already wrapped accordingly. The distinction is
   * kept so the picker can SAY why, rather than silently handing over a longer
   * string than the author asked for.
   */
  availability: 'available' | 'needs-default';
};

/**
 * Where a `${}` reference is being written — the question `availableRefs`
 * answers per site (U8a; the container variant is #864).
 *
 * A container `field` is the container's expression field, typed off the SAME
 * `ContainerConfigField` list the panel derives its controls from.
 *
 * A node `field` is the TOP-LEVEL config key being authored, when there is one
 * (#864). Absent, the site is the whole node — the scope every one of its
 * fields shares. It is a plain `string` because config keys are the activity's
 * own schema, not a closed list here; a key no rule singles out simply gets the
 * node-level answer, which is only ever an under-offer. Today the one rule that
 * reads it is a `filter`'s predicate binding `${item}` (`filterFieldBindsItem`).
 */
export type RefSite =
  | { kind: 'node'; nodeId: string; field?: string }
  | {
      kind: 'container';
      containerId: string;
      field: Extract<ContainerConfigField, 'exitWhen' | 'items'> | 'userProperties';
    };

/**
 * Every `${}` reference legally writable at one site — a node's config, or one
 * container expression field (U8a, #864).
 *
 * The governing property is NO FALSE OFFER: a picker that hands the author a
 * reference the save-gate then refuses is worse than no picker at all, because
 * nothing on screen distinguishes the real offers from the dead ones. So this
 * does not restate the rules — it reads the SAME analysis `validateRefs` reads
 * (`computeGraph` for dominance, `outputsByIdOf` for contracts, the same
 * foreach-membership set, the same `RUN_FIELDS`/`TRIGGER_FIELDS` constants), and
 * mirrors `checkRefRoot`'s accept/reject decisions one for one. `available-refs.
 * test.ts` pins the property directly by feeding every suggestion back through
 * `validatePipelineDoc`.
 *
 * THE PROPERTY IS SCOPED, and the scope is load-bearing: it covers ROOT LEGALITY
 * and AVAILABILITY (is this reference resolvable, and is its producer guaranteed
 * to have run) — the questions that depend on the graph. It does NOT cover the
 * per-field TYPE checks the save gate also runs: a `filter`'s `items` wants an
 * array and its `predicate` a boolean, a loop's `exitWhen` a boolean, and a
 * foreach's `items` an array. The web picker closes that half by probing every
 * candidate through the same whole-doc validator and dropping what it refuses
 * (`useExpressionPicker`), so no type rule is restated here.
 *
 * A {@link RefSite} is a NODE's config, or ONE container expression field
 * (#864). A container field needs its own site because its scope is not any
 * node's: `exitWhen` reads the loop's own children, `items` the container's
 * OUTER upstream — and each reads the very `ScanScope` its validator builds
 * (`exitWhenScope` / `containerEntryScope`). A node site may name one config
 * FIELD, for the one scope that differs per field: a `filter`'s `predicate`
 * binds `${item}` where its `items` does not (`scanFilterRefs`).
 *
 * It errs toward UNDER-offering wherever the answer is unknowable rather than
 * illegal:
 *  - a producer whose contract is `absent`/`invalid` has no enumerable output
 *    NAMES (the validator accepts any name there, but this cannot invent one);
 *  - `${tool.args.*}` and the tumbling-window trigger fields are context-scoped
 *    to sites this function does not describe, so they are never offered;
 *  - a node site that names no field is not offered a filter predicate's
 *    `${item}`: without the field, that binding cannot be told from `items`'.
 *
 * `options.globals` is the workspace's globals (#844 GL4), the same map the
 * caller hands `validatePipelineDoc`. ABSENT means NONE, exactly as at the gate:
 * a global is offered only when the validator that judges it would know it.
 */
export function availableRefs(
  doc: ValidatedDoc,
  site: RefSite,
  options: Pick<ValidateDocOptions, 'globals'> = {},
): RefSuggestion[] {
  const containers = doc.containers ?? [];
  const outputsById = outputsByIdOf(doc.nodes, containers);
  const secureOutputIds = secureOutputIdsOf(doc.nodes, containers);
  const declared = new Map(doc.params.map((p) => [p.name, p]));
  const variables = variableMapOf(doc.variables);
  const globals = globalScopeOf(options, doc.nodes, doc.containers ?? []);

  if (site.kind === 'container') {
    const c = containers.find((x) => x.id === site.containerId);
    // A field the kind does not carry is a clear-only repair path in the panel
    // (`validateDoc` refuses it whatever it holds), so nothing is offered there.
    if (c === undefined) return [];
    // `userProperties` is a General field every kind carries (#1814), so it is
    // not in the per-kind config list. Its rows resolve in the OUTER scope the
    // save checks them in — the one `items` is (#1673), with no `${item}`.
    if (site.field !== 'userProperties' && !CONTAINER_CONFIG_FIELDS[c.kind].includes(site.field)) {
      return [];
    }
    const scope =
      site.field === 'exitWhen'
        ? exitWhenScope(c, declared, variables, globals, outputsById, secureOutputIds)
        : containerEntryScope(
            c,
            declared,
            variables,
            globals,
            outputsById,
            secureOutputIds,
            computeGraph(doc),
          );
    return refsInScope(doc, scope, {
      selfId: c.id,
      // Neither field binds `${item}`: `exitWhen` is not a foreach field, and
      // `items` is evaluated BEFORE any item exists — both scanned with the
      // default `itemInScope = false`.
      itemInScope: false,
      // `items` must resolve to an ARRAY, and `default()`'s fallback here is `""`:
      // a wrapped offer would save clean and then fail at `evalForeachItems` on
      // exactly the path it exists to rescue. `exitWhen`'s scope has no
      // rescuable producer anyway (reachable = soft = ∅), so this is `items`'.
      offerRescued: false,
    });
  }

  const { nodeId, field } = site;
  const subject = doc.nodes.find((n) => n.id === nodeId);
  if (subject === undefined) return [];
  const graph = computeGraph(doc);
  // The array `${item}` is an element OF at this site: the nearest iteration
  // binds it, so a filter's predicate rebinds it to the filter's own items, and
  // anywhere else in a foreach body it is the box's `items` (#1420).
  const ownerId = containerMembership(containers).owner.get(nodeId);
  const owner = containers.find((c) => c.id === ownerId && c.kind === 'foreach');
  const bindsOwnItem =
    subject.type === FILTER_ACTIVITY_TYPE && field !== undefined && filterFieldBindsItem(field);
  const itemSource = bindsOwnItem ? subject.config.items : owner?.items;
  return refsInScope(
    doc,
    {
      declared,
      variables,
      ...globals,
      outputsById,
      secureOutputIds,
      guaranteed: graph.guaranteed.get(nodeId) ?? new Set<string>(),
      settled: graph.settled.get(nodeId) ?? new Set<string>(),
      reachable: graph.reachable.get(nodeId) ?? new Set<string>(),
      soft: graph.soft.get(nodeId) ?? new Set<string>(),
    },
    {
      selfId: nodeId,
      // The same binding `validateRefs` computes for its `itemInScope` flag — a
      // child of a foreach body — plus the one FIELD that binds it on its own,
      // exactly as `scanFilterRefs` scopes it.
      itemInScope:
        containers.some((c) => c.kind === 'foreach' && c.children.includes(nodeId)) || bindsOwnItem,
      itemFields: elementFieldsOf(doc.nodes, itemSource),
      offerRescued: true,
    },
  );
}

/**
 * #1420 — the KNOWN fields of each element of the array `source` evaluates to,
 * or none. Known only where `source` is exactly one whole-value
 * `${nodes.<id>.output.<name>}` whose producer's catalog entry declares that
 * output's `outputElements` — or a `filter`'s result, which keeps its input's
 * elements, so the answer is its own `items`'. Anything else (a param, a
 * function call, a deep path) has no declared element shape and yields none.
 *
 * Under-answering costs an offer, never a save: `${item.<field>}` is legal
 * wherever `${item}` is. Inherited limit: a `map`/`count` lambda inside the
 * field rebinds `item`, which a per-site offer cannot see (nor can `${item}`'s).
 */
function elementFieldsOf(nodes: readonly Node[], source: unknown): readonly Output[] {
  const seen = new Set<string>();
  let next = source;
  while (typeof next === 'string') {
    const mode = interpolationMode(next.trim());
    if (mode.mode !== 'whole') return [];
    let expr: Expr;
    try {
      expr = parseExpr(mode.body);
    } catch {
      return [];
    }
    if (expr.kind !== 'ref') return [];
    const root = refRoot(leadingFields(expr.segments));
    if (root?.kind !== 'nodeOutput' || expr.segments.length !== root.arity) return [];
    // A filter whose items read its own result is refused at save; this only
    // stops such a doc from spinning the picker while it is being authored.
    if (seen.has(root.id)) return [];
    seen.add(root.id);
    const producer = nodes.find((n) => n.id === root.id);
    if (producer === undefined) return [];
    if (producer.type === FILTER_ACTIVITY_TYPE && root.name === FILTER_RESULT_OUTPUT) {
      next = producer.config.items;
      continue;
    }
    return getActivity(producer.type)?.outputElements?.[root.name] ?? [];
  }
  return [];
}

/**
 * The enumeration behind every {@link RefSite}: each reference legal in `scope`
 * — the same `ScanScope` the save gate scans that site with, which is the whole
 * of the NO FALSE OFFER argument.
 */
function refsInScope(
  doc: Pick<PipelineVersion, 'params' | 'nodes' | 'containers'>,
  scope: ScanScope,
  site: {
    selfId: string;
    itemInScope: boolean;
    /** #1420 — the element's known fields, offered as `${item.<field>}`. */
    itemFields?: readonly Output[];
    offerRescued: boolean;
  },
): RefSuggestion[] {
  const containers = doc.containers ?? [];
  const { guaranteed, settled, reachable, soft, outputsById } = scope;
  const out: RefSuggestion[] = [];

  if (site.itemInScope) {
    out.push({
      ref: 'item',
      insert: '${item}',
      kind: 'item',
      // E4 decided the element shape is run-time-only — there is no declared
      // type for a foreach element, and inventing one would be a claim.
      declaredType: 'any',
      availability: 'available',
    });
    // Skipped when unaddressable, for the reason a param name is (below).
    for (const f of site.itemFields ?? []) {
      if (!isAddressableOutputName(f.name)) continue;
      out.push({
        ref: `item.${f.name}`,
        insert: `\${item.${f.name}}`,
        kind: 'item',
        name: f.name,
        declaredType: f.type,
        availability: 'available',
      });
    }
  }

  // A secret-typed param is REFUSED by `checkRefRoot`, not merely discouraged:
  // a secret's only sink is the executor env channel.
  //
  // A name that is not a plain identifier is skipped too (#844). The ref grammar
  // splits a field at `.`/`[`/`]`, so `${params.a.b}` names param `a` — and when
  // a json param `a` also exists that ref VALIDATES and reads `a`'s field `b`, a
  // different value from the one picked. The picker's validate-probe cannot see
  // that, so the catalog must not make the offer. Some non-identifiers do resolve
  // (`my name`, `a-b`), so this also drops offers that would have worked: a
  // missed offer, never a wrong one, which is the flyout's rule.
  for (const p of doc.params) {
    if (p.type === 'secret' || !isAddressableOutputName(p.name)) continue;
    out.push({
      ref: `params.${p.name}`,
      insert: `\${params.${p.name}}`,
      kind: 'param',
      name: p.name,
      declaredType: p.type,
      availability: 'available',
    });
  }

  // #844 V2 — every declared variable, from the SCOPE (the same map
  // `checkRefRoot` reads). Always `available`: it is seeded before anything
  // dispatches. An unaddressable name is a save error already (V1), and is
  // skipped for the reason a param's is.
  for (const v of scope.variables.values()) {
    if (!isAddressableOutputName(v.name)) continue;
    out.push({
      ref: `vars.${v.name}`,
      insert: `\${vars.${v.name}}`,
      kind: 'variable',
      name: v.name,
      declaredType: v.type,
      availability: 'available',
    });
  }

  // #844 GL4 — every global of the workspace, from the SCOPE (the map
  // `checkRefRoot` reads), in the order the caller gave them. Always
  // `available`: the run snapshots them before anything dispatches (GL-D3).
  // An unaddressable name is skipped for the reason a param's is.
  for (const [name, type] of scope.globals) {
    if (!isAddressableOutputName(name)) continue;
    out.push({
      ref: `global.${name}`,
      insert: `\${global.${name}}`,
      kind: 'global',
      name,
      declaredType: type,
      availability: 'available',
    });
  }

  // Producers in DOC order (nodes, then containers) so the picker's list is
  // stable across renders rather than dependent on Map iteration.
  const producerIds = [...doc.nodes.map((n) => n.id), ...containers.map((c) => c.id)];

  for (const id of producerIds) {
    if (id === site.selfId) continue;
    // #1 F4 — `checkRefRoot` refuses a secure producer's output, so it is never offered.
    if (scope.secureOutputIds.has(id)) continue;
    const contract = outputsById?.get(id);
    if (contract?.kind !== 'declared') continue;
    const dominates = guaranteed.has(id);
    const rescuable = site.offerRescued && !dominates && (reachable.has(id) || soft.has(id));
    if (!dominates && !rescuable) continue;
    for (const declared of contract.outputs) {
      const ref = `nodes.${id}.output.${declared.name}`;
      out.push({
        ref,
        // `default()`'s first argument is the one place a non-dominating output
        // is accepted (`staticSoftArg: 0`), and it must be the BARE ref — the
        // checker does not thread softness through a further call.
        insert: dominates ? `\${${ref}}` : `\${default(${ref}, "")}`,
        kind: 'nodeOutput',
        producerId: id,
        name: declared.name,
        declaredType: declared.type,
        availability: dominates ? 'available' : 'needs-default',
      });
    }
  }

  for (const id of producerIds) {
    if (id === site.selfId) continue;
    // Availability for a STATUS is `settled` ("guaranteed terminal"), not
    // `guaranteed` ("succeeded") — and `default()` cannot rescue an unsettled
    // one, so there is no wrapped variant to offer.
    if (!settled.has(id)) continue;
    out.push({
      ref: `nodes.${id}.status`,
      insert: `\${nodes.${id}.status}`,
      kind: 'nodeStatus',
      producerId: id,
      declaredType: 'string',
      availability: 'available',
    });
  }

  for (const field of RUN_FIELDS) {
    out.push({
      ref: `run.${field}`,
      insert: `\${run.${field}}`,
      kind: 'run',
      name: field,
      declaredType: 'string',
      availability: 'available',
    });
  }

  // TRIGGER_FIELDS only. `TRIGGER_WINDOW_FIELDS` are legal exclusively in a
  // tumbling trigger's param bindings, so they are not offerable here.
  for (const field of TRIGGER_FIELDS) {
    out.push({
      ref: `trigger.${field}`,
      insert: `\${trigger.${field}}`,
      kind: 'trigger',
      name: field,
      declaredType: field === 'body' ? 'json' : 'string',
      availability: 'available',
    });
  }

  // Deduped by `ref`, because a doc with a DUPLICATE node id emits each of that
  // id's references twice. Such a doc is already unsavable (`validateDoc` reports
  // the duplicate), but it still renders and its panel still opens — and a
  // consumer keying a list on `ref` would collide on a key. One reference, one
  // entry, whatever the doc is doing.
  const seen = new Set<string>();
  return out.filter((s) => (seen.has(s.ref) ? false : (seen.add(s.ref), true)));
}

// --- secret-sink gate (item 7 / S2) ----------------------------------------

/**
 * PURE static gate for `{ "$secret": "<name>" }` markers in a node's `config`.
 * A marker is permitted ONLY within the subtree of a declared sink field — its
 * FIRST `config` path segment must be one of `sinkFields`. A marker anywhere
 * else is refused (`<path>: secret reference is not allowed here`). At a sink,
 * the marker's SHAPE is checked (strict `{ $secret: <non-empty string> }` and a
 * LITERAL name — no `${}` expression, spec §2). Runs alongside the `${}` `scan`,
 * never inside it: a marker is a distinguished object, not part of the inert
 * expression language (#1 D8). `sinkFields` is `[]` for every activity until a
 * consumer declares one (S4), so this is FAIL-CLOSED — no stored version can
 * hold a marker until the same slice that can also resolve it.
 *
 * Exported so S2 can exercise the ACCEPT branch directly with a synthetic sink
 * list — no real activity declares a sink yet, and `validateRefs` deliberately
 * has no catalog-injection seam (spec §3.2). S4 owns the `validateRefs`-level
 * accept test once `http_request` declares its sink.
 */
export function scanSecretSinks(
  where: string,
  config: unknown,
  sinkFields: readonly string[],
  errors: string[],
): void {
  // The gate and the S3 DISPATCH-time resolver (`server/.../executor.ts`) MUST
  // visit the EXACT same set of marker positions — the classic "two walkers
  // drift" hazard (#473). They share ONE traversal (`walkConfigForMarkers`);
  // this call only supplies the gate's per-marker ACTION (reject-or-shape-check),
  // the resolver supplies its own (resolve-or-fail). Neither owns the walk.
  walkConfigForMarkers(
    where,
    config,
    sinkFields,
    (path, value, allowed) => {
      if (!allowed) {
        errors.push(`${path}: secret reference is not allowed here`);
        return;
      }
      validateSecretMarker(path, value, errors);
    },
    // Bound the shared config-TREE walk (#537): the SAVE gate reports a clean
    // error past the cap, so a pathological config fails validation rather than
    // overflowing the stack. The `${}` `scan` (sibling walk) caps identically.
    (path) => errors.push(`${path}: config nested too deep (over ${MAX_CONFIG_DEPTH} levels)`),
  );
}

/**
 * The ONE shared traversal over a node `config` that both the save-time gate
 * (`scanSecretSinks`) and the dispatch-time resolver (`collectSecretSinkMarkers`)
 * drive. It calls `visit(path, value, allowed)` at every `{$secret}`-shaped
 * position (`isSecretRef` loose), carrying whether that position sits under a
 * declared sink field. A detected marker is a LEAF — never recursed into (its
 * `$secret` name is the value). A malformed marker is still DETECTED (loose
 * check) so a consumer can reject it rather than let it slip through as config.
 *
 * `allowed` is decided by the marker's FIRST `config` path segment: a top-level
 * field NAME in `sinkFields` makes its whole subtree in-region. The `config`
 * root itself is not a field, so a bare-marker root (or anything in a
 * non-object/array root) is always `allowed = false` — defence-in-depth parity
 * with the `${}` `scan`, never a live path under `StrictNodeSchema`.
 */
function walkConfigForMarkers(
  where: string,
  config: unknown,
  sinkFields: readonly string[],
  visit: (path: string, value: unknown, allowed: boolean) => void,
  onTooDeep?: (path: string) => void,
): void {
  // The config ROOT is always depth 0, so no cap check here — all recursion (and
  // so the config-TREE depth cap, #537) lives in `walkMarkerRegion`, which every
  // child descends through starting at depth 1. `onTooDeep` is how a caller with
  // an error sink (the SAVE gate) surfaces a clean over-depth error; a caller
  // without one (the DISPATCH resolver) simply STOPS past the cap — fail-safe,
  // since a marker below an over-deep cut was never blessed by the gate.
  if (isSecretRef(config)) {
    visit(where, config, false);
    return;
  }
  if (Array.isArray(config)) {
    config.forEach((v, i) => walkMarkerRegion(`${where}[${i}]`, v, false, visit, onTooDeep, 1));
    return;
  }
  if (config === null || typeof config !== 'object') return;
  for (const key of Object.keys(config as Record<string, unknown>).sort()) {
    walkMarkerRegion(
      `${where}.${key}`,
      (config as Record<string, unknown>)[key],
      sinkFields.includes(key),
      visit,
      onTooDeep,
      1,
    );
  }
}

/** Recurse a subtree carrying its in-sink `allowed` flag; a marker is a leaf. */
function walkMarkerRegion(
  path: string,
  value: unknown,
  allowed: boolean,
  visit: (path: string, value: unknown, allowed: boolean) => void,
  onTooDeep?: (path: string) => void,
  depth = 0,
): void {
  if (depth > MAX_CONFIG_DEPTH) {
    onTooDeep?.(path);
    return;
  }
  if (isSecretRef(value)) {
    visit(path, value, allowed);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) =>
      walkMarkerRegion(`${path}[${i}]`, v, allowed, visit, onTooDeep, depth + 1),
    );
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      walkMarkerRegion(
        `${path}.${key}`,
        (value as Record<string, unknown>)[key],
        allowed,
        visit,
        onTooDeep,
        depth + 1,
      );
    }
  }
}

/**
 * DISPATCH-time (item 7 / S3) companion to the save-time gate: collect every
 * VALID `{ "$secret": "<name>" }` marker sitting at a declared sink field of a
 * node's `config`, as `{ path, name }` pairs. `path` is CONFIG-RELATIVE (no
 * `nodes.<id>.config` prefix, no leading `.`) — e.g. `secretHeaders.X-Api-Key`
 * — and is the KEY the executor's resolved-plaintext side channel uses, so an
 * adapter correlates a resolved value to the exact config position.
 *
 * Uses the SAME `walkConfigForMarkers` traversal as `scanSecretSinks`, so the
 * resolver can only ever resolve markers the gate already blessed (no drift).
 * Markers OUTSIDE a sink are skipped (never resolved) — a stored version cannot
 * contain one (the save gate rejects it), and skipping is the fail-safe read if
 * one somehow appears. A marker that fails the STRICT shape check is likewise
 * skipped: only `{ $secret: <non-empty string> }` (the gate's own contract) is
 * returned, so a caller never resolves a malformed marker.
 */
export function collectSecretSinkMarkers(
  config: unknown,
  sinkFields: readonly string[],
): { path: string; name: string }[] {
  const out: { path: string; name: string }[] = [];
  walkConfigForMarkers('', config, sinkFields, (path, value, allowed) => {
    if (!allowed) return;
    const parsed = SecretRefSchema.safeParse(value);
    if (!parsed.success) return;
    // `walkConfigForMarkers` seeds the root as `''`, so the first segment comes
    // through as `.field` — strip the single leading dot to a clean rel path.
    out.push({ path: path.replace(/^\./, ''), name: parsed.data.$secret });
  });
  return out;
}

/**
 * #2 L13b — does `value` contain a `{ "$secret": … }` marker ANYWHERE in its
 * tree? The executor's connection-parameter guard: parameters are non-secret
 * by design, and a `${}` binding can resolve run-supplied json, so a marker
 * can arrive at dispatch that no save gate ever saw. Reuses the marker walk
 * (`walkMarkerRegion`) rather than a parallel traversal, so "what counts as a
 * marker" (`isSecretRef`, loose) cannot drift from the sink gate's.
 *
 * OVER-DEPTH IS A HIT, not a miss: the walk stops at `MAX_CONFIG_DEPTH`, but a
 * whole-value `${}` binding SPLICES its resolved value without re-walking it
 * (`substitute`'s whole-value branch), so a resolved param can be arbitrarily
 * deep — e.g. an `http_request` node's parsed response body, which no
 * fire-time depth gate ever saw. A subtree this guard cannot finish verifying
 * is unverifiable, and unverifiable must read as "contains" (fail-closed) —
 * otherwise a marker parked below the cap sails through the exact gate built
 * to refuse it.
 */
export function containsSecretMarker(value: unknown): boolean {
  let found = false;
  walkMarkerRegion(
    '',
    value,
    false,
    () => {
      found = true;
    },
    () => {
      found = true; // over-deep ⇒ unverifiable ⇒ treat as containing a marker
    },
  );
  return found;
}

/** Why `firstParamOverrideViolation` refused a per-dispatch override. */
export type ParamOverrideViolation = {
  reason: 'non_overridable' | 'undeclared' | 'secret_marker';
  key: string;
};

/**
 * #1144 — the ONE per-dispatch override gate, shared by a connection's
 * `connectionParams` (#2 L13b) and a dataset's `datasetParams`. Both resources
 * carry an owner-declared `parameters` allowlist, and the order of the three
 * refusals is the contract, so it lives here once instead of in two loops that
 * could drift:
 *
 *   1. a SECURITY-BOUNDARY key is refused first — the allowlist cannot bless it,
 *      so asking the allowlist would be the wrong question;
 *   2. then a key the owner did not declare;
 *   3. then a VALUE that is (or embeds) a `{$secret}` marker — parameters are
 *      non-secret by design, and a `${}` binding can resolve run-supplied json
 *      the save gate never saw.
 *
 * Pure: each caller maps the verdict onto its own failure codes and messages.
 * `null` means every key passed.
 */
export function firstParamOverrideViolation(
  params: Record<string, unknown>,
  gate: { isNonOverridable: (key: string) => boolean; allowlist: readonly string[] },
): ParamOverrideViolation | null {
  for (const [key, value] of Object.entries(params)) {
    if (gate.isNonOverridable(key)) return { reason: 'non_overridable', key };
    if (!gate.allowlist.includes(key)) return { reason: 'undeclared', key };
    if (containsSecretMarker(value)) return { reason: 'secret_marker', key };
  }
  return null;
}

/** Shape-validate a marker at a declared sink: strict schema + literal name (§2). */
function validateSecretMarker(where: string, value: unknown, errors: string[]): void {
  const parsed = SecretRefSchema.safeParse(value);
  if (!parsed.success) {
    errors.push(`${where}: malformed secret reference (expected { "$secret": "<name>" })`);
    return;
  }
  // The `$secret` value must be a LITERAL name — a `${}` inside it would let
  // `substitute` interpolate it, defeating the "secret stays out of the inert
  // expression language" guarantee (spec §2). Same classifier the runtime reads.
  //
  // The `$${` escape is refused for the SAME invariant: `substitute` recurses
  // into the marker and rewrites `$${` → `${` (`expr.ts` restoreEscapes), so an
  // authored `foo$${x}` would resolve at S3 as a DIFFERENT name (`foo${x}`) than
  // the one this gate blessed. Rejecting it guarantees the name `validateRefs`
  // approves is byte-for-byte the name dispatch resolves — the marker really
  // does "survive substitution unchanged" (spec §2), not merely look like it.
  const name = parsed.data.$secret;
  const mode = interpolationMode(name);
  if (mode.unterminatedAt !== null || mode.matches.length > 0 || name.includes('$${')) {
    errors.push(`${where}: secret name must be a literal, not a \${} expression or $\${ escape`);
  }
}

// `validatePipelineDoc`, the ONE composition both gates call, lives in
// `validate-pipeline.ts` (#844 V5): it runs the determinism guard, which imports
// this module, so hosting it here would be an import cycle.

// --- validateDoc (structural static validation, run at pipeline-SAVE time) --

/**
 * The doc shape the save-time validators read. `variables` is REQUIRED (#1359):
 * while it was optional, any caller that omitted it compiled cleanly and silently
 * skipped the variable declaration rules, and read every `${vars.x}` as
 * undeclared. The server gate hands over the parsed write doc (the schema
 * defaults it to `[]`) and the canvas passes its working state, so a caller
 * with genuinely no variables says so with `[]`.
 */
export type ValidatedDoc = Pick<PipelineVersion, 'params' | 'nodes' | 'edges' | 'containers'> & {
  variables: readonly VariableDef[];
  /** #1483 — the pipeline's outputs; a `value` is checked by `pipelineOutputValueErrors`. */
  outputs?: readonly PipelineOutput[];
};

/**
 * #1483 — the save-time rule on a pipeline output's `value`: an expression that
 * parses. Its refs are not checked for availability: the value is evaluated when
 * the run finishes, when any node may or may not have run, and a ref that cannot
 * resolve then is recorded on `run.finished.outputErrors` rather than failing
 * the run.
 */
export function pipelineOutputValueErrors(outputs: readonly PipelineOutput[]): string[] {
  const errors: string[] = [];
  for (const o of outputs) {
    if (o.value === undefined) continue;
    const where = `output '${o.name}' value`;
    const mode = interpolationMode(o.value);
    if (mode.unterminatedAt !== null) {
      errors.push(`${where}: unterminated \${...} reference`);
      continue;
    }
    for (const m of mode.matches) {
      try {
        parseExpr(m.body);
      } catch (err) {
        errors.push(`${where}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return errors;
}

/**
 * #844 V1 — the save-time rules on a pipeline's declared variables (spec V-D1).
 * Name UNIQUENESS is not here: it is `refuseDuplicateNames` on the write schema
 * (`NewPipelineVersionSchema`), the one rule params and outputs already share.
 * Params are a separate root, so `params.x` and `vars.x` may coexist.
 *  - a name is addressable as `${vars.<name>}`, by the rule node outputs use.
 *    Unlike a param name (#1354 only NOTES that), this is a hard error: a
 *    variable exists only to be read by name, so an unaddressable one is a
 *    defect, and no stored version predates the rule;
 *  - a `default` is present and matches `type` STRICTLY via `matchesSig`, with
 *    no coercion. `"5"` for a `number` is refused, not read as `5`, because the
 *    doc must state the starting value, and an unset variable has no honest one.
 *    `matchesSig`'s `number` is finite-only, and an `array` default is also
 *    walked for a nested non-finite, which would `JSON.stringify` to `null` in
 *    the run log and replay as a different value (#547).
 */
export function variableDeclarationErrors(variables: readonly VariableDef[]): string[] {
  return variables.flatMap((v) => {
    const name = variableNameDefect(v);
    const def = variableDefaultDefects(v);
    return name === null ? def : [name, ...def];
  });
}

/**
 * #844 V3 — the name half of `variableDeclarationErrors` for ONE variable, or
 * `null`. Exported so the Variables tab states the badge's own sentence on the
 * row it is about, rather than a second wording that could drift.
 */
export function variableNameDefect(v: VariableDef): string | null {
  if (isAddressableOutputName(v.name)) return null;
  return (
    `variable '${v.name}' cannot be referenced as \${vars.<name>} ` +
    '(a name is a letter or underscore, then letters, digits or underscores)'
  );
}

/**
 * #844 V3 — the default half of `variableDeclarationErrors` for ONE variable:
 * empty when the default is legal. Exported for the same reason as
 * `variableNameDefect`, and so the editor can tell a stored default that already
 * passes from one that must be rewritten.
 */
export function variableDefaultDefects(v: VariableDef): string[] {
  if (!matchesSig(v.default, v.type)) {
    return [`variable '${v.name}' default must be ${articled(v.type)}, got ${typeName(v.default)}`];
  }
  return v.type === 'array'
    ? jsonReplaySafetyErrors(`variable '${v.name}' default`, v.default)
    : [];
}

/**
 * #844 GL1 — the upper bound on one global's value, in UTF-8 bytes of its
 * serialized JSON (global-params spec GL-D1). A judgement, not a measurement
 * (the spec's open question 4): every value a run reads is copied into its log
 * (GL-D3), so an unbounded one would be an unbounded log entry.
 */
export const GLOBAL_PARAM_MAX_BYTES = 64 * 1024;

/**
 * #844 GL3 — the upper bound on a run's global snapshot, in UTF-8 bytes of its
 * serialized JSON (spec GL-D3). Checked at run start, not at save: values can
 * grow after a version is saved.
 */
export const GLOBAL_SNAPSHOT_MAX_BYTES = 256 * 1024;

/** #844 GL3 — why a run's global snapshot is too large to log, or `null`. */
export function globalSnapshotDefect(snapshot: Record<string, unknown>): string | null {
  const bytes = utf8ByteLength(JSON.stringify(snapshot));
  if (bytes <= GLOBAL_SNAPSHOT_MAX_BYTES) return null;
  return (
    `the global parameters this version reads are ${bytes} bytes of JSON; ` +
    `the limit is ${GLOBAL_SNAPSHOT_MAX_BYTES}`
  );
}

/**
 * #844 GL1 — why `name` cannot be a global's name, or `null`. The V1 rule as a
 * HARD rule: a global exists only to be read as `${global.<name>}`, and no
 * stored global predates the rule.
 */
export function globalParamNameDefect(name: string): string | null {
  // #844 GL3 — `__proto__` is reserved: zod's `z.record` DROPS that key, and
  // every event is parsed before it is folded, so a run's snapshot
  // (`run.started.globals`) would lose it and no run could ever read it.
  if (name === '__proto__') {
    return `global '${name}' is a reserved name`;
  }
  if (isAddressableOutputName(name)) return null;
  return (
    `global '${name}' cannot be referenced as \${global.<name>} ` +
    '(a name is a letter or underscore, then letters, digits or underscores)'
  );
}

/**
 * #844 GL1 — why `value` cannot be stored under `type`; empty when it can. The
 * `variableDefaultDefects` rule (strict `matchesSig`, no coercion: `"5"` is not
 * a `number`), plus the replay-safety walk for `json` — `matchesSig` has no
 * `json` case, and a nested non-finite (`1e400` parses to `Infinity`) would be
 * logged and then replay as `null`. The walk runs BEFORE the byte bound because
 * it bounds nesting depth and `JSON.stringify` does not. No message echoes the
 * value.
 */
export function globalParamValueDefects(type: GlobalParamType, value: unknown): string[] {
  // `json`'s sig is `any`, which `undefined` matches — but `undefined` is no
  // JSON value (`JSON.stringify` returns `undefined`, not text). Refused here so
  // a caller other than the Zod body (GL6's apply) cannot store it.
  if (value === undefined) return ['value is required'];
  if (!matchesSig(value, sigOfDeclared(type))) {
    // `json` never reaches here: its sig is `any`, which every value matches.
    return [`value must be a ${type}, got ${typeName(value)}`];
  }
  if (type === 'json') {
    const unsafe = jsonReplaySafetyErrors('value', value);
    if (unsafe.length > 0) return unsafe;
  }
  const bytes = utf8ByteLength(JSON.stringify(value) ?? '');
  if (bytes > GLOBAL_PARAM_MAX_BYTES) {
    return [`value is ${bytes} bytes of JSON; the limit is ${GLOBAL_PARAM_MAX_BYTES}`];
  }
  return [];
}

/**
 * #844 V2 — the declared variables by name, for a `ScanScope`. A `${vars.x}`
 * read of a name not in it is refused as undeclared — never waved through.
 */
function variableMapOf(variables: readonly VariableDef[]): ReadonlyMap<string, VariableDef> {
  return new Map(variables.map((v) => [v.name, v]));
}

/** A pipeline-version resolver: the `nodes` of another version, for the call graph. */
export type PipelineResolver = (pipelineVersionId: string) => CallGraphDoc | undefined;

/** What the call-graph walk reads of a version: its nodes, and its containers so
 * a call inside an inactive one is left out (#1600 C0e). */
type CallGraphDoc = Pick<PipelineVersion, 'nodes'> & { containers?: readonly Container[] };

export interface ValidateDocOptions {
  /** This version's own id — catches a direct self-call + seeds the call graph. */
  selfId?: string;
  /** Resolve another version's `nodes`, for cross-pipeline cycle/depth analysis. */
  resolvePipeline?: PipelineResolver;
  /** Max call-graph depth (hops from this version). Default 3. */
  maxCallDepth?: number;
  /**
   * #844 V4 — collect the `${vars.*}` a container's OWN fields (`items`,
   * `exitWhen`) read, keyed by container id. `validateRefs` fills the same map
   * for nodes. See {@link variableReadsOf}.
   */
  variableReads?: VariableReads;
  /**
   * #844 GL3 — the workspace's global parameters, name → type, for
   * `${global.<name>}` (spec GL-D2). ABSENT means NONE, so every global read
   * is refused: the canvas and the server write gate pass the owner's globals,
   * and a caller that passes nothing cannot wave a read through.
   */
  globals?: ReadonlyMap<string, GlobalParamType>;
  /**
   * #844 GL3 — collect every global name the doc reads, node and container
   * fields alike, for the version's `global_reads` column. Complete only when
   * the validators report nothing, as {@link variableReadsOf} explains.
   */
  globalReads?: Set<string>;
  /**
   * #1669 — collect NON-BLOCKING warnings here: a read that saves but fails
   * when it runs (an inactive activity's output outside `default()`), and an
   * inactive `if`/`switch` whose branch edges all skip. Never part of the
   * returned errors, so no gate is changed by it; only the editor passes a
   * sink. Complete only when the validators report nothing, for the reason
   * {@link variableReadsOf} gives.
   */
  advisories?: string[];
  /**
   * #1480 — the activity catalog the save gate checks `type` and literal
   * `config` against: the one the executor dispatches with. The shared catalog
   * when absent; a test that runs an injected catalog saves against it too.
   */
  catalog?: ActivityCatalog;
  /**
   * #1492 — `false` leaves out that #1480 check, and nothing else: every
   * structural rule still runs. Only a portable import sets it, for a HISTORICAL
   * version saved before #1480 (immutable, so unrepairable); the version it
   * admits is reported to the importer as unable to run. Default `true`.
   */
  activityChecks?: boolean;
}

/**
 * #844 GL3 — the globals a scan may read, and where it collects the reads.
 * #1669 — also the doc-wide warning sink and the inactive ids it checks, which
 * ride here because this is the one part every scan scope spreads.
 */
type GlobalScope = Pick<
  ScanScope,
  'globals' | 'globalReads' | 'advisories' | 'inactiveSucceededIds' | 'nullOutputsById'
>;

/**
 * No globals: a trigger binding and a tool expression, whose closed root sets
 * exclude `global` (GL-D2).
 */
const NO_GLOBALS: GlobalScope = { globals: new Map() };

function globalScopeOf(
  options: Pick<ValidateDocOptions, 'globals' | 'globalReads' | 'advisories'>,
  nodes: readonly Node[],
  containers: readonly Container[],
): GlobalScope {
  return {
    globals: options.globals ?? new Map(),
    ...(options.globalReads !== undefined ? { globalReads: options.globalReads } : {}),
    ...(options.advisories !== undefined
      ? {
          advisories: options.advisories,
          inactiveSucceededIds: inactiveSucceededIds(nodes, containers),
          nullOutputsById: nullOutputsById(nodes),
        }
      : {}),
  };
}

/**
 * #1669 — the inactive nodes marked Succeeded. Only those can fail a reader:
 * marked Failed or Skipped, a node's success edges do not fire, so a reader
 * that depends on it is skipped and never reads. #1600 C0e — and the inactive
 * containers marked Succeeded, which record no outputs either.
 */
function inactiveSucceededIds(
  nodes: readonly Node[],
  containers: readonly Container[],
): ReadonlySet<string> {
  return new Set(
    [...nodes, ...containers]
      .filter((n) => isInactive(n) && inactiveMarkAs(n) === 'success')
      .map((n) => n.id),
  );
}

/**
 * #1736 — the outputs each node's config leaves null though its contract
 * declares them: a Get metadata node's unticked fields. Only nodes with such
 * outputs are keyed.
 */
function nullOutputsById(nodes: readonly Node[]): ReadonlyMap<string, ReadonlySet<string>> {
  const byId = new Map<string, ReadonlySet<string>>();
  for (const n of nodes) {
    if (n.type !== GET_METADATA_ACTIVITY_TYPE) continue;
    const unticked = untickedGetMetadataFields(n.config);
    if (unticked !== undefined && unticked.size > 0) byId.set(n.id, unticked);
  }
  return byId;
}

/**
 * #844 V4 — which variables each accessor READS: node id (its config and every
 * other `${}` field `validateRefs` scans) or container id (its own `items` /
 * `exitWhen`) → the names it references. Node and container ids are disjoint.
 */
export type VariableReads = Map<string, Set<string>>;

/** The collector slot a scope for `id` carries, or nothing when not collecting. */
function readsFor(reads: VariableReads | undefined, id: string): { variableReads?: Set<string> } {
  if (reads === undefined) return {};
  let set = reads.get(id);
  if (set === undefined) {
    set = new Set();
    reads.set(id, set);
  }
  return { variableReads: set };
}

/**
 * #844 V4 — the readers of every variable, collected as a SIDE OUTPUT of the
 * two validators' own scans rather than by a second config walker (spec V-D6):
 * a `${}` site a separate collector missed would be a false accept in the
 * determinism guard. This IS the two validators' pass: `validatePipelineDoc`
 * calls it (V5), so the guard reads the map the gate's own scan filled.
 *
 * COMPLETE ONLY WHEN `validatorErrors` IS EMPTY. A ref inside an unknown
 * function's args, or under a refused root, is never reached by `checkRefRoot`
 * — each of those paths reports an error instead, so the reads of a doc the
 * validators accept are every read, and the reads of a refused doc may not be.
 * The errors are returned, not dropped, so a caller cannot mistake the second
 * case for the first.
 */
export function variableReadsOf(
  doc: ValidatedDoc,
  options: Omit<ValidateDocOptions, 'variableReads'> = {},
): {
  reads: VariableReads;
  validatorErrors: string[];
} {
  const reads: VariableReads = new Map();
  const validatorErrors = [
    ...validateDoc(doc, { ...options, variableReads: reads }),
    ...validateRefs(doc, reads, options),
  ];
  return { reads, validatorErrors };
}

/** The non-structural fields of a `Container` — everything but `id`/`kind`/`children`. */
export const CONTAINER_CONFIG_FIELD_NAMES = [
  'exitWhen',
  'maxRounds',
  'timeout',
  'items',
  'batchCount',
  'allowNondeterministicVars',
  'join',
] as const;
export type ContainerConfigField = (typeof CONTAINER_CONFIG_FIELD_NAMES)[number];

/**
 * #1600 OR41 C0e — a container's General fields, the ones every activity has
 * too (catalogue spec §3). Not config: the panel's General tab edits them
 * write-through, outside the derived config form, so they are not in
 * `CONTAINER_CONFIG_FIELD_NAMES` and no kind refuses them.
 */
export const CONTAINER_GENERAL_FIELD_NAMES = [
  'description',
  'state',
  'onInactiveMarkAs',
  'userProperties',
] as const;

/**
 * Which config fields are meaningful on a container of each kind.
 *
 * `ContainerSchema` is a FLAT object with no kind cross-checks — a `stage` with
 * a `timeout` parses cleanly and is refused only by the block below (search
 * `is only meaningful on`). So this map is the machine-readable form of a
 * decision that lives, in prose-and-refusal form, ~200 lines down; it is
 * exported so U23's container-config panel can decide which controls to offer
 * WITHOUT restating the rules, and it lives here, beside its only authority,
 * rather than beside `ContainerSchema`, which has no opinion on the matter.
 *
 * `validate-doc.test.ts` pins the two together in both directions against the
 * refusal grammar. Its `UNPINNED` list — the validator holes the map cannot be
 * pinned for — is EMPTY since #859 closed the last one (`stage.maxRounds`), and
 * a third test asserts that list is exhaustive, so a new gap cannot open
 * silently.
 *
 * `join` appears on every kind because the reducer reads it on every kind: the
 * `containerJoin` helper below is applied unconditionally to all three from the
 * container's pending -> ready transition. It is the ENTRY-READINESS rule, not a
 * completion one — an earlier version of this note pointed at a
 * "container-completion path", where no such read exists.
 */
export const CONTAINER_CONFIG_FIELDS: Record<ContainerKind, readonly ContainerConfigField[]> = {
  loop: ['exitWhen', 'maxRounds', 'timeout', 'join'],
  foreach: ['items', 'batchCount', 'allowNondeterministicVars', 'join'],
  stage: ['join'],
};

/**
 * PURE structural validation of a pipeline's P2c constructs, at SAVE time
 * (complements `validateRefs`, which checks the `${}` language). Returns error
 * strings (`[]` = valid). Enforces:
 *  - every edge endpoint EXISTS, as a node or a container (#786) — and a
 *    dangling one suppresses the rules that would otherwise misdiagnose it;
 *  - container children exist as nodes and are DISJOINT across containers;
 *  - a loop declares an `exitWhen` (a `maxRounds` is only the round cap, never
 *    the exit condition) and has at least one child (an empty loop re-rounds
 *    forever), and a stage carries no `exitWhen`;
 *  - a container's `exitWhen` is a valid `${}` expr over its OWN child outputs;
 *  - a `back` edge's `to` is an ANCESTOR (a loop/stage container, or an upstream
 *    node) that forward-reaches its `from`;
 *  - a `call_pipeline` node introduces no cycle and no path deeper than
 *    `maxCallDepth` over the (statically-resolvable) call graph.
 */
export function validateDoc(doc: ValidatedDoc, options: ValidateDocOptions = {}): string[] {
  const errors: string[] = [];
  const nodeIdList = doc.nodes.map((n) => n.id);
  const nodeIdSet = new Set(nodeIdList);
  const containers = doc.containers ?? [];
  const variables = variableMapOf(doc.variables);
  const g = globalScopeOf(options, doc.nodes, doc.containers ?? []);
  const declared = new Map<string, Param>();
  for (const p of doc.params) {
    declared.set(p.name, p);
    // #843 — a `default` the run's own `coerce` will REJECT. Until this gate
    // existed the doc saved clean and failed at run start, inside a version
    // that is IMMUTABLE (DB triggers `RAISE(ABORT)` on update) and so could
    // never be repaired, only re-authored. Refusing at write is not additive —
    // it refuses docs the server used to accept — and it is safe for the reason
    // every gate here is safe: the offending fact is repairable in the editor
    // that surfaces it (U16 renders an editable `type` and `default` for EVERY
    // declared param), and a git file is repairable as text before import.
    //
    // #547 — a param DEFAULT is applied by `resolveRunParams` for any
    // un-overridden param and, for a `json`-typed default, passed through
    // `coerce` UNTOUCHED into `run.params` → the `run.started` event, where a
    // non-finite number `JSON.stringify`s to `null` and replays silently-wrong.
    // That walk is what catches a non-finite buried inside a `json` default,
    // which `coerce` returns as-is and so cannot see.
    //
    // The two OVERLAP on exactly one shape — a non-finite number as the default
    // of a non-`json` param — where both are true and say it differently. The
    // type defect wins there: someone who typed `Infinity` into a `number`
    // field is asking what that field accepts, not about replay fidelity. Only
    // the reported SENTENCE is at stake; the doc is refused either way.
    if (Object.prototype.hasOwnProperty.call(p, 'default')) {
      const defect = paramDefaultDefect(p);
      if (defect !== null) errors.push(defect);
      else errors.push(...jsonReplaySafetyErrors(`param '${p.name}' default`, p.default));
    }
  }
  errors.push(...variableDeclarationErrors(doc.variables));
  errors.push(...pipelineOutputValueErrors(doc.outputs ?? []));
  // #842 — a pipeline output is produced only by its `value`; a declared one with
  // none is never produced. A warning, not a refusal: stored versions are
  // immutable, so a newly refused doc could not be repaired in place.
  if (options.advisories !== undefined) {
    for (const o of doc.outputs ?? []) {
      if (o.value === undefined) {
        options.advisories.push(
          `output '${o.name}' has no value, so no run records anything for it — add a value`,
        );
      }
    }
  }
  const outputsById = outputsByIdOf(doc.nodes, doc.containers ?? []);
  const secureOutputIds = secureOutputIdsOf(doc.nodes, doc.containers ?? []);
  // #567 — a `foreach`'s `items` is validated against the container ENDPOINT's real
  // OUTER dominance (see `validateForeachItems`), as is any container's user
  // properties (#1673). Built lazily: only those need it, so a doc with neither
  // pays nothing.
  let graphForItems: Graph | null = null;
  const itemsGraph = (): Graph => (graphForItems ??= computeGraph(doc));

  // GLOBAL id uniqueness: node ids and container ids share ONE namespace (the
  // projection keys `state.nodes` / `state.outputs` / `endpointOutcome` by id),
  // so a duplicate or a node/container collision silently corrupts state.
  const idKind = new Map<string, 'node' | 'container'>();
  for (const id of nodeIdList) {
    if (idKind.has(id)) errors.push(`duplicate node id '${id}' (ids must be globally unique)`);
    else idKind.set(id, 'node');
  }
  for (const c of containers) {
    const prior = idKind.get(c.id);
    if (prior !== undefined) {
      errors.push(
        `container id '${c.id}' collides with an existing ${prior} id ` +
          '(node and container ids share one namespace)',
      );
    } else idKind.set(c.id, 'container');
  }

  // EDGE ENDPOINT EXISTENCE (#786). `from`/`to` is ONE string field over the
  // shared namespace built above, so an edge may legally name a node OR a
  // container — but an edge naming NEITHER used to validate clean and mint into
  // an immutable, therefore UNREPAIRABLE, version. This rule is the backstop
  // under the canvas cascades (`deleteNode`/`deleteContainer`), which until now
  // were the only thing standing between an operator and a corrupt version.
  //
  // REFUSED, never pruned: silently dropping an edge out of a submitted doc is
  // the fail-open direction, and every other rule in this function refuses too
  // — the closest analogue being the dangling container-CHILD rule below.
  //
  // Resolved against the AUTHORED `doc.edges` only, which is why no synthesized
  // id needs an exemption. The `@`-suffixed per-item instance keys of a parallel
  // foreach are minted by `instanceKey` (`instance-key.ts`) inside the REDUCER,
  // never by anything in this file, and never reach an authored edge — `'@'` is
  // in fact REFUSED in doc ids once `batchCount >= 2` (see below).
  //
  // Two PREDICATES rather than a set of dangling edges, so each rule below can
  // say which endpoint it actually depends on. A set would have to be keyed on
  // the edge object (nothing validates edge-id uniqueness, so an id-keyed one
  // would let a dangling edge suppress a well-formed namesake's diagnostics) —
  // predicates make that whole hazard unrepresentable instead of defended.
  const fromExists = (e: Edge): boolean => idKind.has(e.from);
  const endpointsExist = (e: Edge): boolean => idKind.has(e.from) && idKind.has(e.to);
  for (const e of doc.edges) {
    if (!idKind.has(e.from)) {
      errors.push(`edge '${e.id}': from '${e.from}' is not a node or container in this pipeline`);
    }
    if (!idKind.has(e.to)) {
      errors.push(`edge '${e.id}': to '${e.to}' is not a node or container in this pipeline`);
    }
  }

  // A CORRUPT `config.outputs` (#1 F13a). Reported HERE as a readable
  // diagnostic so the authoring UI can show it; `StrictNodeSchema` is what
  // actually REFUSES it on save — it runs FIRST, so this rule is unreachable
  // from the #444 write gate (a corrupt contract is a `ZodError`/400
  // `validation_error`, never `invalid_pipeline_doc`) — and the reducer fails
  // the node at run time. Reported once per node: every
  // `${nodes.<id>.output.*}` ref against a corrupt contract has the same one
  // root cause, so per-ref errors would just bury it.
  const nodeById = new Map<string, Node>(doc.nodes.map((n) => [n.id, n]));
  const switchedOff = switchedOffNodeIds(doc.nodes, containers);
  for (const node of doc.nodes) {
    const beforeNode = errors.length;
    const contract = outputsById.get(node.id);
    if (contract?.kind === 'invalid') {
      errors.push(`node '${node.id}': config.outputs is malformed (${contract.reason})`);
    }
    // #1600 C0c — an inactive node is left out of every per-node rule below, the
    // #1480 run-ability check included: it never runs, so an unfinished or
    // unknown config is legal while it is switched off (ADF's placeholder use).
    // The structural checks (ids, edges, containers, cycles) and the parse-level
    // `StrictNodeSchema` rules still hold, and so does the output contract above:
    // a downstream ref validates against it whether or not the node is active.
    // (#1669's warning for an inactive `if`/`switch` is in the branch-edge loop.)
    // #1600 C0e — a child of an inactive container never runs either.
    if (switchedOff.has(node.id)) continue;
    // #1 F4 — where a secure flag cannot be honoured, refuse it rather than accept
    // a promise the run would break.
    validateSecurePolicy(node, errors);
    // #1600 C0a — likewise a timeout on a node nothing would time out.
    validateTimeoutPolicy(node, errors);
    // #4 A1 — an `if`'s boolean condition must be WHOLE-VALUE (save-time half).
    if (node.type === IF_ACTIVITY_TYPE) validateIfCondition(node, errors);
    // #4 A2 — a `switch`'s `on` + `cases` shape (save-time half).
    if (node.type === SWITCH_ACTIVITY_TYPE) validateSwitchConfig(node, errors);
    // #4 A7 — a `fail`'s `message` presence (save-time half).
    if (node.type === FAIL_ACTIVITY_TYPE) validateFailConfig(node, errors);
    // #844 V5 — a `set_variable`/`append_variable`'s variable + value (save-time half).
    if (isVariableWriterType(node.type)) {
      validateVariableWriteConfig(
        node,
        variables,
        isReturnValueNode(node) && foreachOwned(node.id, containers),
        errors,
      );
    }
    // #4 A8 — a `filter`'s `items`+`predicate` presence + whole-value shape.
    if (node.type === FILTER_ACTIVITY_TYPE) validateFilterConfig(node, errors);
    // #4 A6 — a `wait`'s `seconds` presence + whole-value shape (number field).
    if (node.type === WAIT_ACTIVITY_TYPE) validateWaitConfig(node, errors);
    // #4 A13 — a `webhook`'s `timeoutSeconds` presence + whole-value shape.
    if (node.type === WEBHOOK_ACTIVITY_TYPE) validateWebhookConfig(node, errors);
    // #4 A9 — an `execute_pipeline` MUST carry a `Node.call` (save-time half).
    if (node.type === EXECUTE_PIPELINE_ACTIVITY_TYPE) validateExecutePipelineConfig(node, errors);
    // #2 L4a — an `llm_call`'s structured output surface (outputMode/outputSchema).
    if (node.type === LLM_CALL_ACTIVITY_TYPE) {
      validateLlmCallOutput(node, errors);
      validateLlmCallTools(node, errors); // #2 L10a — the tools config surface
      validateLlmCallConversation(node, errors); // #2 L12 — the conversation surface
      validateLlmCallCapture(node, errors); // #605 — the capture surface
    }
    // #2 L11b — an `agent_task`'s optional structured `outputSchema` subset.
    if (node.type === AGENT_TASK_ACTIVITY_TYPE) validateAgentTaskOutput(node, errors);
    // #1600 OR41 C10a — a Script block's SQL and Type are literal (§8). Replayed
    // here because the schema gate drops an issue at a `${}` value.
    if (node.type === SCRIPT_ACTIVITY_TYPE) {
      for (const issue of scriptBlockIssues(node.config)) {
        errors.push(`node.${node.id}.blocks[${issue.path[0]}].${issue.path[1]}: ${issue.message}`);
      }
    }
    // #996 §8 — a `copy`'s mapping column names must be LITERAL identifiers.
    if (node.type === COPY_ACTIVITY_TYPE) {
      validateCopyMappingIdentifiers(node, errors);
      validateCopyMappingShape(node, errors); // #1176 — the three cross-row rules
      validateCopyKeyColumns(node, errors); // #1600 C3a — Upsert's Key columns
      // #1600 C3c — Auto-create's case collision, for #1176's reason.
      const tableIssue = copyTableOptionIssue(node.config);
      if (tableIssue !== null) errors.push(`node.${node.id}.tableOption: ${tableIssue}`);
      const scriptIssue = preCopyScriptIssue(node.config); // #1600 C3b — §8, literal SQL
      if (scriptIssue !== null) errors.push(`node.${node.id}.preCopyScript: ${scriptIssue}`);
      const skipIssue = copySkipIncompatibleIssue(node.config); // #1600 C6d-1 — not with Upsert
      if (skipIssue !== null) errors.push(`node.${node.id}.skipIncompatibleRows: ${skipIssue}`);
      const verifyIssue = copyVerifyConsistencyIssue(node.config); // #1600 C6e-1 — not with Upsert
      if (verifyIssue !== null) {
        errors.push(`node.${node.id}.validateDataConsistency: ${verifyIssue}`);
      }
      // #1600 C5a — Automatic keys its stored watermark by the activity and its
      // source, and an iteration does not identify what it copied.
      if (
        node.config['load'] === 'incremental' &&
        (node.config['watermarkFrom'] ?? 'automatic') === 'automatic' &&
        ownedByKind(node.id, containers, ['foreach', 'loop'])
      ) {
        errors.push(
          `node.${node.id}.watermarkFrom: Watermark from Automatic cannot run inside a ForEach ` +
            'or Until — an iteration does not identify what it copied; use Expression with a ' +
            'watermark per item',
        );
      }
    }
    // #1600 C5b — a Files as-is copy's Load stays literal (the dispatch schema
    // would leave a `${}` one for dispatch), and Incremental, always Automatic
    // there, keys its stored time by the activity and its folders, which an
    // iteration does not identify.
    if (node.type === COPY_FILES_ACTIVITY_TYPE) {
      for (const found of copyFilesIncrementalIssues(node.config)) {
        errors.push(`node.${node.id}.${found.field}: ${found.message}`);
      }
      if (
        node.config['load'] === 'incremental' &&
        ownedByKind(node.id, containers, ['foreach', 'loop'])
      ) {
        errors.push(
          `node.${node.id}.load: Load Incremental cannot run inside a ForEach or Until — an ` +
            'iteration does not identify what it copied; use Load Full with Modified between per item',
        );
      }
    }
    // #1480 — an unknown `type`, or a literal config the adapter would refuse
    // at dispatch, is refused here: a version that saves must be one that runs.
    // Only for a node the hand-written rules above found clean: they are the
    // more specific diagnostics for the fields they own, and the dispatch schema
    // replays several of them (`llm_call`'s output coupling, `copy`'s cross-row
    // mapping rules), so running both would report one fault twice.
    if (errors.length === beforeNode && options.activityChecks !== false)
      errors.push(...activityNodeErrors(node, options.catalog));
    // #2 L13b — connectionParams shape rules (activity-agnostic: any
    // connection-bound node may carry bindings). Both refusals follow the L12
    // call-node precedent: config that would be silently INERT is refused with
    // a diagnostic, never dropped. On a call node the child pipeline owns
    // dispatch (the executor never resolves a connection for it); without a
    // `connectionId` there is no connection to bind, so the record could never
    // apply. An EMPTY `{}` still signals intent and is refused the same way.
    if (node.connectionParams !== undefined) {
      if (node.call !== undefined) {
        errors.push(
          `node.${node.id}: connectionParams have no effect on a call node ` +
            "(its dispatch and connection are the child pipeline's) — remove them",
        );
      } else if (node.connectionIds !== undefined) {
        // M1 (#1104) — a PAIRED node has two connections, and `connectionParams`
        // is a single flat record with no side. Binding it to one end silently
        // (source, say) would be a guess the operator cannot see; per-side
        // bindings are not modelled. Fail CLOSED — refusing now leaves the
        // semantics free to be specced later, whereas a silent default would
        // have to be preserved or broken.
        errors.push(
          `node.${node.id}: connectionParams cannot bind against connectionIds ` +
            '(a paired node has two connections and these bindings name no side) — remove them',
        );
      } else if (node.connectionId === undefined) {
        errors.push(
          `node.${node.id}: connectionParams need a connectionId to bind against ` +
            '(without one the bindings are silently inert) — bind a connection or remove them',
        );
      }
    }
    // M1 (#1104) — the paired binding's own shape rules, in the same
    // silently-inert-config idiom (the L12 call-node precedent). Both are
    // activity-AGNOSTIC and decidable from the doc alone: whether the node's
    // ACTIVITY accepts a pair is a catalog question, and — exactly as for a
    // stray `connectionId` on a connection-less activity — that check stays at
    // DISPATCH, where the catalog is the executor's, not the validator's.
    if (node.connectionIds !== undefined) {
      if (node.call !== undefined) {
        errors.push(
          `node.${node.id}: connectionIds have no effect on a call node ` +
            "(its dispatch and connections are the child pipeline's) — remove them",
        );
      } else if (node.connectionId !== undefined) {
        errors.push(
          `node.${node.id}: connectionId and connectionIds are mutually exclusive ` +
            '(which one binds would be undecidable) — keep the single or the pair, not both',
        );
      }
    }
    // M3 (#1117) — the dataset pair's own shape rule, and there is exactly ONE.
    // A `call` node's dispatch and refs belong to the child pipeline, so a
    // dataset address on it could never apply: silently-inert config is refused
    // with a diagnostic, never dropped (the L12 call-node precedent, same idiom
    // as the two blocks above).
    //
    // What is DELIBERATELY absent is a mutual exclusion with `connectionId` or
    // `connectionIds`. A store and an address within that store are two
    // different facts, so a heterogeneous `copy` binds both, and a source-only
    // reader (M12 `lookup`) will bind a single `connectionId` alongside a
    // dataset. Refusing either combination here would make the M5/M12 activities
    // unauthorable. Whether a node's ACTIVITY accepts datasets at all is a
    // catalog question and stays at DISPATCH, exactly as it does for a stray
    // `connectionId` on a connection-less activity.
    if (node.datasetIds !== undefined && node.call !== undefined) {
      errors.push(
        `node.${node.id}: datasetIds have no effect on a call node ` +
          "(its dispatch and refs are the child pipeline's) — remove them",
      );
    }
    // #1144 — `datasetParams`' shape rules, the silently-inert-config idiom of
    // the blocks above, and `connectionParams`' polarity for an empty record:
    // `{}` is harmless beside a binding it could apply to and refused where it
    // could never apply. Each END binds against the matching `datasetIds` end.
    if (node.datasetParams !== undefined) {
      if (node.call !== undefined) {
        errors.push(
          `node.${node.id}: datasetParams have no effect on a call node ` +
            "(its dispatch and refs are the child pipeline's) — remove them",
        );
      } else if (node.datasetIds === undefined) {
        errors.push(
          `node.${node.id}: datasetParams need datasetIds to bind against ` +
            '(without a dataset the bindings are silently inert) — bind a dataset or remove them',
        );
      } else if (node.datasetParams.source !== undefined && node.datasetIds.source === undefined) {
        // #1600 C1q — `source` became optional beside an inline source, whose
        // values go in its own `parameters`, so this end can dangle too.
        errors.push(
          `node.${node.id}: datasetParams.source needs a source dataset to bind against ` +
            '(an inline source takes its values in its own parameters) — move them there or remove them',
        );
      } else if (node.datasetParams.sink !== undefined && node.datasetIds.sink === undefined) {
        errors.push(
          `node.${node.id}: datasetParams.sink needs a sink dataset to bind against ` +
            '(without one the bindings are silently inert) — bind a sink dataset or remove them',
        );
      }
    }
    validateInlineDatasets(node, errors);
    // #796 item 2 — a `wait: false` call never receives its child's result, so
    // declared outputs could never be produced. Same idiom as above: refused,
    // not dropped. `outputsByIdOf` is the other half — it gives such a node an
    // EMPTY declared contract, so a `${}` naming one of its outputs is refused
    // too, and the reducer re-checks at `call.detached` for a stored doc.
    // An EMPTY declaration declares nothing a detached call could fail to
    // produce, so only a non-empty one is refused.
    const declared = node.config['outputs'];
    if (
      node.call !== undefined &&
      callDetaches(node.call) &&
      declared !== undefined &&
      !(Array.isArray(declared) && declared.length === 0)
    ) {
      errors.push(
        `node.${node.id}: a call that does not wait for its child returns no outputs ` +
          '— remove the declared outputs, or wait for the child',
      );
    }
  }

  // Node-only forward reachability + the container index, for the back-edge
  // reset-body (no-progress) guard below — computed via the SSOT helpers so the
  // reducer and this validator agree on which nodes a bounce resets.
  const containerById = new Map<string, Container>(containers.map((c) => [c.id, c]));
  const descendants = nodeDescendants(doc);

  // Container children: existence + disjointness; loop/stage exit configuration.
  // Ownership (disjointness) is resolved by the shared `containerMembership` SSOT,
  // FIRST-declared-wins, so the reducer classifies edges and neutralizes duplicates
  // against the SAME owner this validator names — the divergence #492 closed, where
  // the reducer silently took the LAST owner instead. Existence and loop/stage
  // config stay here.
  const { owner: childOwner } = containerMembership(containers);
  for (const c of containers) {
    for (const ch of c.children) {
      if (!nodeIdSet.has(ch)) {
        errors.push(`container '${c.id}': child '${ch}' is not a node in this pipeline`);
      }
      // Disjointness read from the shared owner map (FIRST-wins): a child whose
      // resolved owner is some OTHER container is a duplicate here. Emitted per
      // occurrence, interleaved with the existence error, to keep this validator's
      // error ARRAY — not just its message text — byte-identical to the pre-#492
      // pass this replaced.
      const own = childOwner.get(ch);
      if (own !== undefined && own !== c.id) {
        errors.push(
          `container '${c.id}': child '${ch}' already belongs to container '${own}' (children must be disjoint)`,
        );
      }
    }
    // #1600 OR41 C0e — an INACTIVE container never enters, so the rules that only
    // a run needs (a loop's exitWhen and body, a foreach's items and body, and
    // the `${}` scans of exitWhen/items) are left out, as for an inactive
    // activity: it can stand in for an unfinished one. Shape rules still hold —
    // children exist and are disjoint, a dead field is refused, and the parallel
    // `@`-id and back-edge rules apply — as an inactive node keeps its parse rules.
    const live = !isInactive(c);
    if (live && c.kind === 'loop' && c.exitWhen === undefined) {
      errors.push(
        `container '${c.id}': a loop needs an exitWhen ` +
          '(maxRounds is only the round cap, not the exit condition)',
      );
    }
    // The container counterpart of the back-edge no-progress rule below. A loop
    // with no children re-rounds forever: the round is vacuously terminal, the
    // reset returns nothing to `pending`, so `exitWhen` can never change. The
    // reducer refuses it too (`stepContainers` → `no_progress`) — it has to, for
    // the rows written before the #444 write gate, which were never validated —
    // but a doc this broken should be reported here as well, not only discovered
    // at run time.
    // Counts only children that RESOLVE to a node, which is what makes this the
    // reducer's rule rather than a near-miss of it: the reducer tests the body it
    // will actually run (non-node children are neutralized at the bind), so a
    // loop whose only child is a container id is empty to the reducer. Testing
    // raw `children.length` here would let exactly that doc — the one that makes
    // #487 and this fix inseparable — pass the validator and still fail the run.
    if (live && c.kind === 'loop' && c.children.filter((ch) => nodeIdSet.has(ch)).length === 0) {
      errors.push(
        `container '${c.id}': makes no progress — a loop needs at least one child ` +
          '(an empty loop re-rounds forever: a round resets nothing, so exitWhen never changes)',
      );
    }
    if (c.kind === 'stage' && c.exitWhen !== undefined) {
      errors.push(`container '${c.id}': exitWhen is only meaningful on a loop, not a stage`);
    }
    // Symmetric to the exitWhen/maxRounds refusals: `items` is foreach-only, so a
    // stray `items` on a loop/stage is a dead field — refuse it LOUDLY rather than
    // silently accept it (the reducer ignores it, so nothing else would surface it).
    if (c.kind !== 'foreach' && c.items !== undefined) {
      errors.push(`container '${c.id}': items is only meaningful on a foreach, not a ${c.kind}`);
    }
    // #4 A17 — `timeout` is a WALL-CLOCK bound on a re-rounding loop; a `stage`/
    // `foreach` runs its body a fixed number of times and cannot spin, so a timeout
    // there is a dead field. Refuse it LOUDLY (the reducer only arms it for a loop,
    // so nothing else would surface a stray one), symmetric to the exitWhen/items
    // loop-vs-foreach refusals.
    if (c.kind !== 'loop' && c.timeout !== undefined) {
      errors.push(`container '${c.id}': timeout is only meaningful on a loop, not a ${c.kind}`);
    }
    // #859 — `maxRounds` is a loop's ROUND CAP. A stage and a foreach each run
    // their body a fixed number of times (once, and once per item), so the field
    // is as dead on either as `timeout` is, and the reducer reads it only in the
    // loop arm.
    //
    // ONE `kind !== 'loop'` rule, deliberately, rather than a stage-specific rule
    // added beside the foreach one. Until #859 this was the only config field
    // with a per-kind refusal that had been written for just ONE of the two
    // illegal kinds — refused on a foreach, silently accepted on a stage — which
    // is exactly the asymmetry that let the hole sit unnoticed. Stating it the
    // way `items`/`timeout`/`batchCount` state theirs makes a future kind legal
    // or illegal by the same single predicate. `ContainerKind` is closed
    // (`loop | stage | foreach`), so this is exhaustive today, and a kind added
    // later fails CLOSED — refused until someone decides otherwise — which is the
    // direction #859 exists to protect.
    //
    // The foreach MESSAGE is unchanged (`${c.kind}` renders `not a foreach`), but
    // its POSITION in the returned array is not: it is emitted here rather than
    // inside the `c.kind === 'foreach'` block below, so a foreach carrying both a
    // stray `maxRounds` AND a foreach-specific defect now reports them in the
    // other order. Stated rather than glossed, because ~50 lines up the child
    // existence/disjointness rules keep their interleaving deliberately to hold
    // the error ARRAY byte-identical (#492). That discipline is not being dropped
    // here, it does not reach: it was pinned for a rule whose ORDER was the
    // behaviour under test. Nothing consumes this array positionally — the server
    // returns it whole (`InvalidPipelineDocError`, capped at 100 by count) and the
    // canvas badge renders all of it — and no test pins the pair.
    if (c.kind !== 'loop' && c.maxRounds !== undefined) {
      errors.push(`container '${c.id}': maxRounds is only meaningful on a loop, not a ${c.kind}`);
    }
    // #4 A4b (#566 slice 2) — `batchCount` is foreach-only, mirroring the `items`
    // rule: on a loop/stage it is a dead field, refused LOUDLY rather than
    // silently accepted.
    if (c.kind !== 'foreach' && c.batchCount !== undefined) {
      errors.push(
        `container '${c.id}': batchCount is only meaningful on a foreach, not a ${c.kind}`,
      );
    }
    // #844 V5 — the variable-guard opt-in exempts a parallel foreach BODY; a loop
    // or stage has none, so the field would be dead — refused like `batchCount`.
    if (c.kind !== 'foreach' && c.allowNondeterministicVars !== undefined) {
      errors.push(
        `container '${c.id}': allowNondeterministicVars is only meaningful on a foreach, ` +
          `not a ${c.kind}`,
      );
    }
    // #4 A4 — a `foreach` iterates its body once per element of `items`; it needs
    // an items expression and takes NEITHER a loop's exitWhen NOR its maxRounds
    // (it is bounded by items.length, not a predicate/cap). A zero-CHILD foreach
    // terminates (it is not the loop's infinite-re-round hazard) but is useless,
    // so it is refused for parity with the loop child-count rule.
    if (c.kind === 'foreach') {
      if (live && c.items === undefined) {
        errors.push(
          `container '${c.id}': a foreach needs an items expression ` +
            '(the ${} array the body iterates)',
        );
      }
      if (c.exitWhen !== undefined) {
        errors.push(`container '${c.id}': exitWhen is only meaningful on a loop, not a foreach`);
      }
      // `maxRounds` was refused HERE until #859; it is now the generic
      // `kind !== 'loop'` rule above, which covers a stage too and emits the
      // identical message for a foreach.
      if (live && c.children.filter((ch) => nodeIdSet.has(ch)).length === 0) {
        errors.push(`container '${c.id}': a foreach needs at least one child (its per-item body)`);
      }
      if (live && c.items !== undefined)
        validateForeachItems(
          c,
          declared,
          variables,
          g,
          outputsById,
          secureOutputIds,
          itemsGraph(),
          errors,
          options.variableReads,
        );
      // #4 A4b (#566 slice 2) — PARALLEL mode (`batchCount >= 2`) refusals. Both
      // rules exist because parallel items are namespaced per instance key
      // (`<nodeId>@<i>`) while two pieces of machinery stay keyed by BARE doc ids:
      //   - back-edges: `fireBackEdges`' bounce counters + reset bodies address
      //     bare ids, so a back-edge touching a parallel body would be silently
      //     dead (never fire, never cap) — refused rather than left inert.
      //   - `@` in any doc entity id collides with the instance-key grammar
      //     (`parseInstanceKey` matches `<id>@<digits>`), so an event for the
      //     literal node could fold onto another node's item instance.
      // Sequential mode (absent / 1) is untouched — neither rule applies.
      if (isParallelForeach(c)) {
        for (const e of doc.edges) {
          if (e.back !== true) continue;
          if (touchesParallelBody(c, e)) {
            errors.push(
              `container '${c.id}': cannot combine batchCount >= 2 with back-edge '${e.id}' ` +
                `touching its body — back-edge machinery is keyed by bare node ids and would be ` +
                `silently dead under per-item instances`,
            );
          }
        }
        const offenders = [...doc.nodes.map((n) => n.id), ...containers.map((cc) => cc.id)].filter(
          (id) => id.includes('@'),
        );
        for (const id of offenders) {
          errors.push(
            `container '${c.id}': batchCount >= 2 reserves '@' in ids for per-item instance ` +
              `keys, but '${id}' contains one — rename it or drop batchCount`,
          );
        }
      }
    }
    if (live && c.exitWhen !== undefined) {
      validateExitWhen(
        c,
        declared,
        variables,
        g,
        outputsById,
        secureOutputIds,
        errors,
        options.variableReads,
      );
    }
    // #1673 — a container's user properties resolve as it ENTERS, against its
    // endpoint's OUTER scope: the one `items` is checked in (none of its
    // children has run, and no `${item}` exists yet, so both are refused). Refs,
    // types, secure-output reads and secret refs as an activity's (C0d), and
    // their variable reads counted. Indexed by row, as an activity's are.
    if (live && c.userProperties !== undefined && c.userProperties.length > 0) {
      const scope = {
        ...containerEntryScope(
          c,
          declared,
          variables,
          g,
          outputsById,
          secureOutputIds,
          itemsGraph(),
        ),
        ...readsFor(options.variableReads, c.id),
      };
      for (const [i, prop] of c.userProperties.entries()) {
        scan(`container.${c.id}.userProperties[${i}].value`, prop.value, scope, errors);
      }
    }
  }

  // A child's FORWARD edges must stay WITHIN its container: a cross-boundary
  // edge (exactly one endpoint a child, or children of different containers)
  // breaks encapsulation — the outside node would run from the child's terminal
  // before the container exits. Back-edges are exempt (a child may back-edge to
  // its own enclosing container). Top-level ↔ container-id edges are fine (both
  // have no child-owner).
  //
  // The CONDITION is `crossesContainerBoundary` — the same predicate the canvas
  // refuses a connection DRAG with (U6c), so the gesture the canvas blocks and
  // the save this gate refuses cannot drift apart. Only the condition is shared:
  // the message below stays here, so this validator's error ARRAY is unchanged.
  for (const e of doc.edges) {
    if (e.back) continue;
    // #786, same reason as the branch and back-edge loops — and this one is NOT
    // self-neutralising, which a first reading assumed it was. The predicate is
    // `owner.get(from) !== owner.get(to)`, so an absent id's very ABSENCE from
    // `childOwner` makes the comparison unequal whenever the other endpoint is a
    // child: `a → ghost` with `a` inside a stage reports a boundary crossing to a
    // container that does not exist. `endpointsExist` because this rule reads
    // BOTH endpoints. (A ghost LISTED as a container's child does get an
    // owner — `containerMembership` is built over raw `children` — so the
    // mirror shape misfires too.)
    if (!endpointsExist(e)) continue;
    if (crossesContainerBoundary(childOwner, e.from, e.to)) {
      // Looked up INSIDE the branch: the owners are message material only, and
      // the overwhelmingly common edge does not cross, so the non-crossing pass
      // stays at the predicate's two lookups rather than four.
      const fromOwner = childOwner.get(e.from);
      const toOwner = childOwner.get(e.to);
      const loc = (id: string, owner: string | undefined): string =>
        owner !== undefined ? `'${id}' (child of '${owner}')` : `'${id}'`;
      errors.push(
        `edge '${e.id}': crosses a container boundary ${loc(e.from, fromOwner)} → ` +
          `${loc(e.to, toOwner)}; a child's forward edges must stay within its container`,
      );
    }
  }

  // Business `branch` edges (#4 A0): the REAL rule now that `if` routes them — a
  // branch edge is valid iff its SOURCE is a branching activity that DECLARES the
  // label. `if` declares exactly {'true','false'}; any other source type (or a
  // container) declares none, so a branch edge off it can never satisfy at run
  // time (`edgeState` reads `state.branches`, which only an `if` populates). This
  // replaces the pre-A0 blanket "not routable yet" error. Advisory like every
  // rule here (canvas badge + the #444 write gate); PARSE stays permissive
  // (`EdgeSchema`) so a pre-gate git import round-trips one unchanged. A2 (switch)
  // extends `declaredBranchesOf` with the node's configured case labels + default.
  const inactiveBranchWarned = new Set<string>();
  for (const e of doc.edges) {
    if (e.on !== 'branch') continue;
    // A dangling source is already reported by its true name (#786). Falling
    // through would add "is not a branching activity" — a wrong ANSWER about a
    // node that simply does not exist. One true error beats two, one misleading.
    //
    // `fromExists`, NOT `endpointsExist`: this rule reads only the source, so a
    // dangling `to` must not suppress it. Such a branch edge has two independent
    // faults — an absent target AND a source that cannot route — and reporting
    // one fault per save costs the author a round trip.
    if (!fromExists(e)) continue;
    const src = nodeById.get(e.from);
    const branches = src === undefined ? undefined : declaredBranchesOf(src);
    // #1669 — an inactive `if`/`switch` records no branch, so every branch edge
    // off it skips (C0c silences the run's dead-branch diagnostic for it). Said
    // once per node, as a warning: it is what Mark as decides, not a fault.
    if (
      g.advisories !== undefined &&
      src !== undefined &&
      branches !== undefined &&
      isInactive(src) &&
      !inactiveBranchWarned.has(src.id)
    ) {
      inactiveBranchWarned.add(src.id);
      g.advisories.push(
        `node '${src.id}': inactive, so it records no branch and none of its branch edges fires`,
      );
    }
    if (branches === undefined) {
      errors.push(
        `edge '${e.id}': source '${e.from}' is not a branching activity — only an ` +
          `'if' (true/false) or a 'switch' (its cases/default) emits a branch outcome`,
      );
    } else if (!branches.has(e.branch)) {
      errors.push(
        `edge '${e.id}': source '${e.from}' does not declare branch '${e.branch}' — ` +
          `it routes only ${[...branches].map((b) => `'${b}'`).join('/')}`,
      );
    }
  }

  // The FORWARD graph (all edges minus `back:true`) must be a DAG — a forward
  // cycle wedges the walk: its nodes never become ready, so `settle` emits no
  // command. #491's backstop now terminalizes such a run as
  // `failure{reason:'stalled'}` instead of hanging it forever, but that is
  // CONTAINMENT, not permission — the run still does nothing the author asked
  // for, so this stays a hard error and #444's write gate still refuses the doc.
  // (Not every forward cycle stalls: one whose skip enters from outside
  // terminalizes every node without running it. It is refused all the same.)
  errors.push(...forwardCycleErrors(doc, containers));

  // Back-edge ancestry: `to` must forward-reach `from` (a container also
  // "reaches" — encloses — its own children). Plus every back-edge MUST declare
  // `maxBounces` (an unbounded loop never terminates) and must actually make
  // PROGRESS — its reset body must include its own source, else firing it resets
  // nothing and `fireBackEdges` re-sees the same satisfied edge forever.
  const reach = forwardReach(doc, containers);
  for (const e of doc.edges) {
    if (!e.back) continue;
    // `maxBounces` FIRST, before the #786 skip below: its absence needs no id to
    // resolve, so it is independently true of a dangling endpoint and is reported
    // either way. (An earlier draft skipped it too and documented the deferral as
    // a conscious trade — it isn't one, it is just avoidable.)
    if (e.maxBounces === undefined) {
      errors.push(
        `back-edge '${e.id}': must declare maxBounces ` + '(an unbounded back-edge loops forever)',
      );
    }
    // The two rules BELOW both resolve ids, so a dangling endpoint would draw
    // derived misdiagnoses from each (#786): ancestry, because an absent id
    // reaches nothing, and no-progress, because a reset body cannot contain an
    // absent source. Both would be wrong answers about an id that is simply not
    // there, burying the one error that explains them.
    if (!endpointsExist(e)) continue;
    if (!reachesAncestor(reach, e)) {
      errors.push(
        `back-edge '${e.id}': its target '${e.to}' must be an ancestor of '${e.from}' ` +
          '(a loop/stage container or an upstream node that reaches it)',
      );
    }
    if (!resetsOwnSource(e, nodeIdList, descendants, containerById)) {
      errors.push(
        `back-edge '${e.id}': makes no progress — its reset body must include its ` +
          `source '${e.from}' (a container-targeted back-edge whose source is outside ` +
          'the container, or a body that never re-runs the source, re-fires forever)',
      );
    }
  }

  errors.push(...validateCallGraph(doc, options));
  return errors;
}

/** Validate a container's `exitWhen` `${}` refs point only at its OWN children. */
/**
 * The business branch labels an activity DECLARES it can emit (#4 A0) — the ONE
 * SSOT the branch-edge rule reads, so the declared set and the reducer's routing
 * (`edgeState` over `state.branches`) cannot drift. `if` routes exactly
 * `true`/`false`; every other type — and a container — declares none
 * (`undefined`: only a control branching activity routes). A2 extends this with a
 * `switch`'s configured case labels + `default`.
 *
 * EXPORTED for the canvas's branch picker (U6a): offering exactly this set is
 * what makes the picker unable to author an edge the rule above would refuse.
 * The tri-state return is load-bearing to that caller too — `undefined` ("this
 * source can never emit a branch") must hide the branch group, NOT show an
 * empty one, so do not let a caller collapse it to `new Set()`.
 *
 * It stays HERE, beside the rule that reads it, rather than moving to the
 * catalog as an `ActivityDefinition` field: a `switch`'s labels are derived from
 * `node.config.cases`, so a catalog entry would have to hold a function over a
 * `Node`, unlike every other field there.
 *
 * SETTLED by U19, which was where that move was to be decided: it does not move.
 * U19 gave every node one source PORT per condition it can route, and its port
 * set (`web/pages/pipeline/ports.ts`, `declaredConditionsOf`) is the third
 * caller — so the catalog would now have to carry the function for the canvas
 * as well as for the rule, rather than instead of it. The four OPERATIONAL
 * outcomes are the part that could have been a catalog field, and deliberately
 * are not one either: every activity declares all four, because the reducer
 * decides an outcome at run time from what the activity did, and a per-
 * definition `outcomes` list would claim knowledge the engine does not have.
 */
export function declaredBranchesOf(node: Node): Set<string> | undefined {
  if (node.type === IF_ACTIVITY_TYPE) return new Set([IF_BRANCH_TRUE, IF_BRANCH_FALSE]);
  if (node.type === SWITCH_ACTIVITY_TYPE) {
    // A `switch` declares its configured case labels PLUS the implicit `default`
    // fallthrough (`evalSwitchBranch` routes an unmatched value there). Only
    // STRING case entries count — a malformed non-string case is reported by
    // `validateSwitchConfig`, and including it here would just double up the noise.
    const rawCases = node.config['cases'];
    const cases = Array.isArray(rawCases)
      ? rawCases.filter((c): c is string => typeof c === 'string')
      : [];
    return new Set([...cases, SWITCH_DEFAULT_BRANCH]);
  }
  return undefined;
}

/**
 * #4 A1 — the SAVE-TIME half of the `if`-condition rule the reducer's
 * `evalIfBranch` enforces at run time (both halves, or the rule is decorative —
 * the E2/E6 split `exitWhen` follows). Whole-value ONLY: an EMBEDDED expression
 * (`x${c}y`) can only ever resolve to a STRING, never a boolean, so it can never
 * route — refuse it at save. The condition's `${}` refs are already
 * existence+grammar checked doc-wide by `validateRefs`; the boolean TYPE of the
 * whole expression is enforced by the reducer at run time (`evalIfBranch` throws
 * a non-boolean → `invalid_event`) rather than re-derived here, which would need
 * this validator to rebuild the per-node ref scope `validateRefs` already owns —
 * a deliberate, documented deferral, not a gap (both halves are covered).
 */
function validateIfCondition(node: Node, errors: string[]): void {
  const where = `node.${node.id}.condition`;
  const raw = node.config['condition'];
  if (typeof raw !== 'string' || raw.trim() === '') {
    errors.push(
      `${where}: an if needs a boolean condition expression ` +
        `(e.g. \${equals(nodes.check.output.ok, 'true')})`,
    );
    return;
  }
  validateWholeValue(where, raw, errors, 'condition');
}

/**
 * #1600 OR41 C1q — the save rules for `Node.inlineDatasets` (catalogue spec
 * §4.1, Source "Database" row). Whether the node's ACTIVITY accepts the kind,
 * and whether its bound connection can hold it, stay at DISPATCH, `datasetIds`'
 * posture: the connection is a mutable row and may be a `${}` ref.
 */
function validateInlineDatasets(node: Node, errors: string[]): void {
  const inline = node.inlineDatasets?.source;
  if (inline === undefined) {
    // `datasetIds.source` is optional only so an inline source can stand in
    // for it; a sink-only address still names no data to read.
    if (node.datasetIds !== undefined && node.datasetIds.source === undefined) {
      errors.push(
        `node.${node.id}: datasetIds names no source dataset and the node has no inline source ` +
          '(a sink alone names no data to read) — bind a source dataset or an inline source',
      );
    }
    return;
  }
  if (node.call !== undefined) {
    errors.push(
      `node.${node.id}: inlineDatasets have no effect on a call node ` +
        "(its dispatch and refs are the child pipeline's) — remove them",
    );
    return;
  }
  if (node.datasetIds?.source !== undefined) {
    errors.push(
      `node.${node.id}: a source dataset and an inline source both name the source — keep one`,
    );
  }
  // #1478 — an inline FILE is Copy's alone, and the activity type is not a
  // mutable row, so it is refused here rather than first at dispatch. A Table
  // or Query keeps the dispatch-only posture above.
  // #1600 C2b — Inline rows likewise: they are a rows Copy's own.
  if (
    (inline.kind === 'delimited' || inline.kind === 'inline') &&
    !inlineSourceKindsFor(node.type, getActivity(node.type)?.datasetKinds?.source ?? []).includes(
      inline.kind,
    )
  ) {
    errors.push(
      `node.${node.id}: an inline ${inline.kind} source is not valid for activity '${node.type}' — bind a saved dataset`,
    );
  }
  const issues = inlineDatasetConfigIssues(inline.kind, inline.config);
  if (issues !== null) {
    errors.push(`node.${node.id}: the inline ${inline.kind} source is not valid: ${issues}`);
  }
  const literalIssue = inlineLiteralIssue(inline.kind, inline.config);
  if (literalIssue !== null) errors.push(`node.${node.id}: ${literalIssue}`);
  const rowsIssue = inlineRowsContentIssue(inline.kind, inline.config);
  if (rowsIssue !== null) errors.push(`node.${node.id}: ${rowsIssue}`);
}

/**
 * #996 §8 (M5 slice 4c, #1139) — a `copy`'s mapping COLUMN NAMES must be literal.
 *
 * IDENTIFIER-ONLY. It is not the whole of what this gate says about a copy —
 * `validateCopyMappingShape` below adds the three CROSS-ROW rules (#1176) — but
 * per-FIELD types remain the adapter's (`copyDispatchInputSchema`) and the
 * canvas schema's, because `Node.config` is opaque to this validator and §13
 * gives the authoring surface to M8's mapping panel. So every malformed shape
 * below is a SILENT SKIP — there is nothing THIS rule has to say about it.
 *
 * Why the rule cannot live at dispatch, which is where every other
 * `copy` check lives. §8's argument, and it is the whole reason this function
 * exists: substitution happens in the REDUCER, so by the time a mapping reaches
 * an adapter an interpolated column name is an ordinary string and the adapter
 * cannot tell it came from an expression. The distinction only exists at save
 * time, so the rule has to be enforced at save time or not at all.
 *
 * `source` and `sink` are the only identifier fields on a copy NODE. `mode` is a
 * closed enum re-parsed at dispatch, not an identifier; `expression` is a VALUE
 * and is explicitly ALLOWED to be `${}` — §8's first bullet is that values bind
 * as query parameters, which is what makes them safe by construction rather than
 * by escaping. Refusing `expression` here would break the one escape hatch the
 * section grants.
 *
 * The DATASET half of §8 is already enforced elsewhere and needs nothing here:
 * `catalog/dataset-config.ts`'s `SQL_IDENTIFIER_RE` makes a `${}` table or schema
 * name unparseable as a `table`/`query` dataset config in the first place.
 */
function validateCopyMappingIdentifiers(node: Node, errors: string[]): void {
  const rows = node.config['mapping'];
  if (!Array.isArray(rows)) return;
  rows.forEach((row, i) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return;
    for (const field of ['source', 'sink'] as const) {
      const value = (row as Record<string, unknown>)[field];
      if (typeof value !== 'string') continue;
      if (interpolationMode(value).mode === 'literal') continue;
      errors.push(
        `node.${node.id}.mapping[${i}].${field}: a column name must be a literal, not a ` +
          `\${} expression — §8 prohibits a dynamic identifier because it cannot bind as a ` +
          `query parameter (put the expression in 'expression', which is a VALUE and may be dynamic)`,
      );
    }
  });
}

/**
 * #1600 OR41 C3a — Upsert's Key columns are identifiers, so §8 applies to them
 * exactly as to a mapping's `sink`: a `${}` would be substituted in the reducer
 * and reach the sink as an ordinary string. A whole-value `${}` in place of the
 * list is refused too, unlike a whole-value `mapping`, because there is no
 * value half here: every entry is a column name. Then the shared key rules
 * (`copyKeyColumnIssues`), replayed for #1176's reason: a rule only the canvas
 * and dispatch read does not hold for a git-imported version.
 */
function validateCopyKeyColumns(node: Node, errors: string[]): void {
  const keys = node.config['keyColumns'];
  if (typeof keys === 'string' && interpolationMode(keys).mode !== 'literal') {
    errors.push(
      `node.${node.id}.keyColumns: Key columns must be a literal list of column names, not a ` +
        `\${} expression — §8 prohibits a dynamic identifier`,
    );
    return;
  }
  if (Array.isArray(keys)) {
    let dynamic = false;
    keys.forEach((key, i) => {
      if (typeof key !== 'string' || interpolationMode(key).mode === 'literal') return;
      dynamic = true;
      errors.push(
        `node.${node.id}.keyColumns[${i}]: a key column name must be a literal, not a ` +
          `\${} expression — §8 prohibits a dynamic identifier`,
      );
    });
    if (dynamic) return;
  }
  for (const issue of copyKeyColumnIssues(node.config)) {
    const where = issue.path.length === 0 ? 'keyColumns' : `keyColumns[${issue.path[0]}]`;
    errors.push(`node.${node.id}.${where}: ${issue.message}`);
  }
}

/**
 * #1176 — the copy mapping's three CROSS-ROW rules, at the #444 write gate.
 *
 * They are declared once, in `catalog/copy-config.ts`'s `copyMappingShapeIssues`,
 * and replayed here. Before this they were reached by exactly two things: the
 * canvas Apply pre-check, whose own docblock calls itself *"a UX PRE-CHECK,
 * never the gate"*, and `connectors/copy.ts`'s dispatch parse. So a version
 * minted by git-import or a direct POST could hold an empty mapping, a duplicate
 * sink or a broken `source`/`expression` XOR and validate clean — surfacing only
 * when the copy RAN, which for a scheduled pipeline is hours later. A rule only
 * the canvas enforces is not enforced, which is the argument #444 was built on.
 *
 * WHY THESE THREE AND NOT THE WHOLE SCHEMA. Each is invisible to every other
 * reader until the operator's data has already moved: a duplicate sink is silent
 * LAST-WINS into their table and perfectly valid SQL, an empty mapping is a copy
 * that succeeds and moves nothing, and a row with both `source` and `expression`
 * has no defined meaning. A per-field TYPE error is not like that — the canvas
 * refuses it on Apply and the adapter refuses it at dispatch, both legibly — so
 * it stays out, and the silent skips `validateCopyMappingIdentifiers` documents
 * stay skips.
 *
 * A NON-ARRAY `mapping` IS STILL A SILENT SKIP, and that is a rule rather than
 * an omission. `mapping` may be a whole-value `${}` expression that resolves to
 * an array at dispatch (`copy-identifier-gate.test.ts` pins
 * `'${params.everything}'`), and substitution happens in the reducer — so
 * refusing a non-array here would refuse a working pipeline at save time. The
 * cross-row rules presuppose rows this gate can see; where it cannot see them,
 * it says nothing. That costs nothing in safety on the §8 side either: a
 * dynamically-supplied `sink` name never reaches SQL as written, because
 * `resolveSinkColumns` only ever emits the STORE's own spelling of a column it
 * actually has.
 */
function validateCopyMappingShape(node: Node, errors: string[]): void {
  const rows = node.config['mapping'];
  if (!Array.isArray(rows)) return;
  for (const issue of copyMappingShapeIssues(rows)) {
    // `path: []` is the cardinality rule — an empty mapping has no row to name —
    // so it renders as the FIELD, matching how the same issue emerges from
    // `copyInputSchema` as `['mapping']`. The other arm destructures the tuple
    // rather than indexing it, so `CopyMappingShapeIssue`'s two-arm union is
    // what makes this render TOTAL: a third path shape would fail to compile
    // here rather than print `mapping[0].undefined` at an operator.
    const where =
      issue.path.length === 0 ? 'mapping' : `mapping[${issue.path[0]}].${issue.path[1]}`;
    errors.push(`node.${node.id}.${where}: ${issue.message}`);
  }
}

/**
 * #4 A2 — the SAVE-TIME half of the `switch` `on`/`cases` rule the reducer's
 * `evalSwitchBranch` enforces at run time (both halves, or the rule is
 * decorative). Advisory like every rule here (canvas badge + the #444 write gate).
 *
 * Deliberately UNLIKE `validateIfCondition`: an `if`'s boolean can only come from
 * a whole-value `${}`, so an embedded template is refused; a `switch` matches on a
 * STRING, and an embedded template (`"tier-${x}"`) resolves to a valid string, so
 * `on` is NOT whole-value-gated here — its `${}` refs are already existence+grammar
 * checked doc-wide by `validateRefs`, and the string TYPE of the result is enforced
 * by the reducer at run time (`evalSwitchBranch` throws a non-string →
 * `invalid_event`), the same deferral `validateIfCondition` documents for its
 * boolean type. The `cases` rules (non-empty, unique strings, no `default`
 * collision) are hygiene the reducer does not need — a duplicate or a `'default'`
 * case routes deterministically regardless — but a save-time author error worth
 * surfacing, matching `if`'s advisory posture.
 */
function validateSwitchConfig(node: Node, errors: string[]): void {
  const where = `node.${node.id}`;
  const on = node.config['on'];
  if (typeof on !== 'string' || on.trim() === '') {
    errors.push(
      `${where}.on: a switch needs a string 'on' expression to match against its cases ` +
        `(e.g. \${nodes.classify.output.label})`,
    );
  }
  const rawCases = node.config['cases'];
  if (!Array.isArray(rawCases) || rawCases.length === 0) {
    errors.push(`${where}.cases: a switch needs a non-empty 'cases' array of case labels`);
    return;
  }
  const seen = new Set<string>();
  for (let i = 0; i < rawCases.length; i += 1) {
    const c = rawCases[i];
    if (typeof c !== 'string' || c === '') {
      errors.push(`${where}.cases[${i}]: a case label must be a non-empty string`);
      continue;
    }
    if (c === SWITCH_DEFAULT_BRANCH) {
      errors.push(
        `${where}.cases[${i}]: a case may not be named '${SWITCH_DEFAULT_BRANCH}' — ` +
          `that label is reserved for the switch's implicit fallthrough branch`,
      );
      continue;
    }
    if (seen.has(c)) {
      errors.push(`${where}.cases[${i}]: duplicate case label '${c}'`);
      continue;
    }
    seen.add(c);
  }
}

/**
 * #4 A7 — the SAVE-TIME half of the `fail` `message` rule the reducer's
 * `evalFailMessage` enforces at run time (both halves, or the rule is decorative).
 * Advisory like every rule here (canvas badge + the #444 write gate). A `fail`
 * needs a non-empty `message` string; its `${}` refs are already existence+grammar
 * checked doc-wide by `validateRefs`, and the message is an EMBEDDED template (not
 * whole-value-gated) the same way a `switch`'s `on` is — so this only pins the
 * presence, matching the reducer's raw-`message` check (which fails a message-less
 * fail LOUD as `invalid_event`).
 */
function validateFailConfig(node: Node, errors: string[]): void {
  const where = `node.${node.id}.message`;
  const raw = node.config['message'];
  if (typeof raw !== 'string' || raw.trim() === '') {
    errors.push(
      `${where}: a fail needs a non-empty message describing the failure ` +
        `(e.g. 'validation rejected the input')`,
    );
  }
}

/**
 * #4 A8 — a `filter`'s `items`+`predicate` SHAPE (save-time half). Both are
 * WHOLE-value-REQUIRED `${}` fields: `items` resolves to the array to filter,
 * `predicate` to the per-element boolean — an embedded template (`"a${x}"`) would
 * resolve to a STRING, so `composeFilterExpr` could not splice it into the
 * `filter(items, predicate)` closed-fn. Mirrors `foreach.items`/`if.condition`'s
 * whole-value rule (`validateWholeValue`) and `validateFailConfig`'s presence
 * check. The `${}` REF checking (and the field-aware `${item}` scope) is
 * `validateRefs`' job, which scans the SAME composed expression.
 */
function validateFilterConfig(node: Node, errors: string[]): void {
  for (const noun of FILTER_FIELDS) {
    const where = `node.${node.id}.${noun}`;
    const raw = node.config[noun];
    if (typeof raw !== 'string' || raw.trim() === '') {
      errors.push(`${where}: a filter needs a non-empty \${} ${noun} expression`);
      continue;
    }
    validateWholeValue(where, raw, errors, noun);
  }
}

/**
 * #4 A6 — a `wait`'s `seconds` SHAPE (save-time half). A WHOLE-value-REQUIRED `${}`
 * field: it resolves to the NUMBER of seconds to park, so an embedded template
 * (`"wait ${x}s"`) — which can only ever resolve to a STRING — could never be a
 * duration; refuse it at save, exactly as `if.condition`/`filter.items` refuse a
 * non-whole-value boolean/array (`validateWholeValue`). The `${}` REF checking is
 * `validateRefs`' job (the generic node scan); the RUN-TIME type gate — that the
 * resolved value is a finite, non-negative number — is `evalWaitSeconds`, which
 * fails a malformed wait LOUD as `invalid_event` (the `wholeValueDefect` vs
 * `validateWholeValue` split `if`/`filter` follow).
 */
function validateWaitConfig(node: Node, errors: string[]): void {
  validateDurationConfig(node, errors, 'seconds', 'wait');
}

/**
 * #4 A13 — a `webhook` node parks on a `${}` `timeoutSeconds` (the save-time half,
 * the twin of `validateWaitConfig`; the run-time half is
 * `evalWebhookTimeoutSeconds`). Required — a webhook must always be time-bounded so
 * it can never park indefinitely.
 */
function validateWebhookConfig(node: Node, errors: string[]): void {
  validateDurationConfig(node, errors, 'timeoutSeconds', 'webhook');
}

/**
 * #4 A6/A13 — the SSOT save-time rule for a durable-park node's `${}` DURATION
 * field: a non-empty whole-value `${}` number expression. Parameterised by the
 * config key + node noun so `wait` (`seconds`) and `webhook` (`timeoutSeconds`)
 * share one rule with the matching run-time `evalDurationSeconds`.
 */
function validateDurationConfig(node: Node, errors: string[], field: string, noun: string): void {
  const where = `node.${node.id}.${field}`;
  const raw = node.config[field];
  if (typeof raw !== 'string' || raw.trim() === '') {
    errors.push(
      `${where}: a ${noun} needs a non-empty \${} ${field} expression ` +
        '(e.g. ${5} or ${nodes.check.output.retryAfter})',
    );
    return;
  }
  validateWholeValue(where, raw, errors, field);
}

/**
 * #4 A9 — an `execute_pipeline` node routes structurally on `Node.call` (it
 * surfaces the `call_pipeline` mechanism as a first-class TYPE). A node typed
 * `execute_pipeline` with NO `call` never reaches the call machinery: the reducer
 * falls through to dispatch and the executor fails it `CONTROL_NOT_DISPATCHABLE`
 * at run time. Refuse it at SAVE. The call BLOB's shape (`pipelineVersionId` etc.)
 * is already enforced by `CallConfigSchema` on the write path (`StrictNodeSchema`),
 * so this only checks PRESENCE. The converse is deliberately NOT enforced — a
 * legacy `call_pipeline`-typed call node stays valid (back-compat), since routing
 * keys on `call`, not this type.
 */
function validateExecutePipelineConfig(node: Node, errors: string[]): void {
  if (node.call === undefined) {
    errors.push(
      `node.${node.id}: an execute_pipeline needs a call config ` +
        '(target pipeline version + params)',
    );
  }
}

/**
 * #2 L4a — the save-time rule for a `llm_call`'s structured OUTPUT surface
 * (`outputMode` + `outputSchema`). Parses the `{outputMode, outputSchema}` SLICE
 * of the node config through `llmStructuredOutputSurfaceSchema` — the SAME schema
 * the lowering pass (`catalog/lower.ts`) gates on — and turns any subset/coupling
 * issue into a readable diagnostic the authoring UI can show. Because lowering and
 * this validator parse through ONE schema, a schema that lowers is exactly a
 * schema that validates, and vice versa (no drift between "what saves" and "what
 * lowers").
 *
 * This checks ONLY the L4a surface; the rest of `llm_call` config
 * (prompt/messages/sampling) is intentionally NOT re-validated here (it never was
 * at save time — the adapters validate the whole config at dispatch), so L4a adds
 * no back-compat risk to existing text nodes.
 */
function validateLlmCallOutput(node: Node, errors: string[]): void {
  // Every issue path starts at the `outputSchema`/`outputMode` field (the two
  // keys this slice picks), so the dotted path already names the surface — no
  // hardcoded prefix needed.
  pushSurfaceIssues(node, llmStructuredOutputSurfaceSchema.safeParse(node.config), errors);
}

/**
 * The `llm_call` config SURFACE slices (output, tools, conversation, capture) report
 * each parse issue the same way: node-scoped, prefixed by the dotted path, which
 * already names the field because every slice picks its keys at the top level.
 */
function pushSurfaceIssues(
  node: Node,
  parsed:
    | { success: true }
    | { success: false; error: { issues: readonly { path: PropertyKey[]; message: string }[] } },
  errors: string[],
): void {
  if (parsed.success) return;
  for (const issue of parsed.error.issues) {
    const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    errors.push(`node.${node.id}: ${path}${issue.message}`);
  }
}

/**
 * #2 L10a/L10b — the tools-surface counterpart of `validateLlmCallOutput`:
 * parse the `{ tools, toolChoice, maxToolIterations, outputMode }` slice
 * through `llmToolsSurfaceSchema`
 * (ToolDef shapes, unique names, the toolChoice/structured coupling) and
 * surface each issue as a node-scoped diagnostic. The EXPRESSION refs are
 * `scanLlmToolRefs`'s half (validateRefs); this is the config SHAPE half.
 */
function validateLlmCallTools(node: Node, errors: string[]): void {
  pushSurfaceIssues(node, llmToolsSurfaceSchema.safeParse(node.config), errors);
}

/**
 * #605 — the capture-surface counterpart of `validateLlmCallTools`: parse the
 * `{ capture, captureReasoning }` slice through `llmCaptureSurfaceSchema`, so a
 * node asking for a reasoning trace without `capture: 'full'` is refused at save
 * by the same rule dispatch applies.
 */
function validateLlmCallCapture(node: Node, errors: string[]): void {
  pushSurfaceIssues(node, llmCaptureSurfaceSchema.safeParse(node.config), errors);
}

/**
 * #2 L12 — the conversation-surface counterpart of `validateLlmCallTools`: the
 * config-SHAPE half of the multi-turn rules. The EXPRESSION half (whole-value
 * mode + non-scalar type of `history`) is `scanLlmHistoryRef`'s (validateRefs —
 * it needs the per-node `ScanScope`, which only exists there).
 *
 * Checks, in order:
 * 1. The `{emitMessages, history, outputMode}` slice parses through
 *    `llmConversationSurfaceSchema` — the emitMessages/structured coupling and
 *    the emitMessages-is-a-literal-boolean rule, shared with the DISPATCH schema
 *    so "what saves" and "what dispatches" read one rule.
 * 2. A present `history` must be a STRING (the whole-value `${...}` dataflow
 *    ref). A literal turn ARRAY is refused — literal turns belong in `messages`;
 *    admitting both shapes would make the save-time gate and dispatch-time
 *    shape (the resolved array) ambiguous about which side produced the value.
 * 3. A CALL node with either conversation key is refused outright — its
 *    dispatch/outputs are the child pipeline's, so the fields would be silently
 *    inert (an opt-in that vanishes without a diagnostic).
 * 4. The `messages` OUTPUT row rules — skipped for a structured node (its rows
 *    are DERIVED from `outputSchema`, where a property legitimately named
 *    `messages` is the author's own typed field, not a transcript):
 *    - a `messages` row WITHOUT `emitMessages: true` is refused — the flag is
 *      the opt-in; a hand-declared row alone makes EVERY run fail
 *      `missing declared output 'messages'` (the executor emits only on the
 *      flag), a guaranteed run-time failure caught here at save. (The exact
 *      MACHINE-lowered shape never reaches this rule: `lowerLlmEmitMessages`'s
 *      toggle-off heal strips it before validation, so this fires only on
 *      genuinely hand-written or author-decorated rows.)
 *    - with the flag, a row not typed `json` is refused (the transcript is a
 *      turn array; a scalar-typed row would fail `validateOutputs` on every
 *      success — the same guaranteed-failure class).
 */
function validateLlmCallConversation(node: Node, errors: string[]): void {
  pushSurfaceIssues(node, llmConversationSurfaceSchema.safeParse(node.config), errors);
  const history = node.config['history'];
  if (history !== undefined && typeof history !== 'string') {
    errors.push(
      `node.${node.id}: history must be a whole-value \${...} expression referencing ` +
        'a turn array (literal turns belong in `messages`)',
    );
  }
  // A CALL node's dispatch and outputs are the child pipeline's — the executor
  // never runs `withTranscript` for it and lowering skips it, so a conversation
  // field would be silently inert. Refuse it (present at all, either key) rather
  // than let an author's opt-in vanish without a diagnostic.
  if (node.call !== undefined) {
    if (node.config['emitMessages'] !== undefined || history !== undefined) {
      errors.push(
        `node.${node.id}: emitMessages/history have no effect on a call node ` +
          "(its dispatch and outputs are the child pipeline's) — remove them",
      );
    }
    return;
  }
  if (node.config['outputMode'] === 'structured') return;
  const outputs = node.config['outputs'];
  if (!Array.isArray(outputs)) return;
  const idx = findLlmMessagesRowIndex(outputs);
  if (idx === -1) return;
  const row = outputs[idx];
  if (node.config['emitMessages'] !== true) {
    errors.push(
      `node.${node.id}: a \`messages\` output row on an llm_call is DERIVED — ` +
        'declare the transcript via emitMessages: true, not a hand-written row ' +
        '(without the flag nothing emits it, so every run would fail ' +
        "`missing declared output 'messages'`)",
    );
  } else if ((row as { type?: unknown }).type !== 'json') {
    errors.push(
      `node.${node.id}: the emitMessages transcript row \`messages\` must be declared ` +
        "type 'json' (it carries a turn array)",
    );
  }
}

/**
 * #2 L11b — the `agent_task` counterpart of `validateLlmCallOutput`: an OPTIONAL
 * structured `outputSchema`, opted into by presence (no `outputMode` coupling), so
 * the gate is `llmOutputSchemaSchema` on the raw field directly — the SAME
 * predicate `lowerAgentTaskStructuredOutputs` uses, so a schema that lowers is
 * exactly one that saves (the SSOT invariant). Absent → nothing to check; a present
 * schema that fails the subset → readable per-issue diagnostics (prefixed
 * `outputSchema.`) that refuse the whole save (no garbage-lowered contract ever
 * persists — the same fail-closed shape as the `llm_call` path).
 */
function validateAgentTaskOutput(node: Node, errors: string[]): void {
  const raw = node.config['outputSchema'];
  if (raw === undefined) return;
  const parsed = llmOutputSchemaSchema.safeParse(raw);
  if (parsed.success) return;
  for (const issue of parsed.error.issues) {
    const suffix = issue.path.length > 0 ? `.${issue.path.join('.')}` : '';
    errors.push(`node.${node.id}: outputSchema${suffix}: ${issue.message}`);
  }
}

/**
 * A whole-value field's body, parsed and TYPED in `scope` — the shared first
 * step of every save-time field-type check (`exitWhen`'s boolean, `items`' and
 * `history`'s array). `null` when the body does not parse: `scan` has already
 * reported that, and a type check has nothing to add to a malformed expression.
 */
function wholeValueType(body: string, scope: ScanScope): { expr: Expr; type: SigType } | null {
  let expr: Expr;
  try {
    expr = parseExpr(body);
  } catch {
    return null;
  }
  return { expr, type: inferExprType(expr, scope) };
}

/**
 * #2 L12 — the EXPRESSION half of the `history` rules (the config-SHAPE half is
 * `validateLlmCallConversation`). Two checks, mirroring `validateExitWhen`'s
 * E2/E6 split:
 *
 * - MODE: `history` is whole-value-REQUIRED — an interpolated or literal string
 *   can only resolve to a STRING, never the turn array the dispatch schema
 *   demands, so text around the braces is a guaranteed dispatch failure caught
 *   here at save (`validateWholeValue`, the shared SSOT wording).
 * - TYPE: a DEFINITE scalar (`string`/`number`/`boolean`) is refused — e.g.
 *   `${nodes.a.output.text}` can never be a turn array. `array` and `any` pass:
 *   a declared `json` output (the transcript's own lowered type) infers `any`
 *   (`sigOfDeclared`), and a wrong `any` still fails LOUD at the dispatch
 *   schema's array parse — the same run-time-checked-only cost E4 recorded.
 *
 * A non-string `history` is skipped here — `validateLlmCallConversation` reports
 * it (scanning a non-string would mis-parse). A malformed expression is skipped
 * after `validateWholeValue`, and grammar/ref defects are the generic `scan`'s
 * (which already walked the field) — each defect reports exactly once.
 */
function scanLlmHistoryRef(node: Node, scope: ScanScope, errors: string[]): void {
  const raw = node.config['history'];
  if (raw === undefined || typeof raw !== 'string') return;
  const where = `nodes.${node.id}.config.history`;
  const whole = validateWholeValue(where, raw, errors, 'history');
  if (whole === null) return;
  // TRIM ASYMMETRY GUARD: `validateWholeValue` classifies the TRIMMED text, but
  // `history` is resolved by the blanket dispatch substitution, which
  // deliberately does NOT trim (`substitute`'s documented rail) — so a padded
  // `'${...} '` would pass the mode check here yet resolve to an interpolated
  // STRING at dispatch and fail the array parse on every run. `exitWhen`/
  // `filter` don't have this gap only because their run-time halves re-trim;
  // history's run-time half is the generic walk, so the SAVE side must refuse
  // exactly what dispatch will mis-handle.
  if (raw !== raw.trim()) {
    errors.push(
      `${where}: history has whitespace around the whole-value \${...} expression — ` +
        'dispatch substitution resolves the field untrimmed, which would demote the ' +
        'array to a string; remove the surrounding whitespace',
    );
    return;
  }
  const typed = wholeValueType(whole.body, scope);
  if (typed === null) return;
  const { type } = typed;
  if (!assignableTo(type, 'array')) {
    errors.push(
      `${where}: history must resolve to an array of {role, content} turns, got ${type} — ` +
        'reference a json/array value (e.g. ${nodes.<id>.output.messages})',
    );
  }
}

/**
 * #4 A8 — scan a `filter` node's `${}` refs as the ONE composed
 * `filter(items, predicate)` expression (see `composeFilterExpr`), so
 * `checkExprStatic` scopes `${item}` field-aware: allowed in the predicate (arg1,
 * a `lambdaArg`) always, in `items` (arg0) only under `itemInScope` (foreach
 * membership). A malformed field (missing / non-whole-value) is skipped —
 * `validateFilterConfig` reports it — since a garbage compose would mis-parse.
 */
function scanFilterRefs(
  node: Node,
  scope: ScanScope,
  errors: string[],
  itemInScope: boolean,
): void {
  let composed: string;
  try {
    composed = composeFilterExpr(node.config);
  } catch {
    // Not composable (a missing / non-whole-value field): `validateFilterConfig`
    // reports the SHAPE defect, but `validateWholeValue`/`defectOf` deliberately
    // stay silent on a GRAMMAR error (an unterminated `${`) — every other field
    // relies on the generic `scan` for that. Since a filter REPLACES that generic
    // scan, fall back to scanning each raw field so an unterminated `${` / bad ref
    // is still badged at SAVE, not deferred to a run-time `invalid_event`. Field-
    // aware `${item}` scope even here: the predicate is a lambda position (`${item}`
    // always bound), `items` only under foreach membership (`itemInScope`).
    for (const noun of FILTER_FIELDS) {
      const raw = node.config[noun];
      if (typeof raw !== 'string') continue;
      const bound = itemInScope || filterFieldBindsItem(noun);
      scan(`nodes.${node.id}.config.${noun}`, raw, scope, errors, 0, undefined, bound);
    }
    return;
  }
  scan(`nodes.${node.id}.config`, composed, scope, errors, 0, undefined, itemInScope);
}

/**
 * #2 L10a — scan an llm_call's `tools[].expression` fields, each with the
 * `tool` root IN SCOPE (`toolArgTypes` = that tool's declared parameters,
 * lowered to `SigType` via the SAME `lowerOutputSchema` the structured path
 * freezes with) and every OTHER root RESTRICTED out (`TOOL_EXPRESSION_ROOTS`
 * — a `${params.x}` names run state a tool evaluation deliberately cannot
 * see). Whole-value REQUIRED (`validateWholeValue`, mirroring the filter
 * fields): an interpolated expression would coerce the result to a string.
 *
 * A tool that fails `llmToolDefSchema` is SKIPPED here — `validateLlmCallTools`
 * reports the shape defect, and scanning a malformed def would mis-derive its
 * parameter scope. The scope sets are empty: a tool expression references no
 * graph fact, and the root restriction refuses any that tries before the scope
 * is consulted.
 */
function scanLlmToolRefs(node: Node, errors: string[]): void {
  const rawTools = node.config['tools'];
  if (!Array.isArray(rawTools)) return; // shape defect — validateLlmCallTools reports it
  rawTools.forEach((raw, i) => {
    const parsed = llmToolDefSchema.safeParse(raw);
    if (!parsed.success) return;
    const where = `nodes.${node.id}.config.tools[${i}].expression`;
    const argTypes = new Map<string, SigType>();
    for (const out of lowerOutputSchema(parsed.data.parameters)) {
      argTypes.set(out.name, sigOfDeclared(out.type));
    }
    const scope: ScanScope = {
      declared: new Map(),
      variables: new Map(),
      ...NO_GLOBALS,
      guaranteed: new Set(),
      settled: new Set(),
      reachable: new Set(),
      soft: new Set(),
      secureOutputIds: new Set(), // a tool expression reads only its own args
      toolArgTypes: argTypes,
    };
    validateWholeValue(where, parsed.data.expression, errors, 'tool expression');
    scan(where, parsed.data.expression, scope, errors, 0, TOOL_EXPRESSION_ROOTS);
  });
}

/**
 * The scope an `exitWhen` is checked in — ONE derivation, read by both the save
 * gate (`validateExitWhen`) and the expression flyout (`availableRefs`' container
 * site, #864), so the picker cannot offer a reference this gate would refuse on
 * scope grounds. A second copy of these sets is exactly how the two would drift.
 */
function exitWhenScope(
  c: Container,
  declared: Map<string, Param>,
  variables: ReadonlyMap<string, VariableDef>,
  g: GlobalScope,
  outputsById: Map<string, OutputContract>,
  secureOutputIds: ReadonlySet<string>,
): ScanScope {
  return {
    declared,
    variables,
    ...g,
    secureOutputIds,
    // E6 needs the child producers' declared output types to type the exitWhen
    // expression — without them `${nodes.check.output.done}` is `any` and the
    // boolean check never fires on the shape every real loop uses.
    //
    // A deliberate CONSEQUENCE: the undeclared-output-NAME refusal that
    // `validateRefs` applies doc-wide now applies inside `exitWhen` too, where
    // the absent map previously disabled it. That gap was never intentional —
    // the rule (a name the producer does not declare can only throw at run) is
    // no less true here.
    outputsById,
    guaranteed: new Set(c.children), // a child's output is in-scope for exit
    // Every child is SETTLED here by construction: the reducer only evaluates
    // `exitWhen` once every child is terminal (`stepContainers`), so unlike the
    // doc-level analysis this needs no conservatism — the gate is the reducer's
    // own precondition.
    //
    // AVAILABILITY only. It does NOT make a bare `${nodes.check.status}` a usable
    // exitWhen: the field needs a BOOLEAN, and a status resolves to the string
    // `'success'`. The usable form is `${equals(nodes.check.status, 'success')}`.
    // That refusal is the TYPE check at the foot of `validateExitWhen` (#6 E6), per
    // E2's split (E2 owns the MODE check, E6 the TYPE check) — refusing
    // availability HERE instead would misattribute a type defect to a scope rule.
    settled: new Set(c.children),
    reachable: new Set<string>(),
    soft: new Set<string>(),
  };
}

function validateExitWhen(
  c: Container,
  declared: Map<string, Param>,
  variables: ReadonlyMap<string, VariableDef>,
  g: GlobalScope,
  outputsById: Map<string, OutputContract>,
  secureOutputIds: ReadonlySet<string>,
  errors: string[],
  reads?: VariableReads,
): void {
  if (c.exitWhen === undefined) return;
  const where = `container.${c.id}.exitWhen`;
  const scope = {
    ...exitWhenScope(c, declared, variables, g, outputsById, secureOutputIds),
    ...readsFor(reads, c.id),
  };
  // Reuse the shared scanner so exitWhen agrees with the `${}` runtime grammar.
  scan(where, c.exitWhen, scope, errors);

  // `exitWhen` is whole-value-REQUIRED: an embedded expression resolves to a
  // STRING, so the loop can never see a boolean and silently burns every round
  // before reporting `capped` (#6 E2; the reducer enforces the same rule at run
  // time, which is what actually binds — see `evalExitWhen`). One classification
  // serves both this rule and the constant rule below.
  const whole = validateWholeValue(where, c.exitWhen, errors, 'exitWhen');
  if (whole === null) return;

  // A CONSTANT is not an exit condition: `${true}` exits the loop after round
  // one and `${false}` never exits at all (it degrades to the maxRounds cap).
  // Literals only became parseable at #6 E1 — before that they failed as
  // unresolvable refs, so the ref-scan above caught them for free. It no longer
  // does, hence this explicit rule. Checking the WHOLE-VALUE body (not every
  // match) also makes it precise: `x=${true}` is an embedding defect, already
  // reported as such above, and is no longer double-reported as a constant.
  const typed = wholeValueType(whole.body, scope);
  if (typed === null) return;
  const { expr: parsed, type } = typed;
  if (parsed.kind === 'str' || parsed.kind === 'num' || parsed.kind === 'bool') {
    errors.push(
      `${where}: exitWhen must reference child outputs, not the constant ` +
        `\${${whole.body.trim()}}`,
    );
    return; // a constant is one defect; don't also report its type
  }

  // THE FIELD TYPE (#6 E6). `exitWhen` needs a BOOLEAN, and this is the check
  // E2 deferred here when it split the rule: E2 owns the MODE (is it a
  // whole-value `${expr}`?), E6 owns the TYPE (does that expr yield a boolean?).
  //
  // The case this exists for: a bare `${nodes.check.status}` resolves to the
  // string 'success', which is never boolean-true, so the loop burned every
  // round and reported the misleading `capped`. The usable form is
  // `${equals(nodes.check.status, 'success')}`.
  //
  // The write path refuses this now (#444), but rows written before that gate
  // were never validated — `evalExitWhen` throws on the same defect at RUN time,
  // which is what binds for those. Both halves or the rule is decorative.
  if (!assignableTo(type, 'boolean')) {
    errors.push(
      `${where}: exitWhen must be a boolean expression, got ${type} — ` +
        `wrap it in a comparison (e.g. \${equals(${whole.body.trim()}, 'success')})`,
    );
  }
}

/**
 * #4 A4 — SAVE-TIME half of the `foreach.items` rule (the reducer's
 * `evalForeachItems` is the run-time half that BINDS for a pre-gate row). Enforces
 * the CHECKABLE defects: `items` is a whole-value `${}` expression (an interpolated
 * or literal `items` can only be a STRING, never the array the body iterates), its
 * grammar/fn allowlist/param/secret/output-NAME refs are valid, and it does NOT
 * reference `${item}` (unbound: items is evaluated BEFORE any item exists) or its
 * OWN children (whose outputs do not exist until the body runs).
 *
 * SCOPE IS OUTER: `items` is evaluated over the container's upstream, so its
 * availability is the container ENDPOINT's own dominance set (#567 — `computeGraph`
 * now models container graph position). A ref to a genuinely un-dominating upstream
 * node is caught at SAVE (not deferred to `evalForeachItems`' run-time
 * `invalid_event`). Own-children are excluded FOR FREE: a child runs only after the
 * container enters, so it can never be a forward-ancestor of the container endpoint
 * (no child→container forward edge survives the partition), hence never in
 * `guaranteed`/`reachable` of `c.id`.
 */
function validateForeachItems(
  c: Container,
  declared: Map<string, Param>,
  variables: ReadonlyMap<string, VariableDef>,
  g: GlobalScope,
  outputsById: Map<string, OutputContract>,
  secureOutputIds: ReadonlySet<string>,
  graph: Graph,
  errors: string[],
  reads?: VariableReads,
): void {
  if (c.items === undefined) return;
  const where = `container.${c.id}.items`;
  const scope = {
    ...containerEntryScope(c, declared, variables, g, outputsById, secureOutputIds, graph),
    ...readsFor(reads, c.id),
  };
  // `itemInScope` defaults false → a `${item}` in `items` is refused for free.
  scan(where, c.items, scope, errors);

  // `items` is whole-value-REQUIRED, mirroring `exitWhen`: an embedded expression
  // resolves to a STRING, so the body would iterate the string's characters (or
  // `evalForeachItems` throws) — never the intended array.
  const whole = validateWholeValue(where, c.items, errors, 'items');
  if (whole === null) return;

  // THE FIELD TYPE (#864) — `exitWhen`'s E6 check, for an array. A reference the
  // checker can PROVE is a scalar (a string/number/boolean param or output, a
  // `run.*` field) saved clean and then failed every run at `evalForeachItems`'
  // "items must resolve to an array". Only a PROVABLE scalar is refused: `json`
  // and a deep address infer `any`, which may well be an array at run, and that
  // run-time check stays the binding one for them.
  //
  // Refusing here cannot brick a stored version (immutable versions are never
  // re-validated), and any doc it newly refuses was one whose foreach could not
  // run once. It exists now because the expression flyout (#864) offers
  // references into this field and filters them through this validator — with
  // no type rule, every `run.*` field would have been offered and accepted.
  const typed = wholeValueType(whole.body, scope);
  if (typed !== null && !assignableTo(typed.type, 'array')) {
    errors.push(`${where}: items must be an array expression, got ${typed.type}`);
  }
}

/**
 * The scope a container is checked in AS IT ENTERS — the container endpoint's
 * real OUTER dominance sets (#567): a foreach's `items`, and any container's
 * user properties (#1673). ONE derivation, read by the save gate
 * (`validateForeachItems`) and the expression flyout (`availableRefs`' container
 * site, #864). `soft` is node-only, so a container id has no soft entry (`?? ∅`)
 * — `items` has no default()-round semantics anyway.
 */
function containerEntryScope(
  c: Container,
  declared: Map<string, Param>,
  variables: ReadonlyMap<string, VariableDef>,
  g: GlobalScope,
  outputsById: Map<string, OutputContract>,
  secureOutputIds: ReadonlySet<string>,
  graph: Graph,
): ScanScope {
  return {
    declared,
    variables,
    ...g,
    outputsById,
    secureOutputIds,
    guaranteed: graph.guaranteed.get(c.id) ?? new Set<string>(),
    settled: graph.settled.get(c.id) ?? new Set<string>(),
    reachable: graph.reachable.get(c.id) ?? new Set<string>(),
    soft: graph.soft.get(c.id) ?? new Set<string>(),
  };
}

/**
 * Detect a cycle in the FORWARD edge graph (all edges except `back:true`), over
 * node + container endpoints. Kahn's algorithm: any endpoint left with residual
 * in-degree after the topological sweep sits in (or downstream of) a cycle.
 * Returns a single error naming those endpoints, or `[]` when the graph is a DAG.
 */
function forwardCycleErrors(
  doc: Pick<PipelineVersion, 'nodes' | 'edges'>,
  containers: Container[],
): string[] {
  const endpoints = new Set<string>([
    ...doc.nodes.map((n) => n.id),
    ...containers.map((c) => c.id),
  ]);
  const adj = new Map<string, string[]>();
  const indeg = new Map<string, number>();
  for (const id of endpoints) {
    adj.set(id, []);
    indeg.set(id, 0);
  }
  for (const e of doc.edges) {
    if (e.back) continue;
    if (!endpoints.has(e.from) || !endpoints.has(e.to)) continue;
    adj.get(e.from)!.push(e.to);
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  }
  const queue = [...endpoints].filter((id) => (indeg.get(id) ?? 0) === 0);
  let removed = 0;
  while (queue.length) {
    const id = queue.shift() as string;
    removed += 1;
    for (const nxt of adj.get(id) ?? []) {
      const d = (indeg.get(nxt) ?? 0) - 1;
      indeg.set(nxt, d);
      if (d === 0) queue.push(nxt);
    }
  }
  if (removed >= endpoints.size) return [];
  const stuck = [...endpoints].filter((id) => (indeg.get(id) ?? 0) > 0).sort();
  return [
    `forward cycle detected involving {${stuck.join(', ')}} — the forward graph must be a ` +
      'DAG (mark a loop edge back:true with a maxBounces cap)',
  ];
}

/**
 * Would adding a FORWARD edge `from → to` close a forward cycle that is not
 * already there? (U6b — the connect-time half of the DAG rule above.)
 *
 * The canvas has to answer this while a connection drag is still IN FLIGHT, so
 * it cannot simply save and read the error back. It is therefore expressed as a
 * DELTA over `forwardCycleErrors` — the very function `validatePipelineDoc`
 * calls — rather than as its own traversal. Two reasons, both learned the hard
 * way in review:
 *
 *  - **It cannot drift.** A predicate written over `forwardReach` (below) looks
 *    equivalent and is not: that map deliberately adds CONTAINMENT edges for the
 *    back-edge ancestry rule, while the DAG rule's graph is built purely from
 *    `doc.edges`. Over any doc with containers the two disagree, and the canvas
 *    would refuse a `b → C` edge — legal, savable, and refused for a reason
 *    (C contains b) the canvas does not even render yet.
 *  - **A DELTA, not an absolute.** An already-cyclic doc (a legacy version, or
 *    another edit in the same session) must not make every subsequent edge
 *    guilty; that would refuse every connection on the canvas until the operator
 *    found a cycle they did not just draw. The pre-existing cycle is already on
 *    screen as a validation badge and still blocks the save.
 *
 * PUBLISHED API: `engine/index.ts` re-exports this module with `export *`, so
 * this is part of `@autonomy-studio/shared`'s surface, not an internal helper.
 *
 * Cost, stated precisely because the first draft of this comment oversold it:
 * TWO Kahn sweeps per call, O(V+E) each, and the BASE sweep is repeated on every
 * call even though its answer is invariant for a whole drag gesture. The caller
 * runs this per pointer-move, so the linearity is what matters and the cheap
 * rejections (self-loop, unknown endpoint, duplicate edge) are expected to be
 * checked FIRST, leaving this to run only for an otherwise-legal candidate. If a
 * graph ever grows big enough for the repeat to show, the fix is to hoist the
 * base result into the caller's per-graph precompute — deliberately not done
 * while it would only add an API seam for an unmeasured cost.
 *
 * `back: true` edges are exempt BY CONSTRUCTION rather than by a flag here: they
 * are not in the forward graph at all, so a caller authoring one must simply not
 * consult this.
 */
export function closesForwardCycle(
  doc: Pick<PipelineVersion, 'nodes' | 'edges'>,
  containers: Container[],
  from: string,
  to: string,
): boolean {
  if (forwardCycleErrors(doc, containers).length > 0) return false;
  const probe: Edge = { id: '__probe__', from, to, on: 'success' };
  return (
    forwardCycleErrors({ nodes: doc.nodes, edges: [...doc.edges, probe] }, containers).length > 0
  );
}

/** Why a candidate BACK-EDGE would be refused by the save gate. */
export type BackEdgeDefect = 'ancestry' | 'no-progress' | 'parallel-body';

/**
 * `backEdgeDefect` — the CONNECT-TIME half of the back-edge rules (U6e), the
 * counterpart to `closesForwardCycle` above.
 *
 * The canvas OFFERS to turn a refused connection into a back-edge, and has to
 * decide whether that offer is legal before the edge exists. Answering it here,
 * from the same helpers `validateDoc`'s back-edge block reads, is what keeps the
 * connect-time answer and the #444 write gate from drifting apart.
 *
 * SCOPE, stated because the first draft of this comment overclaimed it: this
 * answers about the EDGE's TOPOLOGY — `validateDoc`'s three back-edge rules and
 * nothing else. A `null` here does NOT mean the resulting doc validates. The
 * first `back: true` edge in a doc flips `canReRunNodes`, which disables
 * `settled`, so every `${nodes.x.status}` ref in that doc newly fails
 * `validateRefs` — a doc-wide consequence no per-candidate predicate can see.
 * The canvas leaves that one to its validation badge, since deleting the edge
 * reverses it.
 *
 * PRECONDITIONS the caller owns, both of which `connectRejection` checks first:
 * the endpoints must EXIST, and the pair must not already hold this edge.
 * `validateDoc` SKIPS the ancestry and progress rules for a dangling endpoint so
 * it can report the dangling id instead (#786); here an absent id simply reaches
 * nothing and comes back `'ancestry'`, which is a derived misdiagnosis if a
 * direct caller has not checked.
 *
 * The probe is built with `on: 'success'`, and no rule reads `on` today. A
 * future rule that DID (a `skipped` back-edge, say) would silently be answered
 * about a `success` one — at which point this needs the condition passed in.
 *
 * The three arms are `validateDoc`'s own three back-edge refusals, in the order
 * that explains the most first:
 *  - `parallel-body` — a container-level fact independent of reachability
 *    (`batchCount >= 2`), so it is decided without a traversal;
 *  - `ancestry` — `to` must forward-reach `from`, containment included;
 *  - `no-progress` — the reset body must contain `from`, else a bounce resets
 *    nothing and `fireBackEdges` re-sees the same satisfied edge forever.
 *
 * `maxBounces` is NOT an arm: it is a property of the edge the caller authors,
 * not of the graph, and the canvas supplies a default so a drawn back-edge is
 * savable from the moment it exists.
 *
 * A DELTA, judged against `[...doc.edges, candidate]` rather than against
 * `doc.edges` — but that difference is currently UNOBSERVABLE, and the comment
 * says so rather than claiming a guard it does not provide (both mutants
 * survive: `back-edge-delta.test.ts` cannot tell `withProbe` from `doc`). The
 * hazard it is written against is real — the reset body reads `effectiveEdges`,
 * which SYNTHESIZES a success-chain over node order when a doc declares NO
 * edges, so an implicit chain can flatter a candidate that destroys it — but
 * two facts close that path already: the probe carries `back: true`, which
 * `forwardReach` skips, and the ancestry arm runs FIRST and needs a real
 * forward edge, so an edge-less doc is refused before the reset body is ever
 * computed. What actually catches the edge-less case is that `forwardReach`
 * reads `doc.edges` RAW and never synthesizes.
 * The probe is kept because it states honestly what is being judged, and
 * because the two facts above are the kind that quietly stop holding.
 *
 * PUBLISHED API: `engine/index.ts` re-exports this module with `export *`.
 */
export function backEdgeDefect(
  doc: Pick<PipelineVersion, 'nodes' | 'edges'>,
  containers: Container[],
  from: string,
  to: string,
): BackEdgeDefect | null {
  const probe: Edge = { id: '__probe__', from, to, on: 'success', back: true, maxBounces: 1 };
  const withProbe = { nodes: doc.nodes, edges: [...doc.edges, probe] };

  // Each arm is the SAME predicate `validateDoc`'s back-edge rules call (#847),
  // so the two cannot disagree by construction rather than by inspection.
  if (containers.some((c) => touchesParallelBody(c, probe))) return 'parallel-body';
  if (!reachesAncestor(forwardReach(withProbe, containers), probe)) return 'ancestry';
  return resetsOwnSource(
    probe,
    withProbe.nodes.map((n) => n.id),
    nodeDescendants(withProbe),
    new Map(containers.map((c) => [c.id, c])),
  )
    ? null
    : 'no-progress';
}

/**
 * The three back-edge RULES, each stated once (#847). `validateDoc` calls them
 * per edge and owns the messages; `backEdgeDefect` calls them for a candidate
 * and owns the ordering. Neither re-spells a rule, so a change to one reaches
 * the save gate and the canvas's connect-time offer together.
 */

/**
 * A foreach in PARALLEL mode (#4 A4b): its items run as per-instance keys
 * (`<nodeId>@<i>`). The reducer's parallel derivation, the save gate's
 * parallel refusals and the connect-time `parallel-body` arm all read this.
 * A `batchCount` on any other kind is not parallel — `validateDoc` refuses it
 * separately as meaningless there.
 */
export function isParallelForeach(c: Container): boolean {
  return c.kind === 'foreach' && (c.batchCount ?? 1) >= 2;
}

/**
 * Rule 1: a back-edge must not touch a parallel foreach's body — its source or
 * target a child, or its target the container itself — because back-edge
 * machinery is keyed by bare node ids and would be silently dead under
 * per-item instances. The kind gate inside `isParallelForeach` is load-bearing:
 * the connect-time copy once tested `batchCount` on every kind and refused a
 * loop's back-edge the save gate accepts (#847).
 */
function touchesParallelBody(c: Container, e: Pick<Edge, 'from' | 'to'>): boolean {
  return (
    isParallelForeach(c) &&
    (c.children.includes(e.from) || c.children.includes(e.to) || e.to === c.id)
  );
}

/** Rule 2: a back-edge's target must forward-reach (or enclose) its source. */
function reachesAncestor(reach: Map<string, Set<string>>, e: Pick<Edge, 'from' | 'to'>): boolean {
  return reach.get(e.to)?.has(e.from) ?? false;
}

/**
 * Rule 3: a back-edge must make PROGRESS — its reset body must include its own
 * source, else a bounce resets nothing and `fireBackEdges` re-sees the same
 * satisfied edge forever. (An empty body cannot include it, so that case needs
 * no arm of its own.)
 */
function resetsOwnSource(
  e: Edge,
  nodeIds: string[],
  descendants: Map<string, Set<string>>,
  containerById: Map<string, Container>,
): boolean {
  return backEdgeResetBody(e, nodeIds, descendants, containerById).includes(e.from);
}

/**
 * Forward reachability over the doc's forward edges (node OR container
 * endpoints), PLUS containment: a container reaches (encloses) its own
 * children, so a back-edge from a child to its enclosing loop/stage counts the
 * container as an ancestor.
 *
 * NOTE the containment edges: this is the ANCESTRY relation the back-edge rule
 * needs, NOT the DAG rule's graph. Do not reach for it to answer "would this
 * edge make a cycle" — see `closesForwardCycle` above.
 */
function forwardReach(
  doc: Pick<PipelineVersion, 'nodes' | 'edges'>,
  containers: Container[],
): Map<string, Set<string>> {
  const endpoints = new Set<string>([
    ...doc.nodes.map((n) => n.id),
    ...containers.map((c) => c.id),
  ]);
  const adj = new Map<string, string[]>();
  for (const id of endpoints) adj.set(id, []);
  for (const e of doc.edges) {
    if (e.back) continue;
    if (endpoints.has(e.from) && endpoints.has(e.to)) adj.get(e.from)!.push(e.to);
  }
  for (const c of containers) {
    for (const ch of c.children) if (endpoints.has(ch)) adj.get(c.id)!.push(ch);
  }
  const reach = new Map<string, Set<string>>();
  for (const id of endpoints) {
    const seen = new Set<string>();
    const stack = [...(adj.get(id) ?? [])];
    while (stack.length) {
      const cur = stack.pop() as string;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const nxt of adj.get(cur) ?? []) stack.push(nxt);
    }
    reach.set(id, seen);
  }
  return reach;
}

/**
 * The literal (non-`${}`) call targets of a set of nodes — a dynamic id cannot
 * be resolved at save time, so it is skipped by the cycle/depth analysis.
 *
 * Classified through the mode SSOT rather than a bare `includes('${')`: that
 * test read a `$${`-escaped id as dynamic and dropped it from the call graph,
 * silently exempting it from the cycle + depth checks. `literal` mode also means
 * the target is the UNESCAPED text, which is the id the run would actually call.
 */
function literalCallTargets(doc: CallGraphDoc): string[] {
  const out: string[] = [];
  // #1600 C0c/C0e — an inactive call node, or one inside an inactive container,
  // starts no child, so it is no call edge.
  const switchedOff = switchedOffNodeIds(doc.nodes, doc.containers ?? []);
  for (const n of doc.nodes) {
    if (n.call === undefined || switchedOff.has(n.id)) continue;
    const mode = interpolationMode(n.call.pipelineVersionId);
    if (mode.mode === 'literal') out.push(restoreEscapes(mode.scanned));
  }
  return out;
}

/**
 * How many `call_pipeline` HOPS a chain may take. Root = 0 hops; `MAX_CALL_DEPTH`
 * hops are allowed, and entering a version deeper than that is refused.
 *
 * ONE constant for two enforcement points that must not disagree: the save-time
 * DFS below, and #796's run-time ancestor walk at the spawn seam. The save-time
 * check alone was never a bound — it only follows LITERAL targets
 * (`literalCallTargets`), so a `${}` target, a cross-owner callee or a missing
 * one is skipped entirely (#1011) and arrives at the spawn seam bounded by
 * nothing YET. That is why the seam's own walk is load-bearing rather than
 * belt-and-braces — it is the whole of the bound for those shapes, not a second
 * opinion on one the save-time DFS already formed.
 */
export const MAX_CALL_DEPTH = 3;

/**
 * Refuse a `call_pipeline` cycle / a path deeper than `maxCallDepth`. A direct
 * self-call is caught from `selfId` alone; the broader graph needs a
 * `resolvePipeline` to fetch each callee's `nodes` (a dynamic `${}` target is
 * skipped — it cannot be resolved at save time).
 */
function validateCallGraph(doc: CallGraphDoc, options: ValidateDocOptions): string[] {
  const errors: string[] = [];
  const maxDepth = options.maxCallDepth ?? MAX_CALL_DEPTH;
  const { selfId, resolvePipeline } = options;

  if (selfId !== undefined) {
    for (const t of literalCallTargets(doc)) {
      if (t === selfId)
        errors.push(`call_pipeline cycle: a node calls its own version '${selfId}'`);
    }
  }
  if (resolvePipeline === undefined || selfId === undefined) return errors;

  // `depth` counts call HOPS from this version (root = 0). `maxDepth` hops are
  // allowed; entering a version deeper than that is an error.
  const path: string[] = [selfId];
  const dfs = (pvId: string, callee: CallGraphDoc, depth: number): void => {
    if (depth > maxDepth) {
      errors.push(`call_pipeline depth exceeds ${maxDepth} at version '${pvId}'`);
      return;
    }
    for (const t of literalCallTargets(callee)) {
      if (path.includes(t)) {
        errors.push(`call_pipeline cycle: version '${t}' is reachable from itself`);
        continue;
      }
      const childDoc = resolvePipeline(t);
      if (childDoc === undefined) continue; // unresolvable callee — not analyzable
      path.push(t);
      dfs(t, childDoc, depth + 1);
      path.pop();
    }
  };
  dfs(selfId, doc, 0);
  return errors;
}

/**
 * #450 E5b — whether the reducer evaluates this node's `${}` through
 * `prepDispatch` (which binds `utcNow()`): everything the engine does NOT
 * evaluate itself. Mirrors `tryDispatchNode`'s control / variable / fail /
 * filter / wait / webhook / call branches, which resolve through an unbound
 * context and so refuse `utcNow()` at run time too.
 */
function bindsUtcNow(node: Node): boolean {
  if (node.call !== undefined || isVariableWriterType(node.type)) return false;
  return ![
    IF_ACTIVITY_TYPE,
    SWITCH_ACTIVITY_TYPE,
    FAIL_ACTIVITY_TYPE,
    FILTER_ACTIVITY_TYPE,
    WAIT_ACTIVITY_TYPE,
    WEBHOOK_ACTIVITY_TYPE,
  ].includes(node.type);
}

interface ScanScope {
  declared: Map<string, Param>;
  /**
   * #450 E5b — `true` only where the reducer binds `utcNow()`: a connector-
   * dispatched activity's config. Everywhere else (control, variable, wait,
   * call, trigger binding, tool expression) it is refused at save, matching the
   * run-time refusal that an unbound `ctx.utcNow` raises.
   */
  utcNowOk?: boolean;
  /**
   * #844 V2 — the declared pipeline variables, for `${vars.<name>}`. REQUIRED,
   * like `settled`: an omitted map would read as "none declared" and silently
   * refuse every variable in that scope, so the compiler must see every site.
   */
  variables: ReadonlyMap<string, VariableDef>;
  /**
   * #844 V4 — a side output: every `${vars.<name>}` this scope's scan reaches
   * is added here, by `checkRefRoot`, the one place a `vars` ref is checked.
   * Optional because only the variable guard's reader collection asks for it.
   */
  variableReads?: Set<string>;
  /**
   * #844 GL3 — the workspace's global parameters, name → type, for
   * `${global.<name>}`. REQUIRED for the reason `variables` is: an omitted map
   * reads as "none" and refuses every global in that scope.
   */
  globals: ReadonlyMap<string, GlobalParamType>;
  /** #844 GL3 — a side output: every declared global this scope's scan reads. */
  globalReads?: Set<string>;
  /** #1669 — a side output: the non-blocking warnings (`ValidateDocOptions.advisories`). */
  advisories?: string[];
  /** #1669 — the inactive nodes marked Succeeded; set only with `advisories`. */
  inactiveSucceededIds?: ReadonlySet<string>;
  /** #1736 — node id → the declared outputs its config leaves null; set only with `advisories`. */
  nullOutputsById?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Node ids whose SUCCESS (outputs) is guaranteed on every path here. */
  guaranteed: Set<string>;
  /**
   * Node ids guaranteed TERMINAL here — the availability rule for
   * `${nodes.<id>.status}`. A SUPERSET of `guaranteed` in the ordinary case (a
   * node whose outputs are readable has necessarily settled), but not derivable
   * from it: the two answer different questions, and `settled` is deliberately
   * empty in shapes where `guaranteed` is not (a looping doc).
   *
   * REQUIRED, not optional: an omitted set reads as "nothing is settled" and
   * would silently reject every status ref in that scope, so the compiler must
   * force each call site to make the choice explicitly.
   */
  settled: Set<string>;
  /** Node ids that MAY run before this one on some path (forward-reachable). */
  reachable: Set<string>;
  /** Back-edge-visible sibling node ids — readable only inside `default()`. */
  soft: Set<string>;
  /**
   * Producer node id → its DECLARED outputs (from `config.outputs`), or `null`
   * when it declares no contract. A `${nodes.X.output.NAME}` whose NAME is
   * absent from a non-`null` list can only fail at run time, so it is rejected
   * (req c). Absent from the map (or `undefined`) → no name-check for that id.
   *
   * Carries the full `{name, type}` — ONE map serving both the name-check and
   * E6's type inference, per `outputs.ts`'s SSOT rule. A second, type-only map
   * could drift from this one about which outputs a node declares.
   *
   * Only a `declared` contract carries enforceable names/types: `absent` has no
   * contract, and `invalid` is reported once by `validateDoc` (below) rather
   * than manufacturing a second error per ref against a contract that is
   * already known to be corrupt (#1 F13a).
   *
   * NOTE that "reported by `validateDoc`" is a claim about the CALLER: a
   * `validateRefs`-only caller (it is separately exported) gets no such report,
   * and ref-name checking against a corrupt contract stays silently disabled for
   * it. The live authoring path calls both (`web/.../canvasDoc.ts`). The
   * run-time refusal in the reducer is what makes that safe rather than
   * fail-open.
   */
  outputsById?: Map<string, OutputContract>;
  /**
   * #1 F4 — producers (nodes with `policy.secureOutput`, and containers with such
   * a child) whose outputs reach the log only as redaction markers. A
   * `${nodes.<id>.output…}` naming one is refused, `default()` included — there
   * is no value to read, and a fallback that always fires is a silent lie.
   * REQUIRED, not optional: an omitted set would read as "nothing is secure",
   * which is the fail-open polarity, so the typechecker makes every scope say.
   */
  secureOutputIds: ReadonlySet<string>;
  /**
   * #5 S11b — whether `${trigger.windowStart/End}` (`TRIGGER_WINDOW_FIELDS`)
   * are legal in this scan. TRUE only for a trigger's param-binding scan
   * (`validateTriggerBindings` with `windowFields: true` — the field-level
   * write gate; the MODE-scoped half, tumbling-only, is the route's cross-field
   * assert via `windowBindingErrors`). Absent/false everywhere else — a node
   * config cannot know its firing trigger's mode at save, so the ref is refused
   * there with a message naming the binding surface.
   */
  windowFieldsInScope?: boolean;
  /**
   * #2 L10a — whether `${tool.args.*}` is legal in this scan, and against which
   * declared parameters. PRESENT only for a tool expression's scan
   * (`scanLlmToolRefs`): the map carries each declared parameter's lowered
   * `SigType` for E6 typing, and membership is the declared-name check. Absent
   * everywhere else — an ordinary config field has no tool call in flight, so
   * the ref is refused with a message naming the legal surface.
   */
  toolArgTypes?: ReadonlyMap<string, SigType>;
}

/**
 * A ROOT RESTRICTION for a scan (#5 S12b, generalized for #2 L10a): `roots` is
 * the closed set of legal root kinds; `describe` is the caller-worded refusal
 * ("a trigger param binding may reference only ${trigger.*} (the fire-time
 * trigger context)") that `checkExprStatic` completes with ", not ${<shown>}".
 * Carried as ONE object so a second restricted surface (a tool expression)
 * cannot inherit another surface's wording.
 */
interface RootRestriction {
  roots: ReadonlySet<RefRoot['kind']>;
  describe: string;
}

function scan(
  where: string,
  value: unknown,
  scope: ScanScope,
  errors: string[],
  depth = 0,
  // A root restriction (#5 S12b), threaded UNCHANGED through every recursion so
  // a nested binding value (`{a: {b: "${params.x}"}}`) is restricted the same as
  // a top-level one. Undefined (`validateRefs`/`validateExitWhen`) = all roots.
  allowedRoots?: RootRestriction,
  // Whether `${item}` is bound at this field's top level (#4 A4): true for a
  // node scanned as a `foreach` body child, so `${item}` is accepted here the
  // same way a `filter`/`map`/`count` lambda arg accepts it. Threaded UNCHANGED
  // through the config tree (a nested `{a: "${item}"}` in a foreach child is
  // still in scope). Default false = the pre-A4 doc-wide behaviour.
  itemInScope = false,
): void {
  // Bound the config-TREE recursion so a pathologically nested config is
  // reported as a collected error, never a raw `RangeError` this pure validator
  // is not contracted to throw (the SAVE half of #537, paired with `substitute`
  // on the RUN half). `scanSecretSinks` caps the sibling `{$secret}` walk.
  if (depth > MAX_CONFIG_DEPTH) {
    errors.push(`${where}: config nested too deep (over ${MAX_CONFIG_DEPTH} levels)`);
    return;
  }
  if (typeof value === 'string') {
    // The same classifier `substitute` reads, so the runtime and static paths
    // agree on where a `${...}` body ends. `matches` is populated in every mode,
    // so this scan is mode-AGNOSTIC: it checks every ref the field contains,
    // whether the field is whole-value or interpolated.
    const mode = interpolationMode(value);
    if (mode.unterminatedAt !== null) {
      errors.push(`${where}: unterminated \${ reference`);
    }
    for (const m of mode.matches) {
      const before = errors.length;
      checkExprStatic(
        parseExprSafe(m.body, where, errors),
        scope,
        errors,
        where,
        false,
        itemInScope,
        allowedRoots,
      );
      // #1482 — `${1 > 0}` is refused as a reference; say what to write instead.
      const hint = errors.length > before ? infixOperatorHint(m.body) : null;
      if (hint !== null) {
        for (let i = before; i < errors.length; i += 1) errors[i] = `${errors[i]} (${hint})`;
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) =>
      scan(`${where}[${i}]`, v, scope, errors, depth + 1, allowedRoots, itemInScope),
    );
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      scan(
        `${where}.${key}`,
        (value as Record<string, unknown>)[key],
        scope,
        errors,
        depth + 1,
        allowedRoots,
        itemInScope,
      );
    }
  }
}

/** The only expression root a trigger param binding may reference (#5 S12b). */
const TRIGGER_BINDING_ROOTS: RootRestriction = {
  roots: new Set(['trigger']),
  describe:
    'a trigger param binding may reference only ${trigger.*} (the fire-time trigger context)',
};

/**
 * #2 L10a — the only expression roots an llm_call tool expression may reference.
 * `item` is in the SET because the restriction check runs BEFORE the lambda
 * scoping — a `${item}` inside a `filter`/`map`/`count` lambda over a tool-args
 * array is legal (the runtime binds it via the child-env spread), and refusing
 * it here would make every predicate-taking function unusable in a tool
 * expression. A bare/out-of-lambda `${item}` is still refused downstream by
 * `checkRefRoot`'s `itemInScope` check, so this widening is exactly scope-sound.
 */
const TOOL_EXPRESSION_ROOTS: RootRestriction = {
  roots: new Set(['tool', 'item']),
  describe:
    'a tool expression may reference only ${tool.args.*} (the model-supplied tool-call arguments)',
};

/**
 * SAVE-TIME validation of a trigger's expression-valued param BINDINGS (#5
 * S12b). Every `${...}` in a `trigger.params` value must parse AND reference
 * ONLY the `${trigger.*}` root — the sole facts that exist at fire time. A
 * `${params.*}`/`${nodes.*}`/`${run.*}`/`${item}` binding is refused (they name
 * a run's own state, which the trigger predates). Returns error strings (`[]` =
 * valid); the write schema surfaces them as Zod issues.
 *
 * REUSES the one `scan`/`checkExprStatic` machinery `validateRefs` runs, via the
 * `allowedRoots` restriction — so the fn allowlist, arity, arg-typing, path-depth
 * and grammar rules are enforced identically and can never drift from a
 * hand-rolled second walker. The scope is EMPTY (no declared params, no graph):
 * a trigger has no nodes/params of its own, and any node/param ref is refused by
 * the root restriction before the scope is ever consulted.
 *
 * A ROOTLESS expression (`${upper('x')}`, `${add(1, 2)}`) is ACCEPTED: the rule
 * is "no root OTHER than trigger", and a pure-function binding references no
 * fire-time-absent fact. `substitute` resolves it at fire time like any other.
 *
 * `windowFields` (#5 S11b) puts `${trigger.windowStart/End}` in scope. The
 * FIELD-level write gate (`TriggerParamsWriteSchema`) passes TRUE — it cannot
 * see the trigger's `mode`, so the tumbling-only half of the rule is the
 * route's cross-field assert against the effective post-write state, via
 * `windowBindingErrors` below (the `assertWindowConsistent` pattern).
 */
export function validateTriggerBindings(
  params: Record<string, unknown>,
  opts?: { windowFields?: boolean },
): string[] {
  const errors: string[] = [];
  const scope: ScanScope = {
    declared: new Map(),
    variables: new Map(),
    ...NO_GLOBALS,
    guaranteed: new Set(),
    settled: new Set(),
    reachable: new Set(),
    soft: new Set(),
    secureOutputIds: new Set(), // a trigger binding cannot name a node
    windowFieldsInScope: opts?.windowFields === true,
  };
  for (const [name, value] of Object.entries(params)) {
    scan(`params.${name}`, value, scope, errors, 0, TRIGGER_BINDING_ROOTS);
  }
  return errors;
}

/**
 * The `${trigger.windowStart/End}` references in a trigger's param bindings —
 * as context-scoped error strings, `[]` when none (#5 S11b). The MODE-scoping
 * primitive: the route's cross-field assert (and the import guard) refuse a
 * NON-tumbling trigger whose bindings reference window fields, against the
 * effective post-write state where `mode` is known.
 *
 * Implemented as the SET DIFFERENCE of two runs of the one scan — restricted
 * (`windowFields: false`) minus permissive (`windowFields: true`). The flag's
 * ONLY message-visible effect is the context-scoped arm of `checkRefRoot`
 * (every OTHER message — a disallowed root, a typo'd unknown field, a grammar
 * error — is scope-independent BY CONSTRUCTION: the unknown-field enumeration
 * deliberately lists all five fields in both scopes), so the difference is
 * exactly the window-field defects: a stored binding's unrelated errors
 * (`${params.x}`, a `${trigger.nope}` typo) appear in BOTH runs, string-equal,
 * and cancel — a mode/enabled-only PATCH on such a row is never refused for
 * noise it did not introduce. Kept HERE, next to the arm that creates the
 * delta, so the invariant and its unit test live in one file.
 */
export function windowBindingErrors(params: Record<string, unknown>): string[] {
  const permitted = new Set(validateTriggerBindings(params, { windowFields: true }));
  return validateTriggerBindings(params, { windowFields: false }).filter((e) => !permitted.has(e));
}

/**
 * Parse an expr for static checking. A malformed body is reported ONCE, here,
 * and yields an inert literal — `checkExprStatic` returns early on a literal,
 * so the caller adds no second, misleading error. (A null-ish REF would be
 * walked as a reference and re-reported as `unresolvable reference ${}`,
 * naming an empty ref that appears nowhere in the doc.)
 */
function parseExprSafe(body: string, where: string, errors: string[]): Expr {
  try {
    return parseExpr(body);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`${where}: ${msg}`);
    return { kind: 'str', value: '' };
  }
}

/**
 * Every node's output CONTRACT, keyed by id — the shape `ScanScope.outputsById`
 * wants. One helper so `validateRefs` and `validateExitWhen` build it the same
 * way and cannot disagree about a node's contract.
 */
function outputsByIdOf(
  nodes: readonly Node[],
  containers: readonly Container[] = [],
): Map<string, OutputContract> {
  const m = new Map<string, OutputContract>();
  for (const node of nodes) {
    // #796 item 2 — a detached call produces NOTHING, whatever its config says,
    // so its static contract is an empty declaration: any `${}` naming one of
    // its outputs is refused. Here, not in `outputContract`, which the reducer
    // also reads when re-folding stored runs.
    const detached = node.call !== undefined && callDetaches(node.call);
    m.set(node.id, detached ? { kind: 'declared', outputs: [] } : outputContract(node));
  }
  // #567: container endpoints are first-class producers. A foreach declares
  // `results`; loop/stage carry an `absent` (dynamic) contract (name-unchecked).
  for (const c of containers) m.set(c.id, containerOutputContract(c));
  return m;
}

/**
 * #1600 OR41 C0a (#1 F3) — `policy.timeoutSeconds` is enforced by the executor
 * on the attempt's adapter, so it holds only where `timeoutApplies`. Refused at
 * save everywhere else, on F4's reasoning: an accepted timeout the run would
 * never apply is a promise broken in silence.
 *  - a CALL node: the child is a run of its own; time out its activities instead.
 *  - a `webhook`: it waits for its callback, and that wait has its own Timeout.
 *  - a `wait`: its duration is the setting.
 *  - any other `control` activity: the reducer evaluates it in the same step,
 *    so there is nothing to time out.
 * An unknown type says nothing here; the config check names it.
 */
function validateTimeoutPolicy(node: Node, errors: string[]): void {
  if (node.policy?.timeoutSeconds === undefined || timeoutApplies(node)) return;
  const refuse = (where: string, why: string) =>
    errors.push(`node '${node.id}': policy.timeoutSeconds is not supported on ${where} — ${why}`);
  if (node.call !== undefined) {
    refuse(
      'a pipeline call',
      "the child is a run of its own; set timeouts on the child pipeline's activities",
    );
  } else if (node.type === WEBHOOK_ACTIVITY_TYPE) {
    refuse(`'${node.type}'`, 'it waits for its callback; set its own Timeout instead');
  } else if (node.type === WEB_ACTIVITY_TYPE) {
    // #1600 OR41 C11c-2 — `timeoutApplies` is false only with no Request URL.
    refuse(
      'a Web with no Request URL',
      'it sends nothing and waits for its callback; set its Callback timeout instead',
    );
  } else if (node.type === WAIT_ACTIVITY_TYPE) {
    refuse(`'${node.type}'`, 'its duration is its own setting');
  } else if (getActivity(node.type) !== undefined) {
    refuse(`'${node.type}'`, 'the engine evaluates it instantly, so there is nothing to time out');
  }
}

/**
 * #1 F4 — the nodes on which `policy.secureInput`/`secureOutput` CANNOT hold,
 * refused at save (an accepted-but-broken redaction promise is a fail-open):
 *  - a CALL node (`execute_pipeline`, legacy `call_pipeline`): its resolved
 *    `call.params` are the child run's durable `run.started.params` and `runs.
 *    params` column — the child needs them to run — and its outputs are the
 *    child's, already logged in plaintext in the CHILD's own log. Mark the
 *    child pipeline's own nodes secure instead.
 *  - `if` / `switch`: their only result is the branch the REDUCER routes on
 *    (`condition.evaluated` / `switch.evaluated`), which cannot be withheld —
 *    and it reveals which way the input fell.
 *  - `secureInput` without `secureOutput` where the output ECHOES the input by
 *    construction: a `filter` (its result is a subset of its input) and an
 *    `llm_call` with `emitMessages: true` (the `messages` transcript carries the
 *    prompt). Setting `secureOutput` too makes those honest.
 */
function validateSecurePolicy(node: Node, errors: string[]): void {
  const secureIn = node.policy?.secureInput === true;
  const secureOut = node.policy?.secureOutput === true;
  if (!secureIn && !secureOut) return;
  const flags = [secureIn ? 'secureInput' : null, secureOut ? 'secureOutput' : null]
    .filter((f) => f !== null)
    .join('/');
  if (node.call !== undefined) {
    errors.push(
      `node '${node.id}': policy.${flags} is not supported on a pipeline call — the child ` +
        "run's params are its durable input and its outputs are already in the child's log; " +
        "mark the child pipeline's nodes secure instead",
    );
    return;
  }
  if (node.type === IF_ACTIVITY_TYPE || node.type === SWITCH_ACTIVITY_TYPE) {
    errors.push(
      `node '${node.id}': policy.${flags} is not supported on '${node.type}' — its result is ` +
        'the branch the run routes on, which is recorded and cannot be withheld',
    );
    return;
  }
  // #1600 C12b — a return value is handed, unredacted, to the calling pipeline.
  if (isReturnValueNode(node)) {
    errors.push(
      `node '${node.id}': policy.${flags} is not supported on a Pipeline return value — the ` +
        'values it returns are handed to the calling pipeline and recorded in the run log',
    );
    return;
  }
  // #844 V5 (spec V-D4/V-D8) — a variable write lands in `RunState.variables`,
  // readable everywhere through `${vars}`, and its `variable.*` event is not
  // redacted, so a "secure" write would be a leak with a padlock on it.
  if (isVariableWriterType(node.type)) {
    errors.push(
      `node '${node.id}': policy.${flags} is not supported on '${node.type}' — the value it ` +
        'writes is readable everywhere as ${vars.<name>} and is recorded in the run log',
    );
    return;
  }
  const echoesInput =
    node.type === FILTER_ACTIVITY_TYPE ||
    (node.type === LLM_CALL_ACTIVITY_TYPE && node.config['emitMessages'] === true);
  if (secureIn && !secureOut && echoesInput) {
    errors.push(
      `node '${node.id}': policy.secureInput needs policy.secureOutput here — this node's ` +
        (node.type === FILTER_ACTIVITY_TYPE
          ? 'result is a subset of its input'
          : "'messages' transcript output carries its prompt") +
        ', so an unredacted output would log the input anyway',
    );
  }
}

/**
 * #1 F4 — every producer whose outputs are redacted at emit time: a node with
 * `policy.secureOutput`, and a container any child of which has it (a
 * container's outputs are merged from its children's, foreach `results`
 * included). Containers do not nest, so direct children are the whole subtree.
 */
function secureOutputIdsOf(
  nodes: readonly Node[],
  containers: readonly Container[] = [],
): Set<string> {
  const ids = new Set(nodes.filter((n) => hasSecureOutput(n)).map((n) => n.id));
  for (const c of containers) if (c.children.some((ch) => ids.has(ch))) ids.add(c.id);
  return ids;
}

/**
 * Infer an expression's RESULT type (#6 E6). `any` means "not statically known"
 * — `assignableTo` accepts it in both directions, so an `any` never causes a
 * refusal. That is the safe default here: there is no cast function, so a
 * false-REJECT has no author workaround.
 *
 * The rule for a ref the surrounding `checkExprStatic` ALREADY errored on is
 * `any` — one defect, one error. Inference never adds a second, type-flavoured
 * report for a ref that is simply unresolvable.
 *
 * `itemInScope` is not a parameter: an `${item}` path infers `any` wherever it
 * appears (E4 decided the element shape is run-time-only — `SigType` has no
 * element type), and its SCOPE is `checkExprStatic`'s to police.
 */
function inferExprType(expr: Expr, scope: ScanScope): SigType {
  if (expr.kind === 'str') return 'string';
  if (expr.kind === 'num') return 'number';
  if (expr.kind === 'bool') return 'boolean';
  if (expr.kind === 'call') {
    // An unknown fn is already reported; `any` keeps it to that one error.
    return FUNCTIONS[expr.name]?.ret ?? 'any';
  }

  // A reference. `refRoot` is the SSOT for segmentation — never split `source`.
  const root = refRoot(leadingFields(expr.segments));
  if (root === null) return 'any'; // unresolvable — already reported

  // A DEEP path is `any` (#6 E7, spec L111): it addresses into a `json`/`any`
  // value, which has no element type to infer (E4). `assignableTo` waves `any`
  // through both ways, so the escape hatch never false-rejects downstream — the
  // walk validates it at run time instead.
  if (expr.segments.length > root.arity) return 'any';
  return refRootType(root, scope);
}

/**
 * The static type of a reference's ROOT value — before any deep addressing.
 *
 * Split out of `inferExprType` at E7 because the SCALAR-ROOT rule needs it: a
 * deep path is FOR a `json`/`any` root (spec L48), so `checkExprStatic` must ask
 * for the root's own type even where the whole expression infers `any`.
 */
function refRootType(root: RefRoot, scope: ScanScope): SigType {
  switch (root.kind) {
    case 'item':
      return 'any'; // element shape is run-time-only (E4)
    case 'params': {
      const decl = scope.declared.get(root.name);
      // Undeclared (reported) and secret (reported, and never substituted) both
      // fall to `any` rather than manufacturing a second error.
      return decl === undefined ? 'any' : sigOfDeclared(decl.type);
    }
    // #844 V2 — a `VariableType` IS a `SigType` by name (V1 chose them so).
    // Undeclared is reported by `checkRefRoot`; `any` keeps it to one error.
    case 'vars':
      return scope.variables.get(root.name)?.type ?? 'any';
    // #844 GL3 — typed at save time by the global's type (immutable, GL-D1).
    case 'global': {
      const type = scope.globals.get(root.name);
      return type === undefined ? 'any' : sigOfDeclared(type);
    }
    case 'nodeOutput': {
      const contract = scope.outputsById?.get(root.id);
      // No contract (`absent`), a corrupt one (`invalid` — reported once by
      // validateDoc), producer not in the map, or a name the producer does not
      // declare (reported already) → no static type.
      if (contract?.kind !== 'declared') return 'any';
      const out = contract.outputs.find((d) => d.name === root.name);
      return out === undefined ? 'any' : sigOfDeclared(out.type);
    }
    // A status is the STRING 'success'|'failure'|'skipped' — typed even when it
    // is unavailable here (availability is a separate, already-reported
    // question). This is what makes a bare `${nodes.x.status}` a rejectable
    // `exitWhen`.
    case 'nodeStatus':
      return 'string';
    // Every `RUN_FIELDS` member is a string. `run.triggerId` is now seeded from
    // the `run.triggerContext` fact (#5 S12); `parentRunId` is still reducer-null
    // until a child-run seed carries it. Typing a nullable field `any` instead
    // would be strictly WEAKER, not safer: `any` additionally accepts
    // `${add(run.parentRunId, 1)}`, and the run-time null throws under either
    // typing. No static type here can paper over the nullability — `SigType` has
    // no null.
    case 'run':
      return (RUN_FIELDS as readonly string[]).includes(root.field) ? 'string' : 'any';
    // `${trigger.<field>}` (#5 S12). `triggerId`/`scheduledTime` are strings
    // (nullable at run time, same as the nullable `run` fields above); `body` is
    // an untyped `json` payload, so it is `any` — the escape hatch that lets
    // `${trigger.body.x}` deep-address (the walk validates it at run time, E7).
    // An unknown field also falls to `any` — `checkRefRoot` reports it once, and
    // this avoids manufacturing a second error.
    case 'trigger':
      if (root.field === 'body') return 'any';
      // `windowStart`/`windowEnd` (#5 S11b) type 'string' like the other
      // timestamp fields — typing is scope-independent (an out-of-scope ref is
      // already refused by `checkRefRoot`; `any` here would only weaken the
      // in-scope check, per the `run` note above).
      return (TRIGGER_FIELDS as readonly string[]).includes(root.field) ||
        (TRIGGER_WINDOW_FIELDS as readonly string[]).includes(root.field)
        ? 'string'
        : 'any';
    // `${tool.args.<name>}` (#2 L10a) — the declared parameter's lowered type
    // (string/number/boolean; object/array lower to `json` → `any`, the E7 deep-
    // addressing escape hatch). Out of scope / undeclared falls to `any` —
    // `checkRefRoot` reports it once. NOTE an OPTIONAL parameter is present-null
    // at run (`validateStructuredOutput`); `SigType` has no null, so a null that
    // reaches a typed position throws at run — the same recorded posture as the
    // nullable `run` fields above.
    case 'tool':
      return scope.toolArgTypes?.get(root.name) ?? 'any';
  }
}

/**
 * Static-check ONE parsed expression. Mirrors `evalExpr`'s grammar exactly — if
 * this accepts, resolution can only fail on run-time-only facts.
 *
 * `softOk` is true only inside the arg a fn declares as `staticSoftArg`
 * (`default`'s first — the one place a back-edge or non-dominating node output
 * may be read). `itemInScope` is true only inside a `lambdaArgs` position, where
 * `${item}` is bound.
 *
 * Both come from the CATALOG rather than a name check, so the checker and the
 * evaluator read one declaration of each fn's convention.
 *
 * DELIBERATELY NOT relaxed for `and`/`or`/`if`, which short-circuit at run time:
 * this checker cannot know that arg0 is `false`, so treating their later args as
 * soft would equally accept `${and(true, nodes.a.output.v)}` — a doc that passes
 * save and then THROWS at run with no escape hatch. Over-refusing is safe; a
 * false-accept here is not (the same call E3 made for `${nodes.x.status}`).
 */
function checkExprStatic(
  expr: Expr,
  scope: ScanScope,
  errors: string[],
  where: string,
  softOk: boolean,
  itemInScope = false,
  allowedRoots?: RootRestriction,
): void {
  if (expr.kind === 'str' || expr.kind === 'num' || expr.kind === 'bool') return;
  if (expr.kind === 'call') {
    const spec = FUNCTIONS[expr.name];
    if (spec === undefined) {
      errors.push(`${where}: unknown function '${expr.name}' (allowed: ${allowedFnNames()})`);
      return;
    }
    const { min, max } = arity(spec);
    if (expr.args.length < min || (max !== null && expr.args.length > max)) {
      errors.push(
        `${where}: function '${expr.name}' arity: expected ${arityText(min, max)}, ` +
          `got ${expr.args.length}`,
      );
    }
    if (expr.name === 'utcNow' && scope.utcNowOk !== true) {
      errors.push(
        `${where}: utcNow() is only available in an activity's configuration — ` +
          'use ${run.startedAt} in a condition, variable, call or trigger expression',
      );
    }
    const lambdas = spec.lambdaArgs ?? [];
    expr.args.forEach((a, i) => {
      checkExprStatic(
        a,
        scope,
        errors,
        where,
        i === spec.staticSoftArg,
        // `item` stays in scope for anything nested inside a lambda arg; a
        // SIBLING arg of the same call does not inherit it.
        itemInScope || lambdas.includes(i),
        // A root restriction (#5 S12b) applies to a ref nested under a call too:
        // `${default(params.x, 'fb')}` in a trigger binding must still reject
        // the `${params.x}` root.
        allowedRoots,
      );
      // ARG TYPING (#6 E6) — the save-time mirror of run-time `checkArgTypes`,
      // reading the same `spec.args` with the same variadic-tail rule, so the
      // two cannot disagree about which type a position wants. It fires for
      // `special` fns too: their `args` describes what `run` enforces itself
      // (`filter`'s `expectBool` on the predicate), and only the EAGER path goes
      // through `checkArgTypes`.
      //
      // Reports only where BOTH sides are known — `assignableTo` waves `any`
      // through in either direction.
      //
      // It is NOT true that this only rejects what the run-time check would also
      // reject: `${and(false, 'x')}` short-circuits to `false` at run and never
      // type-checks arg 2, but is rejected here. That over-refusal is E4's
      // recorded position, pinned by `functions.test.ts`'s "laziness does NOT
      // relax the static checker" — the checker cannot know arg0 is `false`, and
      // relaxing it would equally accept `${and(true, 'x')}`, which THROWS at run
      // with no escape hatch. Over-refusing a short-circuited arg is safe; that
      // false-accept is not.
      const actual = inferExprType(a, scope);
      if (!assignableTo(actual, argSigAt(spec, i))) {
        errors.push(
          `${where}: function '${expr.name}': argument ${i + 1} must be a ` +
            `${argSigAt(spec, i)}, got ${actual}`,
        );
      }
    });
    return;
  }

  // A reference. `refRoot` is the SSOT for what a path names (never split
  // `source`: a quoted index `m['b.c']` is one segment but two dot-parts).
  const root = refRoot(leadingFields(expr.segments));
  if (root === null) {
    // Includes an index in the ROOT region (`${nodes[params.i].output.x}`):
    // `leadingFields` stops at the first index, so nothing matches. Refused at
    // save AND run, so the secret rule needs no recursion here — an index expr
    // in the root region never resolves. Only a TAIL index does; see below.
    errors.push(`${where}: unresolvable reference \${${expr.source}}`);
    return;
  }
  // #5 S12b — ROOT RESTRICTION. When a caller restricts which roots are legal
  // (a trigger param binding may reference ONLY `${trigger.*}` — the sole facts
  // that exist at fire time), a ref whose root is outside the set is refused
  // here, EARLY: returning before `pathDepthDefect`/tail-index/`checkRefRoot`/
  // the scalar-root rule keeps a disallowed deep ref like `${run.x.y}` to ONE
  // error rather than also tripping "deep addressing needs a json/any value".
  // Undefined (every ordinary caller) = all roots allowed, so this is inert
  // outside the binding gate. `refRoot` above already turned the segments into
  // a root; `checkRefRoot` (below) still validates the field of an ALLOWED root.
  if (allowedRoots !== undefined && !allowedRoots.roots.has(root.kind)) {
    // Name the offending root as the AUTHOR wrote it: the two node kinds share
    // the `nodes` namespace, and `item` has no dot-form (it is `${item}`, never
    // `${item.*}`) — so render it bare rather than as a namespace prefix.
    const ns = root.kind === 'nodeOutput' || root.kind === 'nodeStatus' ? 'nodes' : root.kind;
    const shown = ns === 'item' ? '${item}' : `\${${ns}.*}`;
    errors.push(`${where}: \${${expr.source}} — ${allowedRoots.describe}, not ${shown}`);
    return;
  }
  const tooDeep = pathDepthDefect(expr);
  if (tooDeep !== null) {
    errors.push(`${where}: ${tooDeep}`);
    return;
  }
  const tail = expr.segments.slice(root.arity);

  // #1553 — an OPERATOR IN A TAIL FIELD. The grammar has no infix operators and
  // a field's charset is permissive, so `${item.score > 5}` is a ref whose last
  // field is literally `score > 5`. That key is legal JSON, but an author who
  // writes it means a comparison, and nothing past the root was ever checked, so
  // it saved clean and failed (or read nothing) at run. Refused here; `scan`
  // appends the hint naming the function. A key that truly holds an operator
  // stays reachable through a quoted index (`['score > 5']`), which is an
  // `index` segment and never reaches this rule. The ROOT region needs no rule:
  // a param, variable, global or output name holding one is already undeclared.
  // Returning early keeps this to ONE error, like the root-restriction and depth
  // branches above: the root and index rules below run again once the
  // expression is rewritten.
  for (const seg of tail) {
    if (seg.kind === 'field' && infixOperatorHint(seg.name) !== null) {
      errors.push(`${where}: \${${expr.source}} — the field '${seg.name}' holds an operator`);
      return;
    }
  }

  // #6 E7 — WALK EVERY TAIL INDEX EXPR. Pre-E7 this branch returned before
  // reaching an index's own sub-expression, which was sound only while the ref
  // itself was refused. Now that `[]` RESOLVES, skipping the recursion would put
  // a real hole in the rules below: a secret-typed `${params.tok}` smuggled into
  // `${nodes.a.output.rows[params.tok]}` would go unreported.
  //
  // `softOk`/`itemInScope` are THREADED from this ref's own position, mirroring
  // the runtime exactly: `default`'s `ev.soft` wraps the WHOLE arg-0 evaluation,
  // so a `MissingValueError` raised from an index expr IS rescued at run — and
  // forcing `false` here would manufacture a false-reject.
  for (const seg of tail) {
    if (seg.kind !== 'index') continue;
    checkExprStatic(seg.expr, scope, errors, where, softOk, itemInScope, allowedRoots);
    // And TYPE it. `stepIndex` refuses a non-number/non-string index for EVERY
    // container shape, before it even splits array-vs-object, so an index whose
    // type is statically KNOWN to be boolean/array can never resolve for any
    // data — a TRUE-reject, exactly like the scalar-root rule below, and the
    // same call the sibling arg-typing 40 lines up already makes.
    //
    // `number`/`string`/`any` all stay open, and that is not conservatism: the
    // indexed value is `any`, so it may be an OBJECT at run and a string index
    // its key. `assignableTo` cannot express the `number|string` union, hence the
    // explicit test.
    const idxType = inferExprType(seg.expr, scope);
    if (idxType !== 'any' && idxType !== 'number' && idxType !== 'string') {
      errors.push(
        `${where}: \${${expr.source}} — an index must be a number or a string, got ${idxType}`,
      );
    }
  }

  checkRefRoot(expr, root, scope, errors, where, softOk, itemInScope);

  // #6 E7 — the SCALAR-ROOT rule. Deep addressing is FOR a `json`/`any` value
  // (spec L48: "deep [] / . into a json-typed output = any"). A root whose type
  // is statically KNOWN to be a scalar can never carry a sub-path, so this is a
  // TRUE-reject, not a conservative one: `matchesType` enforces the declared type
  // at `node.succeeded`, so a `string`-declared output cannot hold an object, and
  // `run.*`/`.status` are strings by construction. The run-time walk refuses the
  // same shapes (`stepField`/`stepIndex`), so the rule has both halves.
  //
  // An `array` root is a `${vars.<name>}` (#844 V2); a declared `OutputType` or
  // `ParamType` is never one. Its tail is legal only when it OPENS with an index
  // (`${vars.rows[0].id}`): the run-time walk refuses a field step on an array
  // (`stepField`), so `${vars.rows.id}` is a true-reject like any scalar root.
  if (tail.length > 0) {
    const rootType = refRootType(root, scope);
    const indexedArray = rootType === 'array' && tail[0]?.kind === 'index';
    if (rootType !== 'any' && !indexedArray) {
      errors.push(
        `${where}: \${${expr.source}} — deep addressing needs a json/any value, ` +
          `but this one is a ${rootType}`,
      );
    }
  }
}

/** The availability/declaration rules for a ref's ROOT (`refRoot`'s kinds). */
function checkRefRoot(
  expr: Extract<Expr, { kind: 'ref' }>,
  root: RefRoot,
  scope: ScanScope,
  errors: string[],
  where: string,
  softOk: boolean,
  itemInScope: boolean,
): void {
  // `${item}` (#6 E4) — legal ONLY inside a lambda arg. The ELEMENT'S OWN shape
  // is not checked here: the type vocabulary has no element type, so a misspelled
  // `${item.badField}` is a run-time throw, not an edit-time error (E4's recorded
  // decision — E6 + #2's `OutputSpec` own closing that gap).
  if (root.kind === 'item') {
    if (!itemInScope) {
      errors.push(
        `${where}: \${${expr.source}} — 'item' is only bound inside a ` +
          'filter/map/count predicate or a foreach body',
      );
    }
    return;
  }
  if (root.kind === 'params') {
    const name = root.name;
    const decl = scope.declared.get(name);
    if (decl === undefined) {
      errors.push(`${where}: \${params.${name}} is not a declared param`);
    } else if (decl.type === 'secret') {
      errors.push(
        `${where}: \${params.${name}} is secret-typed — a secret never enters ` +
          'the ${} language (its only sink is the executor env channel)',
      );
    }
    return;
  }
  // #844 V2 — declared, and that is all: a variable is seeded from its default
  // before anything dispatches, so it has no availability or dominance rule.
  // Its default is checked against its type at save (V1), and no secret can
  // be one (V-D8), so there is no secret rule here either.
  if (root.kind === 'vars') {
    scope.variableReads?.add(root.name);
    if (!scope.variables.has(root.name)) {
      errors.push(`${where}: \${vars.${root.name}} is not a declared variable`);
    }
    return;
  }
  // #844 GL3 — a global of this workspace, matched by its exact name. No
  // availability rule (the run's snapshot is taken before anything dispatches)
  // and no secret rule (a global is cleartext by design, GL-D5). Only a KNOWN
  // name is collected, so the version never records a read it cannot type.
  if (root.kind === 'global') {
    if (!scope.globals.has(root.name)) {
      errors.push(`${where}: \${global.${root.name}} is not a global parameter of this workspace`);
      return;
    }
    scope.globalReads?.add(root.name);
    return;
  }
  if (root.kind === 'nodeOutput') {
    const id = root.id;
    const name = root.name;
    // #1 F4 — checked FIRST and regardless of `softOk`: a secure producer's
    // value is never in the log, so the ref could only ever read a marker (or,
    // inside `default()`, silently take the fallback every time).
    if (scope.secureOutputIds.has(id)) {
      errors.push(
        `${where}: \${nodes.${id}.output.${name}} — node '${id}' has secure outputs ` +
          '(policy.secureOutput, or a secure child): they are redacted before they reach ' +
          'the run log, so nothing downstream can read them',
      );
      return;
    }
    // req (c): reject an output NAME the producer does not declare. A bare ref
    // to an absent output can only throw at run time (dispatch-prep fails), so
    // it is invalid regardless of dominance. EXCLUDED inside `default()`'s
    // first arg (`softOk`), where a missing node output is caught and the
    // fallback used — an unknown name resolves fine there, so rejecting it
    // would be a false reject. A producer with no declared contract (`absent`)
    // has no enforceable names; a corrupt one (`invalid`) is reported once by
    // validateDoc; an id absent from the map is not checked.
    const contract = scope.outputsById?.get(id);
    const declaredOuts = contract?.kind === 'declared' ? contract.outputs : null;
    if (!softOk && declaredOuts !== null && !declaredOuts.some((d) => d.name === name)) {
      errors.push(
        `${where}: \${nodes.${id}.output.${name}} — node '${id}' declares no output named '${name}'`,
      );
      return;
    }
    if (scope.guaranteed.has(id)) {
      // dominates + succeeded → available. #1669 — but an inactive node records
      // no outputs, so this read fails at run: a warning, since `default()` fixes it.
      if (!softOk && scope.inactiveSucceededIds?.has(id)) {
        const msg =
          `${where}: \${nodes.${id}.output.${name}} — node '${id}' is inactive, so it ` +
          "has no outputs and this read fails when it runs; make it default()'s first argument";
        // Once per field and ref: the same read twice in a field is one thing to fix.
        if (scope.advisories?.includes(msg) === false) scope.advisories.push(msg);
      } else if (!softOk && scope.nullOutputsById?.get(id)?.has(name)) {
        // #1736 — an unticked Get metadata field reads null, where ADF fails
        // the reference. Silent as `default()`'s first argument, the one place
        // `softOk` marks; another null-tolerant fn (`coalesce`, `empty`) still
        // warns, which is true: the read can only ever take its fallback.
        const title = GET_METADATA_FIELD_TITLES[name as GetMetadataField];
        const msg =
          `${where}: \${nodes.${id}.output.${name}} — node '${id}' does not tick ${title} in ` +
          'its Field list, so this always reads null; tick it, or read it through default()';
        if (scope.advisories?.includes(msg) === false) scope.advisories.push(msg);
      }
      return;
    }
    // KNOWN RESTRICTION (safe false-reject, not fixed here): `softOk` is only
    // threaded to `default()`'s OWN first-arg ref — a non-dominating node
    // output wrapped in another fn call inside that first arg (e.g.
    // `default(slug(nodes.x.output.v), "fb")`) is statically rejected even
    // though `evalExpr`'s `default` case would actually catch the resulting
    // `MissingValueError` at runtime and fall back correctly (the arg is
    // evaluated as a whole before the absence check). Over-refusing here is
    // safe (never a false-accept); a pipeline author must reference the bare
    // node output as `default`'s first arg to satisfy the static checker.
    if (softOk && (scope.reachable.has(id) || scope.soft.has(id))) return;
    if (scope.reachable.has(id) || scope.soft.has(id)) {
      errors.push(
        `${where}: \${nodes.${id}.output.${name}} is not guaranteed here — ` +
          'wrap it in default() (it is reachable only on a failure/completion ' +
          'branch or a loop round, or does not dominate this node)',
      );
    } else {
      errors.push(
        `${where}: \${nodes.${id}.output.${name}} does not name an upstream ` +
          'node (a self, downstream, or unrelated node has no output here)',
      );
    }
    return;
  }
  // `${nodes.<id>.status}` (#6 E3 T6). Availability is `settled` — "is `id`
  // guaranteed TERMINAL here" — NOT `guaranteed`, which asks whether it
  // SUCCEEDED. A status is readable on exactly the failure/completion/skipped
  // paths where an output is not, which is what makes the fan-in/OR pattern
  // expressible at all.
  //
  // `softOk` is deliberately IGNORED: `default()` only rescues a
  // `MissingValueError`, and `resolveRoot` raises a plain `SubstituteError`
  // for an unsettled status, so relaxing the check inside `default()` would
  // accept a doc at save that still THROWS at run — a manufactured false-accept
  // with no escape hatch (the same call E3 made, and the reason the SHAPE half
  // of E7's walk is likewise never rescuable).
  if (root.kind === 'nodeStatus') {
    const id = root.id;
    if (scope.settled.has(id)) return;
    if (scope.reachable.has(id) || scope.soft.has(id)) {
      errors.push(
        `${where}: \${nodes.${id}.status} is not settled here — '${id}' may still be ` +
          'running when this node dispatches (it is reachable only on some paths, ' +
          "sits behind an 'any' join, or lives in a doc whose back-edge can reset it)",
      );
    } else {
      errors.push(
        `${where}: \${nodes.${id}.status} does not name an upstream node ` +
          '(a self, downstream, or unrelated node has no status here)',
      );
    }
    return;
  }
  // `${trigger.<field>}` (#5 S12) — always AVAILABLE (a run-level seed, like
  // `run`/`params`; there is no dominance question), so the only check is that
  // the field is a known one. `softOk` is irrelevant: no trigger field is
  // rescuable-absent — `body` is always present (null when the fire carried
  // none), and a deep miss into it is E7's runtime walk, not a save-time error.
  // `${tool.args.<name>}` (#2 L10a) — context-scoped like the window fields:
  // legal only inside an llm_call tool expression's scan (`toolArgTypes`
  // present), and then only for a parameter that tool declares. `softOk` is
  // irrelevant: an unbound/undeclared tool ref raises a plain `SubstituteError`
  // at run (never `MissingValueError`), so `default()` cannot rescue it and
  // relaxing here would accept a doc that still throws.
  if (root.kind === 'tool') {
    if (scope.toolArgTypes === undefined) {
      errors.push(
        `${where}: \${${expr.source}} is context-scoped — only an llm_call tool ` +
          `expression may reference \${tool.args.*} (the model-supplied tool-call arguments)`,
      );
      return;
    }
    if (!scope.toolArgTypes.has(root.name)) {
      errors.push(
        `${where}: \${tool.args.${root.name}} — this tool declares no parameter named ` +
          `'${root.name}'`,
      );
    }
    return;
  }
  if (root.kind === 'trigger') {
    if ((TRIGGER_FIELDS as readonly string[]).includes(root.field)) return;
    // #5 S11b — the window bounds are CONTEXT-SCOPED: legal only where the
    // tumbling binding is a known save-time fact (a trigger's param bindings,
    // `windowFieldsInScope`). Out of scope gets a message naming the rule and
    // the legal surface — not the generic unknown-field message, which would
    // read as "this field does not exist" when it exists elsewhere.
    if ((TRIGGER_WINDOW_FIELDS as readonly string[]).includes(root.field)) {
      if (!scope.windowFieldsInScope) {
        errors.push(
          `${where}: \${trigger.${root.field}} is context-scoped — only a ` +
            `tumbling trigger's param bindings may reference it (window facts ` +
            `reach a pipeline as params bound there)`,
        );
      }
      return;
    }
    // The enumeration is deliberately SCOPE-INDEPENDENT (all five fields, even
    // where the window pair is out of scope): `windowBindingErrors` is a string
    // set-difference of a restricted and a permissive run, and a scope-dependent
    // message here would make a TYPO'd unknown field differ between the runs and
    // leak into the difference as a phantom "window binding" (pre-PR lens
    // finding). An in-scope-refused window field never reaches this message (the
    // arm above owns it), and listing the pair to a node-config author is honest
    // — the fields exist; the context-scoped arm explains where.
    const known = [...TRIGGER_FIELDS, ...TRIGGER_WINDOW_FIELDS];
    errors.push(
      `${where}: \${trigger.${root.field}} is not a known trigger field (${known.join(', ')})`,
    );
    return;
  }
  if (!(RUN_FIELDS as readonly string[]).includes(root.field)) {
    errors.push(
      `${where}: \${run.${root.field}} is not a known run field (${RUN_FIELDS.join(', ')})`,
    );
  }
}

// --- the graph / dominance helper -------------------------------------------

/**
 * The per-endpoint FORWARD readiness partition, shared by the runtime reducer
 * (`reduce.ts`) and the static availability analysis (`computeGraph`). Both must
 * key readiness/dominance off the SAME edge partition, or the static checker
 * describes a different engine than the one that runs — the #567 drift the SSOT
 * discipline exists to prevent. `reduce.ts` consumes `topIncoming`/`childIncoming`
 * verbatim for its readiness walk; `computeGraph` merges them into its predecessor
 * cone. The equivalence is pinned by test (`readiness-partition.test.ts`).
 *
 * Endpoints = node ids ∪ container ids. A FORWARD edge (both endpoints known,
 * `!back`) is classified:
 *   - INTERNAL — both endpoints children of the SAME container: gates that child's
 *     readiness within its container body (`childIncoming`).
 *   - TOP-LEVEL — between top-level entities (top nodes + container ids): gates the
 *     target (`topIncoming`), EXCEPT a child → its OWN enclosing container id, which
 *     is dropped (it would strand the run — the container must activate before the
 *     child runs; reduce.ts #488). A child → a top-level target IS kept (it still
 *     SKIPS the target when the child does not take it; reduce.ts #480).
 *   - CROSS-BOUNDARY — exactly one endpoint a child, or children of DIFFERENT
 *     containers, with a CHILD target: inert for readiness (reduce.ts #480/#498;
 *     `validateDoc` reports it) — a child target is not a `topIncoming` key, so it
 *     is naturally excluded.
 *
 * This function IS the SSOT (it replaced the reducer's former inline partition):
 * `reduce.ts` and `computeGraph` both CONSUME it rather than re-deriving the rules.
 * `childToContainer` (the membership owner map) is supplied by the caller so each
 * side controls its own neutralization: the reducer passes its `kept`-filtered
 * membership, the static path a fresh `containerMembership(doc.containers)`. A
 * non-node/undeclared child id is absent from `endpointIds`, so every edge touching
 * it is filtered out here regardless. The line references below point at the
 * reducer sites that own the sibling concerns (topOutgoing index + diagnostics).
 */
export interface ReadinessPartition {
  endpointIds: Set<string>;
  backEdges: Edge[];
  internalForwardByContainer: Map<string, Edge[]>;
  topForwardEdges: Edge[];
  /** per top-level entity (top node or container id) → its readiness-gating incoming edges. */
  topIncoming: Map<string, Edge[]>;
  /** per child node id → its within-container readiness-gating incoming edges. */
  childIncoming: Map<string, Edge[]>;
}

export function partitionReadiness(
  doc: Pick<PipelineVersion, 'nodes' | 'edges'>,
  containers: readonly Container[],
  childToContainer: Map<string, string>,
): ReadinessPartition {
  const nodeIds = doc.nodes.map((n) => n.id);
  const containerIds = containers.map((c) => c.id);
  const endpointIds = new Set<string>([...nodeIds, ...containerIds]);
  const childSet = new Set(childToContainer.keys());
  const allEdges = effectiveEdges(doc);
  const forwardEdges = allEdges.filter(
    (e) => !e.back && endpointIds.has(e.from) && endpointIds.has(e.to),
  );
  const backEdges = allEdges.filter(
    (e) => e.back && endpointIds.has(e.from) && endpointIds.has(e.to),
  );

  // INTERNAL (same-container children) vs TOP-LEVEL split (reduce.ts:359-366).
  const internalForwardByContainer = new Map<string, Edge[]>();
  for (const c of containers) internalForwardByContainer.set(c.id, []);
  const topForwardEdges: Edge[] = [];
  for (const e of forwardEdges) {
    const fc = childToContainer.get(e.from);
    const tc = childToContainer.get(e.to);
    if (fc !== undefined && fc === tc) internalForwardByContainer.get(fc)!.push(e);
    else topForwardEdges.push(e);
  }

  // Top-level readiness incoming (reduce.ts:452-481, topIncoming half only — the
  // topOutgoing index + cross-boundary diagnostics stay in the reducer).
  const topLevelNodeIds = nodeIds.filter((id) => !childSet.has(id));
  const topIncoming = new Map<string, Edge[]>();
  for (const id of [...topLevelNodeIds, ...containerIds]) topIncoming.set(id, []);
  for (const e of topForwardEdges) {
    if (childToContainer.get(e.from) === e.to) continue; // #488 child → own container
    const bucket = topIncoming.get(e.to);
    if (bucket !== undefined) bucket.push(e); // a CHILD target (#498) has no bucket → excluded
  }

  // Per-container internal readiness incoming (reduce.ts:490-501).
  const childIncoming = new Map<string, Edge[]>();
  for (const ch of childSet) childIncoming.set(ch, []);
  for (const c of containers) {
    for (const e of internalForwardByContainer.get(c.id)!) childIncoming.get(e.to)!.push(e);
  }

  return {
    endpointIds,
    backEdges,
    internalForwardByContainer,
    topForwardEdges,
    topIncoming,
    childIncoming,
  };
}

interface Graph {
  /** nodeId → node ids whose SUCCESS is guaranteed on every path to it. A
   * container child also holds its container's (#1420, `computeGraph`). */
  guaranteed: Map<string, Set<string>>;
  /** nodeId → node ids guaranteed TERMINAL (settled) on every path to it. */
  settled: Map<string, Set<string>>;
  /**
   * #844 V4 — `settled` as the topological pass computed it, BEFORE the doc-wide
   * `canReRunNodes` refusal empties it. That refusal answers a question about a
   * STATUS ref (a re-run node's status is not stable); the variable determinism
   * guard (`variable-guard.ts`) asks a different one — "must `a` be terminal
   * before `b` dispatches, within one round of `b`'s scope" — which a loop or
   * foreach elsewhere in the doc does not change. Bare back-edge bodies, where
   * it CAN change, are handled by the guard's own body rule.
   */
  settledRaw: Map<string, Set<string>>;
  /** nodeId → node ids forward-reachable (may run before it on some path). */
  reachable: Map<string, Set<string>>;
  /** nodeId → back-edge-visible sibling node ids (default()-only reads). */
  soft: Map<string, Set<string>>;
}

/**
 * Build the availability model over nodes + edges. Back-edges (`back: true`) are
 * excluded from forward analysis (their outputs are "from the future" and only
 * default()-readable). Edge-less docs synthesize the implicit success-chain over
 * node array order — one engine, both shapes.
 *
 * `guaranteed[R]` is a MUST-analysis (intersection at joins): a node X is in it
 * iff every path from a root to R passes through X AND continues via an
 * X→success edge (so X actually succeeded and its outputs exist). That is
 * exactly "X dominates R on the success graph" — the spec's dominance rule.
 */
function computeGraph(doc: Pick<PipelineVersion, 'nodes' | 'edges' | 'containers'>): Graph {
  // Endpoints = node ids ∪ container ids (#567). Container endpoints are FIRST-CLASS
  // producers here — a `${nodes.<container>.output.*}` ref resolves against the
  // container's real graph position, matching the reducer, which already keys
  // readiness off exactly this partition (`partitionReadiness`, the shared SSOT).
  const nodeIds = doc.nodes.map((n) => n.id);
  const nodeIdSet = new Set(nodeIds);
  const containers = doc.containers ?? [];
  const childToContainer = containerMembership(containers).owner;
  const part = partitionReadiness(doc, containers, childToContainer);
  const endpointIds = part.endpointIds;
  // Merged per-endpoint incoming: a top entity draws from `topIncoming`, a child
  // from `childIncoming` (an endpoint is exactly one of the two).
  const incomingOf = (id: string): Edge[] =>
    part.topIncoming.get(id) ?? part.childIncoming.get(id) ?? [];
  // Flattened forward edges (partition-correct) for the topo succ-decrement.
  const forwardForWalk: Edge[] = [];
  for (const id of endpointIds) for (const e of incomingOf(id)) forwardForWalk.push(e);

  // `soft` + `back` stay NODE-ONLY (#567): a container-targeted back-edge would be
  // the one LOOSENING direction (a new `default()`-visible source), and #567 needs
  // neither back nor soft widened. A node-only `back` matches the pre-#567 behaviour
  // exactly (a child→container back-edge was already dropped when idSet was nodes).
  const back = doc.edges.filter((e) => e.back && nodeIdSet.has(e.from) && nodeIdSet.has(e.to));

  // Endpoints whose readiness draws on an UNTRACKED predecessor — an edge from an
  // id that is neither a node nor a container (a dangling reference `validateDoc`
  // rejects). Real containers are now TRACKED, so their any-join is handled by the
  // genuine intersection below (which excludes a still-running sibling — the correct
  // conservative any-join answer). This guard survives only as a fail-safe for a
  // malformed doc reaching `validateRefs` on its own: an unseen `any`-join
  // predecessor is a FALSE-ACCEPT risk (the endpoint dispatches while a tracked
  // sibling is still running), so its guaranteed/settled are zeroed.
  const nodeById = new Map(doc.nodes.map((n) => [n.id, n]));
  const containerById = new Map(containers.map((c) => [c.id, c]));
  const joinOf = (id: string): 'all' | 'any' => {
    const c = containerById.get(id);
    if (c !== undefined) return containerJoin(c);
    const n = nodeById.get(id);
    return n !== undefined ? nodeJoin(n) : 'all';
  };
  const untrackedAnyJoin = new Set<string>();
  for (const e of effectiveEdges(doc)) {
    if (e.back || !endpointIds.has(e.to) || endpointIds.has(e.from)) continue;
    if (joinOf(e.to) === 'any') untrackedAnyJoin.add(e.to);
  }

  // A doc that can RE-RUN a node cannot support a stable `settled` answer: a
  // node that had settled goes back to `pending` mid-run while a node outside
  // the re-run body stays ready and dispatches. Rather than model that, `settled`
  // is refused doc-wide for such a doc (see `Graph.settled`).
  //
  // The reducer resets nodes from TWO places, and both must be covered — missing
  // either is a FALSE-ACCEPT, the one direction that is never safe here:
  //   - `fireBackEdges` → `resetNodes`, for a `back:true` edge; and
  //   - `resetContainerRound` → `resetNodes(state, c.children)`, when a LOOP
  //     container starts another round. A loop re-rounds off `exitWhen`/
  //     `maxRounds` alone and carries NO back-edge, so an edge-only test misses
  //     it entirely (verified by test: a loop child's status accepted at save,
  //     then killing the run with `invalid_event` at dispatch).
  // A `foreach` (#4 A4) re-runs its children exactly the same way — one round per
  // item, via the SAME `resetContainerRound`→`resetNodes` — so it must disable
  // status refs identically, or a `${nodes.<foreachChild>.status}` is false-
  // accepted at save and then killed `invalid_event` at dispatch. A `stage` never
  // re-rounds (`stepContainers` exits it once its children are terminal), so it
  // must NOT disable status refs.
  const canReRunNodes =
    doc.edges.some((e) => e.back === true) ||
    doc.containers.some((c) => c.kind === 'loop' || c.kind === 'foreach');

  // Predecessors (forward), for reachability + the must-analysis. Keyed over ALL
  // endpoints (nodes + containers) off the shared readiness partition, so a
  // container's dominance is computed identically to the reducer's readiness.
  const preds = new Map<string, { from: string; on: string }[]>();
  const indeg = new Map<string, number>();
  for (const id of endpointIds) {
    preds.set(id, []);
    indeg.set(id, 0);
  }
  for (const id of endpointIds) {
    for (const e of incomingOf(id)) {
      preds.get(id)!.push({ from: e.from, on: e.on });
      indeg.set(id, (indeg.get(id) ?? 0) + 1);
    }
  }

  // reachable[R] = transitive closure of forward predecessors.
  const reachable = new Map<string, Set<string>>();
  for (const id of endpointIds) {
    const acc = new Set<string>();
    const stack = preds.get(id)!.map((p) => p.from);
    while (stack.length) {
      const cur = stack.pop() as string;
      if (acc.has(cur)) continue;
      acc.add(cur);
      for (const p of preds.get(cur) ?? []) stack.push(p.from);
    }
    reachable.set(id, acc);
  }
  // #1420 — a container activates only once its own incoming edges are met, and a
  // child dispatches only inside an active container, so whatever precedes the
  // CONTAINER precedes every child. Without this a body root has no predecessors
  // and a child could read nothing from outside its box. The container itself is
  // NOT added: its output does not exist until every child is done.
  //
  // One exception, applied to `guaranteed`/`settled` in the walk below: a node a
  // back-edge can RESET. A bounce needs only its own body terminal, not this
  // container, so it can clear an outer producer while the body is still running
  // and a later item or round would dispatch against the cleared output. Such a
  // node stays `reachable` (so `default()` can rescue it) but is never inherited.
  // Over-refusing is the safe direction; the reset body is the reducer's own.
  const resettable = new Set<string>();
  if (part.backEdges.length > 0) {
    const descendants = nodeDescendants(doc);
    for (const be of part.backEdges) {
      for (const id of backEdgeResetBody(be, nodeIds, descendants, containerById)) {
        resettable.add(id);
      }
    }
  }
  // Real node children of a real container only — the reducer's own `kept` rule.
  const keptOwner = new Map<string, string>();
  const childrenOf = new Map<string, string[]>();
  for (const [child, owner] of childToContainer) {
    if (!nodeIdSet.has(child) || !endpointIds.has(owner)) continue;
    keptOwner.set(child, owner);
    const siblings = childrenOf.get(owner);
    if (siblings === undefined) childrenOf.set(owner, [child]);
    else siblings.push(child);
    const into = reachable.get(child)!;
    for (const r of reachable.get(owner) ?? []) into.add(r);
  }

  // guaranteed[R] + settled[R] via ONE topological pass (Kahn). The forward
  // graph is a DAG (back-edges removed); any endpoint stranded in a residual cycle
  // keeps the safe empty set (which refuses unconditional refs).
  const guaranteed = new Map<string, Set<string>>();
  const settled = new Map<string, Set<string>>();
  const indegWork = new Map(indeg);
  // #1420 — hold each child until its container is processed, so the inheritance
  // below reads the container's FINAL sets.
  for (const children of childrenOf.values()) {
    for (const child of children) indegWork.set(child, (indegWork.get(child) ?? 0) + 1);
  }
  const queue = [...endpointIds].filter((id) => (indegWork.get(id) ?? 0) === 0);
  for (const id of endpointIds) {
    guaranteed.set(id, new Set());
    settled.set(id, new Set());
  }

  while (queue.length) {
    const id = queue.shift() as string;
    const incoming = preds.get(id)!;
    if (incoming.length > 0) {
      let acc: Set<string> | null = null;
      let sacc: Set<string> | null = null;
      for (const { from, on } of incoming) {
        // A `skipped` edge INVERTS its predecessor's guarantees: this node runs
        // only when `from` was skipped, and `from` is skipped precisely because
        // ITS dependency was not met — so nothing `from` was guaranteed on its
        // own (never-taken) path holds here. Inheriting that set would assert a
        // node succeeded on the one path where it provably didn't: the checker
        // would accept the doc and the run would then hard-fail at dispatch.
        // Nothing upstream is guaranteed through a skip.
        const base =
          on === 'skipped' ? new Set<string>() : new Set(guaranteed.get(from) ?? new Set<string>());
        if (on === 'success') base.add(from);
        // failure/completion/branch: `from`'s OUTPUTS are not guaranteed to the
        // target; only what was guaranteed before it is. A branch edge's source
        // (an `if`, #4 A0) does reach `success`, but it produces NO outputs, so
        // it is treated like failure/completion here — staying conservative can
        // only over-reject, never over-accept (and `switch`, A2, is the same).
        acc = acc === null ? base : intersect(acc, base);

        // SETTLED asks a strictly weaker question than `guaranteed` — "did
        // `from` reach a terminal state", not "did it SUCCEED" — so it holds on
        // every edge kind, including the failure/completion/skipped paths where
        // outputs are unavailable. That gap IS the point: it is what makes the
        // ADF `@activity().Status` fan-in/OR pattern expressible.
        //
        // Reaching this node via ANY edge proves `from` itself is terminal, so
        // `from` is always added. What `from` in turn vouches for is a different
        // question, and the skip inversion applies there too: a node is skipped
        // as soon as ONE incoming group is dead, and its OTHER predecessors may
        // still be RUNNING at that moment — so a skipped `from` is terminal while
        // its own upstream may not be.
        //
        // The intersection below subsumes this for a fully-TRACKED graph (every
        // element of settled[from] survives only if it survives the dead group's
        // own edge, and that group's predecessor is terminal). The inversion is
        // load-bearing for exactly the case the intersection cannot see: an
        // UNTRACKED predecessor under an `all` join — an edge from a dangling id
        // `validateDoc` rejects (containers are now TRACKED endpoints, #567, so a
        // container predecessor is handled by the intersection itself). There
        // `from` is skipped by the untracked group dying, while its tracked
        // siblings — which are all settled[from] contains — may still be in flight.
        // Pinned by test: "does not inherit a skipped node's own predecessors
        // (untracked predecessor)".
        const sbase =
          on === 'skipped' ? new Set<string>() : new Set(settled.get(from) ?? new Set<string>());
        sbase.add(from);
        sacc = sacc === null ? sbase : intersect(sacc, sbase);
      }
      guaranteed.set(id, acc ?? new Set());
      settled.set(id, sacc ?? new Set());
    }
    // #1420 — a child also holds everything its container was guaranteed on entry
    // (see the `reachable` note above). A union, not an intersection: those facts
    // hold on EVERY path into the body, whatever internal edge led here.
    const owner = keptOwner.get(id);
    if (owner !== undefined) {
      for (const g of guaranteed.get(owner)!) if (!resettable.has(g)) guaranteed.get(id)!.add(g);
      for (const t of settled.get(owner)!) if (!resettable.has(t)) settled.get(id)!.add(t);
    }
    // Applied HERE, inside the topological pass rather than as a post-pass, so a
    // descendant reading this node's set can only ever read the zeroed one.
    if (untrackedAnyJoin.has(id)) {
      guaranteed.set(id, new Set());
      settled.set(id, new Set());
    }
    for (const e of forwardForWalk) {
      if (e.from !== id) continue;
      const d = (indegWork.get(e.to) ?? 0) - 1;
      indegWork.set(e.to, d);
      if (d === 0) queue.push(e.to);
    }
    for (const child of childrenOf.get(id) ?? []) {
      const d = (indegWork.get(child) ?? 0) - 1;
      indegWork.set(child, d);
      if (d === 0) queue.push(child);
    }
  }

  // Doc-wide `settled` refusal for a doc that can re-run nodes (see
  // `canReRunNodes`). Note this does NOT disable `${nodes.<child>.status}` inside
  // a loop's own `exitWhen`: `validateExitWhen` builds its own scope, where every
  // child is terminal by the reducer's own precondition. Zeroed over ALL endpoints
  // so a `${nodes.<container>.status}` ref is refused in a re-run doc too.
  const settledRaw = new Map(settled);
  if (canReRunNodes) for (const id of endpointIds) settled.set(id, new Set());

  // soft[R]: back-edge sources whose outputs R may read ONLY inside default().
  // A source `s` is soft-visible to R iff R is the back-edge target (or a
  // forward-descendant of it) AND R is a forward-ancestor of `s` (so a bounce
  // re-runs R, and `s` produced its output on the prior round).
  const soft = new Map<string, Set<string>>();
  for (const id of nodeIds) soft.set(id, new Set());
  for (const id of nodeIds) {
    const s = soft.get(id)!;
    const ancOfId = reachable.get(id)!;
    for (const e of back) {
      const onReRunStretch = id === e.to || ancOfId.has(e.to);
      const upstreamOfSrc = (reachable.get(e.from)?.has(id) ?? false) || e.from === id;
      if (onReRunStretch && upstreamOfSrc) s.add(e.from);
    }
  }

  return { guaranteed, settled, settledRaw, reachable, soft };
}

/**
 * #844 V4 — the must-precede relation over every endpoint (node or container):
 * `a ∈ settledRawOf(doc).get(b)` iff every path to `b` in `b`'s own scope
 * guarantees `a` is terminal first. See `Graph.settledRaw` for why this is the
 * pre-refusal map. `computeGraph` stays private; this is the one view of it the
 * variable guard needs.
 */
export function settledRawOf(
  doc: Pick<PipelineVersion, 'nodes' | 'edges' | 'containers'>,
): Map<string, Set<string>> {
  return computeGraph(doc).settledRaw;
}

/**
 * A node's join rule from `config.join` (`'any'` opt-in; default `'all'`).
 * SSOT shared by the reducer's readiness rule (`computeReadiness`) and this
 * module's availability analysis — the two MUST agree on when a node can run,
 * or static validation describes a different engine than the one that executes.
 * Lives here, like `effectiveEdges`, because `reduce.ts` imports `params.ts`.
 */
export function nodeJoin(node: Pick<Node, 'config'>): 'all' | 'any' {
  return node.config['join'] === 'any' ? 'any' : 'all';
}

/**
 * A CONTAINER's join rule (`'any'` opt-in; default `'all'`), gating its readiness
 * from its incoming OUTER edges — the container-endpoint sibling of `nodeJoin`.
 * SSOT shared by the reducer (`reduce.ts` imports this) and `computeGraph`, so the
 * static availability analysis and the runtime readiness rule agree on when a
 * container can run. Unlike a node, a container carries `join` directly (not under
 * `config`).
 */
export function containerJoin(c: Pick<Container, 'join'>): 'all' | 'any' {
  return c.join === 'any' ? 'any' : 'all';
}

/**
 * Declared edges, or the implicit success-chain over node order when none.
 * Exported as the SSOT for "edge-less docs synthesize the success-chain" — the
 * walk (`engine/reduce.ts`) and the dominance analysis here must agree on the
 * one canonical edge set, so both read it from this single function.
 */
export function effectiveEdges(doc: Pick<PipelineVersion, 'nodes' | 'edges'>): Edge[] {
  if (doc.edges.length > 0) return doc.edges;
  const out: Edge[] = [];
  for (let i = 0; i + 1 < doc.nodes.length; i += 1) {
    out.push({
      id: `__implicit_${i}`,
      from: doc.nodes[i]!.id,
      to: doc.nodes[i + 1]!.id,
      on: 'success',
    });
  }
  return out;
}

/**
 * One gating pair the readiness partition actually walks, and WHERE it walks it.
 *
 * `scope` is the container whose body the pair runs inside, or `null` for the top
 * level. It is not decoration (#840): a membership move can leave both endpoints,
 * both root sets and the pair itself untouched and change only its scope — `b -> c`
 * inside a stage runs once per round of that stage, the same pair at the top level
 * runs once. A projection carrying `{from, to}` alone reports no change there.
 */
export interface RoutingFollow {
  from: string;
  to: string;
  scope: string | null;
}

/**
 * What an edge-less doc WITH containers actually runs, as a comparable value.
 *
 * Every field is read off `partitionReadiness` — the same buckets the reducer
 * reads — so this describes the walk rather than re-deriving it.
 *
 * Ordering is deterministic, which is what lets two of these be compared
 * field-wise, but it is NOT one flat document order and a surface rendering the
 * list verbatim should know it: `roots` is every top-level node in `doc.nodes`
 * order and THEN every container in `doc.containers` order (that is
 * `topIncoming`'s insertion order, which this deliberately preserves rather than
 * re-sorting). `containerRoots` follows `doc.containers`, and each `children`
 * follows that container's own `children`.
 */
export interface RoutingPartition {
  /** Top-level entities (top nodes and containers) that start at once, in parallel. */
  roots: string[];
  /** Per container, the children that start when it opens. */
  containerRoots: Array<{ containerId: string; children: string[] }>;
  /** Every gating pair the partition walks, top level and inside containers. */
  follows: RoutingFollow[];
}

/**
 * #788 — what an EDGE-LESS doc's routing actually is, for a surface to SAY.
 *
 * `chain` carries the run order in full; `partitioned` means routing is still
 * inferred but no single LINE can be claimed, and carries the partition instead
 * (see below). `null` means nothing is being inferred at all: the doc authors its
 * own edges, or has fewer than two nodes and so has no sequence to speak of.
 */
export type ImplicitRouting =
  { kind: 'chain'; order: string[] } | { kind: 'partitioned'; partition: RoutingPartition };

/**
 * The partition of an edge-less containered doc, DERIVED — never re-derived.
 *
 * Every value here comes out of `partitionReadiness`'s buckets, which is what
 * makes it safe for a surface to state: if the walk's bucketing changes, this
 * changes with it rather than going quietly stale.
 *
 * The one rule NOT taken verbatim from a bucket is "an empty incoming list means
 * this starts immediately" — `reduce.ts`'s `computeReadiness` owns that, and this
 * re-expresses it in two lines. It is a seam where drift could appear, so it is
 * named rather than left to be discovered; the anti-drift test in
 * `implicit-chain.test.ts` checks a claimed chain against the real buckets for
 * the same reason.
 *
 * Two degenerate memberships are resolved the way the walk resolves them, not
 * the way `Container.children` reads. A child DECLARED but absent from
 * `doc.nodes` (the dangling ref of #746/#425) is excluded via `endpointIds`,
 * because a surface must not claim a ghost runs — and this matters precisely
 * here, since the canvas warning fires on candidate docs that are unsavable. A
 * child claimed by two containers is attributed to `containerMembership`'s
 * first-wins owner, so it appears exactly once.
 */
function routingPartition(
  doc: Pick<PipelineVersion, 'nodes' | 'edges' | 'containers'>,
): RoutingPartition {
  const { owner } = containerMembership(doc.containers);
  const { topIncoming, childIncoming } = partitionReadiness(doc, doc.containers, owner);

  const roots: string[] = [];
  const follows: RoutingFollow[] = [];
  for (const [id, incoming] of topIncoming) {
    if (incoming.length === 0) roots.push(id);
    for (const e of incoming) follows.push({ from: e.from, to: e.to, scope: null });
  }

  const containerRoots = doc.containers.map((c) => {
    const children: string[] = [];
    // Walked over `doc.nodes`, NOT over `c.children`, and that choice does three
    // jobs at once. It makes the result INVARIANT under a reorder of `children`
    // — two docs that run the same thing must compare equal, or a pure reorder
    // reads as a routing change and the warning becomes noise. It drops a GHOST
    // child (declared but absent from `doc.nodes` — the dangling ref of
    // #746/#425) without needing a separate id-set test, and a surface must not
    // claim a ghost runs. And it makes a container id listed as a child — only
    // reachable from an imported/POSTed doc, since `validateDoc` refuses it and
    // the UI cannot author it — describable as the top-level entity the walk
    // actually treats it as, rather than as both a root and someone's child.
    // Listing each node once also subsumes the duplicate cases: first-wins
    // ownership across containers, and one container naming a child twice.
    for (const n of doc.nodes) {
      if (owner.get(n.id) !== c.id) continue;
      const incoming = childIncoming.get(n.id) ?? [];
      if (incoming.length === 0) children.push(n.id);
      for (const e of incoming) follows.push({ from: e.from, to: e.to, scope: c.id });
    }
    return { containerId: c.id, children };
  });

  return { roots, containerRoots, follows };
}

/**
 * #788 — the routing an EDGE-LESS doc gets handed, described honestly.
 *
 * Exists so an authoring surface can SHOW the synthesized chain instead of
 * leaving it inferred from an array length. Emptying a doc's edge list does not
 * merely remove routing, it replaces it — a silent topology change unless
 * something says so out loud. The operator's decision on #788 was to keep the
 * inference and surface it, so this changes NO execution semantics; it is a
 * read-only description of what the engine will do.
 *
 * The chain comes FROM `effectiveEdges` rather than from re-deriving "no edges
 * means a chain": a surface that independently reasoned about `edges.length === 0`
 * would keep confidently describing the OLD topology if the synthesis changed.
 *
 * CONTAINERS ARE NOT A DETAIL, and this is the part that is easy to get wrong.
 * `effectiveEdges` is the edge SET, not the walk — `partitionReadiness` re-buckets
 * that set and DROPS any edge straddling a container boundary (a child target has
 * no top-level bucket, #498). So for `nodes [a,b] · edges [] · containers
 * [stage{children:[b]}]`, which `validateDoc` accepts without complaint, the
 * synthesized `a->b` is discarded and `a` and the stage are BOTH roots — they run
 * in PARALLEL. Reporting `[a, b]` as a sequence there would be a surface
 * confidently stating the opposite of what runs, which is worse than the silence
 * this ticket set out to end. Hence `partitioned`: routing is still inferred and
 * still worth announcing, but the ORDER is not ours to claim.
 *
 * #840 replaced the ORIGINAL reason for withholding the detail as well ("describing
 * the container case exactly would mean re-deriving the partition here"). It would
 * have, and that was the right call while the only consumer wanted a sentence — but
 * a detail-free `partitioned` is not COMPARABLE, so the canvas's pre-edit warning
 * could not see a membership edit that changed which activities are roots, and
 * saving minted the changed routing into an immutable version with nothing said.
 * `routingPartition` therefore reads the buckets straight off `partitionReadiness`
 * rather than re-deriving anything: the seam the old comment was avoiding is the
 * one that would have been a SECOND source of truth, and this is not that.
 */
export function implicitRouting(
  doc: Pick<PipelineVersion, 'nodes' | 'edges' | 'containers'>,
): ImplicitRouting | null {
  if (doc.edges.length > 0) return null;
  const synth = effectiveEdges(doc);
  if (synth.length === 0) return null;
  if (doc.containers.length > 0) return { kind: 'partitioned', partition: routingPartition(doc) };
  return { kind: 'chain', order: [synth[0]!.from, ...synth.map((e) => e.to)] };
}

function intersect(a: Set<string>, b: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const x of a) if (b.has(x)) out.add(x);
  return out;
}

// --- back-edge reset body (SSOT shared by the reducer + validateDoc) ---------

/**
 * Node-only forward adjacency (back-edges AND container endpoints excluded).
 * SSOT for "what nodes a node forward-reaches", used to compute a back-edge's
 * reset body identically in the reducer and in `validateDoc`.
 */
export function nodeForwardAdjacency(
  doc: Pick<PipelineVersion, 'nodes' | 'edges'>,
): Map<string, string[]> {
  const idSet = new Set(doc.nodes.map((n) => n.id));
  const adj = new Map<string, string[]>();
  for (const n of doc.nodes) adj.set(n.id, []);
  for (const e of effectiveEdges(doc)) {
    if (e.back) continue;
    if (idSet.has(e.from) && idSet.has(e.to)) adj.get(e.from)!.push(e.to);
  }
  return adj;
}

/** Forward-reachable node ids from `start` (NOT including `start`). */
export function forwardDescendants(start: string, adj: Map<string, string[]>): Set<string> {
  const seen = new Set<string>();
  const stack = [...(adj.get(start) ?? [])];
  while (stack.length) {
    const cur = stack.pop() as string;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const nxt of adj.get(cur) ?? []) stack.push(nxt);
  }
  return seen;
}

/**
 * Every node's forward descendants, keyed by node id — the `descendants` input
 * `backEdgeResetBody` takes. One builder for the reducer, `validateDoc` and
 * `backEdgeDefect`, so all three hand it the same map.
 */
export function nodeDescendants(
  doc: Pick<PipelineVersion, 'nodes' | 'edges'>,
): Map<string, Set<string>> {
  const adj = nodeForwardAdjacency(doc);
  const descendants = new Map<string, Set<string>>();
  for (const n of doc.nodes) descendants.set(n.id, forwardDescendants(n.id, adj));
  return descendants;
}

/**
 * A back-edge's RESET BODY — the nodes it returns to `pending` on a bounce:
 *   - target is a container → its children.
 *   - target is a node → the nodes on forward paths target..source (inclusive).
 * SSOT: the reducer (`fireBackEdges`) and `validateDoc`'s no-progress guard both
 * read this so they can never disagree on which nodes a bounce resets.
 */
export function backEdgeResetBody(
  be: Edge,
  nodeIds: string[],
  descendants: Map<string, Set<string>>,
  containerById: Map<string, Container>,
): string[] {
  const targetContainer = containerById.get(be.to);
  if (targetContainer !== undefined) return [...targetContainer.children];
  const fromTarget = descendants.get(be.to) ?? new Set<string>();
  const body: string[] = [];
  for (const n of nodeIds) {
    const reachedByTarget = n === be.to || fromTarget.has(n);
    const reachesSource = n === be.from || (descendants.get(n)?.has(be.from) ?? false);
    if (reachedByTarget && reachesSource) body.push(n);
  }
  return body;
}

/** A single re-declaration of an already-owned container child, in document order. */
export interface ContainerChildDuplicate {
  /** the child id claimed by more than one container. */
  readonly child: string;
  /** the FIRST container that declared it — the owner that wins. */
  readonly first: string;
  /** the later container whose claim is overridden. */
  readonly container: string;
}

/** Container membership resolved to ONE owner per child, plus the claims it overrode. */
export interface ContainerMembership {
  /** child id → the FIRST container that declared it. */
  readonly owner: Map<string, string>;
  /** each re-declaration of an already-owned child, in document order. */
  readonly duplicates: readonly ContainerChildDuplicate[];
}

/**
 * #1600 C12b — whether `id` sits inside a `foreach`, at any depth (a stage in a
 * loop body included), by the owners `containerMembership` resolves. Bounded by
 * the container count, so a cyclic membership (refused elsewhere) cannot spin.
 */
function foreachOwned(id: string, containers: Container[]): boolean {
  return ownedByKind(id, containers, ['foreach']);
}

/**
 * Whether `id` sits inside a container of one of `kinds`, at any depth: C12b's
 * walk, which #1600 C5a widened to an Until (`loop`) as well.
 */
function ownedByKind(
  id: string,
  containers: Container[],
  kinds: readonly Container['kind'][],
): boolean {
  const { owner } = containerMembership(containers);
  const kindOf = new Map(containers.map((c) => [c.id, c.kind]));
  let at = owner.get(id);
  for (let hops = 0; at !== undefined && hops <= containers.length; hops += 1) {
    const kind = kindOf.get(at);
    if (kind !== undefined && kinds.includes(kind)) return true;
    at = owner.get(at);
  }
  return false;
}

/**
 * Resolve which container OWNS each child, FIRST-declared-wins, and collect the
 * later claims that resolution overrode.
 *
 * SSOT: `validateDoc` (which turns `duplicates` into "must be disjoint" errors)
 * and the reducer (which uses `owner` to classify edges and neutralizes each
 * duplicate out of every non-owning container's body, reporting it as a
 * `docDefect`) both read this — so the two can never disagree on who owns a
 * child. That disagreement was #492: the validator resolved FIRST-wins and
 * reported it, while the reducer's `childToContainer` silently took the LAST
 * owner, so a non-disjoint doc had two containers both claiming success off one
 * child execution with nothing saying the doc was ambiguous.
 *
 * Built over RAW children — a non-node id gets an owner too. Existence is a
 * SEPARATE question each caller answers itself; membership must reflect what the
 * author wrote so edge classification stays honest (the reason the reducer reads
 * membership from raw, not `#487`-filtered, children).
 */
export function containerMembership(containers: Container[]): ContainerMembership {
  const owner = new Map<string, string>();
  const duplicates: ContainerChildDuplicate[] = [];
  for (const c of containers) {
    for (const ch of c.children) {
      const prev = owner.get(ch);
      if (prev === undefined) owner.set(ch, c.id);
      else if (prev !== c.id) duplicates.push({ child: ch, first: prev, container: c.id });
      // prev === c.id (one container lists a child twice) is not a
      // cross-container duplicate — it already resolves to this container.
    }
  }
  return { owner, duplicates };
}

/**
 * Would a FORWARD edge between these two endpoints cross a container boundary?
 *
 * The encapsulation rule, as one expression: a child's forward edges must stay
 * within its container, because an outside node wired to a child's terminal would
 * run before the container exits. Exactly one endpoint being a child — or the two
 * being children of DIFFERENT containers — is the violation; two top-level
 * endpoints, and two children of the same container, are fine. A top-level node
 * wired to a CONTAINER ID is also fine: a container is not its own child, so
 * neither endpoint has an owner.
 *
 * SSOT for the U6c connect-time refusal and `validateDoc`'s own
 * `crosses a container boundary` error, which is what the #444 write gate refuses
 * a save for. Extracted so the two cannot drift into refusing different sets —
 * the anti-drift shape `closesForwardCycle` (U6b) established for the DAG rule.
 *
 * Takes the RESOLVED owner map rather than the container list, for two reasons
 * that both matter:
 *  - Ownership must be `containerMembership`'s FIRST-declared-wins resolution
 *    (#492). Re-deriving it here by scanning `children` would yield LAST-wins and
 *    silently reopen that divergence.
 *  - Both callers already hold the map. `validateDoc` builds it once for the
 *    disjointness pass and loops over every edge; the canvas hoists it into its
 *    per-graph precompute and calls this on every pointer-move of a connection
 *    drag. Taking `Container[]` would rebuild the map in both hot paths.
 *
 * BACK-EDGES ARE THE CALLER'S JOB. A back-edge may legally cross (a child may
 * back-edge to its own enclosing container), and this predicate is condition-only
 * — it says nothing about `back`. `validateDoc` skips it with `if (e.back)
 * continue`; the canvas skips it for a back-edge candidate. Unlike
 * `closesForwardCycle`, which back-edges escape BY CONSTRUCTION (they are not in
 * the forward graph at all), the exemption here has to be spelled by each caller.
 *
 * Not a DELTA, unlike the cycle rule: crossing is a property of the single
 * candidate edge, so a doc that already contains a crossing does not make the
 * next edge guilty and needs no base-state subtraction.
 */
export function crossesContainerBoundary(
  owner: ReadonlyMap<string, string>,
  from: string,
  to: string,
): boolean {
  return owner.get(from) !== owner.get(to);
}
