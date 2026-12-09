import type { z } from 'zod';
import type { ConnectionKind } from '../schemas/connection.js';
import type { DatasetKind } from '../schemas/dataset.js';
import type { Output } from '../schemas/pipeline.js';

/**
 * How an activity RUNS — the framework's central dispatch discriminant (#1 D6).
 *
 *  - `execution` — **connector-dispatched**: the driver hands it to a connector
 *    adapter over a Connection (I/O, `idempotent`, policy retry/timeout).
 *  - `control` — **engine-evaluated**: a pure reducer transition with no
 *    connector and no I/O (`if`/`switch`/`wait`/`set_variable`, spec #4). It
 *    still carries security metadata — control activities handle values too.
 *
 * NOTE the mechanism by which the REDUCER learns a node is control is NOT
 * settled by a spec and is NOT decided here: #4's A1/A2 may read this `kind`
 * (which needs the catalog injected into `createEngine`) or use a structural
 * config discriminant — the precedent being `call_pipeline`, which is already
 * engine-evaluated via `Node.call` and is not catalogued at all (A9 surfaces
 * it). This field is the contract #1 D6 mandates either way.
 */
export type ActivityKind = 'execution' | 'control';

/**
 * The authoring-palette group (#1 D6; the UI epic's U5 renders a "searchable,
 * categorized palette"). Ordered — the palette groups render in this order.
 *
 * Values are grounded in spec #4's own catalog headings ("Execution — general /
 * IO", "Execution — AI") and cover only what ships today; #4 adds `control` and
 * `data` with the first activity that needs them. Extending is free: a category
 * is code-side metadata and is never persisted in a doc, so no older export can
 * carry a value this build does not know.
 */
export const ACTIVITY_CATEGORIES = ['general', 'ai', 'control'] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

/**
 * #1477 OR29 — the property dock's per-activity TABS, as ADF draws them:
 * "General" (run policy) first, then the tabs its catalog entry declares. A node
 * OPENS on its first declared tab, where its required settings are.
 * The vocabulary is FIXED here, so a tab is spelled the same on every activity
 * that has one ("Source" on Copy and on Lookup) and a new tab is a deliberate
 * addition rather than a per-entry string. The order is the vocabulary's own.
 * `settings` follows `mapping`, ADF's Copy order (Source · Sink · Mapping ·
 * Settings), so a Lookup opens on its Source (#1600 C7a); an activity whose
 * only or first tab is Settings is unaffected. It also follows `auth`, so Web
 * reads Request · Auth · Settings as catalogue §4.6 lists them (#1600 C11a).
 * `script` follows `settings`, so Script reads Settings · Script (§4.5, C10a).
 *
 * Display-only metadata, like `description`: nothing persists it on a version,
 * so declaring or regrouping tabs never bumps `CATALOG_VERSION`.
 */
export const ACTIVITY_TAB_KEYS = [
  'source',
  'sink',
  'mapping',
  'request',
  'auth',
  'settings',
  'script',
  'model',
  'prompt',
  'tools',
  'output',
  'location',
  'content',
] as const;
export type ActivityTabKey = (typeof ACTIVITY_TAB_KEYS)[number];

/** #1477 — each tab's label. The one place a tab's title is spelled. */
export const ACTIVITY_TAB_TITLES: Readonly<Record<ActivityTabKey, string>> = {
  settings: 'Settings',
  script: 'Script',
  source: 'Source',
  sink: 'Sink',
  mapping: 'Mapping',
  request: 'Request',
  auth: 'Auth',
  model: 'Model',
  prompt: 'Prompt',
  tools: 'Tools',
  output: 'Output',
  location: 'Location',
  content: 'Content',
};

/**
 * #1477 — the bindings a node's panel can draw, each placed on exactly one tab.
 * `connection` is the single-connection picker (with its overrides); a PAIRED
 * activity has `sourceConnection` and `sinkConnection` instead. The dataset
 * slots carry their own overrides. Which of these an activity HAS follows from
 * its catalog entry alone — see `applicableBindingSlots`.
 */
export type ActivityBindingSlot =
  | 'connection'
  | 'sourceConnection'
  | 'sinkConnection'
  | 'logConnection'
  | 'sourceDataset'
  | 'sinkDataset';

export interface ActivityTab {
  readonly key: ActivityTabKey;
  /**
   * The config keys this tab shows, IN THIS ORDER — required before optional.
   * Every key of the entry's `configSchema` is on exactly one tab, and nothing
   * else is (pinned by `activity-tabs.test.ts`), so this list cannot drift from the
   * schema the way a hand-kept field list otherwise would (the U7 objection).
   */
  readonly fields: readonly string[];
  readonly bindings?: readonly ActivityBindingSlot[];
}

/**
 * #1686 — one condition under which a config field applies: the CONTROLLING
 * field's value is one of `in` (#1600 OR41 C8a: or, for a set of choices such
 * as Get metadata's field list, any ticked value is; C9a: a boolean's value is
 * `'true'` or `'false'`). #1600 OR41 C8c: or the
 * bound connection's kind is one of `connectionKind`. #1600 OR41 C3b: or the
 * controlling field holds any value (`set`), for a field that only means
 * something beside another one (Copy's Pre-copy bind values beside its script).
 * #1600 OR41 C2a: or every one of `all` holds, for a field two controls decide
 * (Files as-is *Modified from* needs Load Full AND a files source, not Inline
 * content). A rule's own list stays OR'd.
 * See `ActivityCatalogEntry.appliesWhen`.
 */
export type ActivityFieldCondition =
  | { readonly field: string; readonly in: readonly [string, ...string[]] }
  | { readonly field: string; readonly set: true }
  | { readonly connectionKind: readonly [ConnectionKind, ...ConnectionKind[]] }
  | {
      readonly all: readonly [
        ActivityFieldCondition,
        ActivityFieldCondition,
        ...ActivityFieldCondition[],
      ];
    };

/**
 * #1477 — which binding slots an entry has. One reading of the entry for the
 * catalog test, the web's tab resolver and the panel that draws them.
 */
export function applicableBindingSlots(
  entry: Pick<
    ActivityCatalogEntry,
    'connectionKinds' | 'sinkConnectionKinds' | 'logConnectionKinds' | 'datasetKinds'
  >,
): ActivityBindingSlot[] {
  const slots: ActivityBindingSlot[] = [];
  if (entry.sinkConnectionKinds !== undefined) {
    slots.push('sourceConnection', 'sinkConnection');
    // C6c-1a — the session log's connection, beside the fields it serves.
    if (entry.logConnectionKinds !== undefined) slots.push('logConnection');
  } else if (entry.connectionKinds.length > 0) slots.push('connection');
  if (entry.datasetKinds !== undefined) {
    slots.push('sourceDataset');
    if (entry.datasetKinds.sink !== undefined) slots.push('sinkDataset');
  }
  return slots;
}

/**
 * The GROUP HEADING the authoring toolbox renders for each category (U5).
 *
 * Lives here rather than web-side for the same reason `ActivityCatalogEntry.title`
 * does: the catalog already owns activity display strings, and the doc above
 * already owns the palette's group ORDER — splitting order and label across two
 * packages leaves two half-owners and lets one drift when a category is added.
 *
 * `Record<ActivityCategory, string>` is EXHAUSTIVE by construction: extending
 * `ACTIVITY_CATEGORIES` without adding a label is a compile error here, not a raw
 * `control` slug rendered as a heading at run time.
 */
export const ACTIVITY_CATEGORY_LABELS: Record<ActivityCategory, string> = {
  general: 'General',
  ai: 'AI',
  control: 'Control flow',
};

/**
 * #1573 S4 — where Microsoft Learn keeps the Azure Data Factory pages. No
 * locale segment, so Learn serves the reader's own language.
 */
export const ADF_DOCS_BASE = 'https://learn.microsoft.com/azure/data-factory/';

/** The Learn page for an ADF activity, by its page slug (`control-flow-wait-activity`). */
export function adfDocsUrl(slug: string): string {
  return `${ADF_DOCS_BASE}${slug}`;
}

/**
 * The `Node.type` of the `llm_call` execution activity (#2 L-series). A named
 * constant, not a magic string, because — like the control types below — it is a
 * TYPED identifier read structurally in agreeing places: the catalog entry
 * (`registry.ts`), the L4a save-time structured-output rule (`validateDoc`), and
 * the L4a lowering pass (`catalog/lower.ts`) that derives a structured node's
 * `config.outputs` from its `outputSchema`. A rename must reach all of them, so
 * the string lives once. (Pre-L4a it was an incidental literal in `registry.ts`
 * only; L4a's second and third readers are what make the SSOT constant earn its
 * keep.)
 */
export const LLM_CALL_ACTIVITY_TYPE = 'llm_call';

/**
 * The `http_request` activity type. Named once for the same reason as the
 * constants around it: the registry declares it and the starter templates
 * (#1413, `web/…/starterTemplates.ts`) author it.
 */
export const HTTP_REQUEST_ACTIVITY_TYPE = 'http_request';

/**
 * OR9 — the `node.output` an `http_request` emits when the response headers
 * arrive, before its body is read: `{ status, elapsedMs }` ({@link HttpResponseProgress}).
 * The Logs tab shows it while a slow body is still downloading.
 */
export const HTTP_RESPONSE_OUTPUT = 'response';

/** The value of one {@link HTTP_RESPONSE_OUTPUT} line. */
export interface HttpResponseProgress {
  readonly status: number;
  /** From the request being sent to the response headers arriving. */
  readonly elapsedMs: number;
}

/**
 * OR9 — the `node.output` the executor emits after each metered model response
 * that reported a token count: the attempt's running totals so far
 * ({@link LlmTokenProgress}). A tool loop or a structured repair makes several
 * responses, so the Logs tab shows the tokens climbing as it runs.
 */
export const LLM_TOKENS_OUTPUT = 'tokens';

/** The value of one {@link LLM_TOKENS_OUTPUT} line: totals for the attempt so far. */
export interface LlmTokenProgress {
  readonly responses: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** #1600 OR41 C11a — the `web` activity type (catalogue §4.6), which `http_request` lowers to. */
export const WEB_ACTIVITY_TYPE = 'web';

/** #1600 OR41 C10a — the `script` activity type (catalogue §4.5): SQL blocks run in order. */
export const SCRIPT_ACTIVITY_TYPE = 'script';

/**
 * The `Node.type` of the `agent_task` execution activity (the agent-CLI
 * subprocess). A named constant, not a magic string, because it now has more than
 * one reader that must agree: this catalog entry AND the `agent_cli` connector
 * adapter, which — since #2 L14b — serves BOTH `agent_task` and `llm_call` and
 * dispatches on `ctx.activityType`. A rename must reach both, so the string lives
 * once (the SSOT that `LLM_CALL_ACTIVITY_TYPE` above already earns).
 */
export const AGENT_TASK_ACTIVITY_TYPE = 'agent_task';

/**
 * The `Node.type` of the `if` control activity (#4 A1). A named constant, not a
 * magic string, because it is a TYPED identifier read structurally in THREE
 * places that must agree: the reducer's control-dispatch discriminant
 * (`reduce.ts` — how the engine learns a node is `if`, the `call_pipeline`/
 * `Node.call` precedent the D6 note sanctions), the save-time branch/condition
 * rule (`validateDoc`), and this catalog entry. A rename must reach all three,
 * so the string lives once.
 */
export const IF_ACTIVITY_TYPE = 'if';

/**
 * The two business branch labels an `if` emits (#4 A1). Typed identifiers, not
 * magic strings: the reducer STAMPS one of these onto `condition.evaluated`
 * (`out ? IF_BRANCH_TRUE : IF_BRANCH_FALSE`), `validateDoc`'s declared-branch
 * rule accepts EXACTLY these on an `if`'s outgoing branch edges, and an author's
 * `BranchEdge.branch` must equal one — three sites that must agree on the exact
 * string, so it lives once.
 */
export const IF_BRANCH_TRUE = 'true';
export const IF_BRANCH_FALSE = 'false';

/**
 * The `Node.type`s of the two variable-writing control activities (#844, spec
 * V-D4). Read structurally by the determinism guard (`variable-guard.ts`, V4)
 * before their catalog entries exist (V5), and by those entries and the
 * reducer's write path once they do — one string, every site.
 */
export const SET_VARIABLE_ACTIVITY_TYPE = 'set_variable';
export const APPEND_VARIABLE_ACTIVITY_TYPE = 'append_variable';

/**
 * #1600 OR41 C12a — Set variable's Operation (catalogue §4.7): ADF's Set
 * variable and Append variable as one activity. An absent `operation` is Set,
 * so every `set_variable` saved before C12a keeps its meaning. `append_variable`
 * is retired from the palette and lowered to Operation Append (`retired.ts`).
 * C12b adds *Pipeline return value* (`return`), which writes no variable: see
 * `isReturnValueNode`.
 */
export const SET_VARIABLE_OPERATIONS = ['set', 'append', 'return'] as const;
export type SetVariableOperation = (typeof SET_VARIABLE_OPERATIONS)[number];

/**
 * #1600 OR41 C12b (catalogue §4.7) — the one output a *Pipeline return value*
 * node produces, and the name the calling pipeline reads it by:
 * `${nodes.<call>.output.pipelineReturnValue.<key>}` (ADF's
 * `activity('…').output.pipelineReturnValue.<key>`). Reserved in a child's
 * projection: only a return-value node contributes it (`projectChildRunOutputs`).
 */
export const PIPELINE_RETURN_VALUE_OUTPUT = 'pipelineReturnValue';

/**
 * #1600 C12b — the type of one return value row. ADF's String · Int · Float ·
 * Boolean · Array · Object · Null, with Int and Float as one `number` (studio's
 * number type) and ADF's *Expression* dropped: every row takes a `${}` already.
 */
export const RETURN_VALUE_TYPES = [
  'string',
  'number',
  'boolean',
  'array',
  'object',
  'null',
] as const;
export type ReturnValueType = (typeof RETURN_VALUE_TYPES)[number];

/**
 * What a variable-writing node does: `set`, `append` or `return`, or `undefined` for a
 * node that is not a writer or a `set_variable` whose `operation` is not one
 * of `SET_VARIABLE_OPERATIONS` (the save gate refuses it, the run ends
 * `invalid_event`). Whether a node IS a writer is the type alone
 * (`isVariableWriterType`), so a bad operation is still checked as one.
 */
export function variableWriteOp(node: {
  type: string;
  config: Readonly<Record<string, unknown>>;
}): SetVariableOperation | undefined {
  if (node.type === APPEND_VARIABLE_ACTIVITY_TYPE) return 'append';
  if (node.type !== SET_VARIABLE_ACTIVITY_TYPE) return undefined;
  const op = Object.hasOwn(node.config, 'operation') ? node.config['operation'] : undefined;
  if (op === undefined) return 'set';
  return SET_VARIABLE_OPERATIONS.find((o) => o === op);
}

/** A `set_variable`/`append_variable` node type: the variable writers. */
export function isVariableWriterType(type: string): boolean {
  return type === SET_VARIABLE_ACTIVITY_TYPE || type === APPEND_VARIABLE_ACTIVITY_TYPE;
}

/**
 * #1600 C12b — a Set variable whose Operation is *Pipeline return value*. It
 * writes no variable: it succeeds like a `filter`, with the one output
 * `pipelineReturnValue`, so the determinism guard does not count it as a writer
 * (its reads are still counted) and no `variable.*` event is ever recorded for it.
 */
export function isReturnValueNode(node: {
  type: string;
  config: Readonly<Record<string, unknown>>;
}): boolean {
  return node.type === SET_VARIABLE_ACTIVITY_TYPE && variableWriteOp(node) === 'return';
}

/**
 * The `Node.type` of the `switch` control activity (#4 A2). Same constant-SSOT
 * rationale as `IF_ACTIVITY_TYPE`: a typed identifier read STRUCTURALLY in the
 * same three sites that must agree — the reducer's control-dispatch discriminant
 * (`reduce.ts`, the `if`/`call_pipeline` precedent), the save-time branch/`on`
 * rule (`validateDoc`), and this catalog entry.
 */
export const SWITCH_ACTIVITY_TYPE = 'switch';

/**
 * The fallthrough branch a `switch` routes to when its `on` value matches NO
 * declared case (#4 A2). A typed identifier, not a magic string: the reducer
 * STAMPS it onto `switch.evaluated` when no case matches, `validateDoc`'s
 * declared-branch rule accepts it on a `switch`'s outgoing branch edges
 * (alongside the configured case labels), and it is refused as a case label
 * (a case named `'default'` would collide with the fallthrough) — three sites
 * that must agree on the exact string, so it lives once.
 */
export const SWITCH_DEFAULT_BRANCH = 'default';

/**
 * The `Node.type` of the `fail` control activity (#4 A7). Same constant-SSOT
 * rationale as `IF_ACTIVITY_TYPE`/`SWITCH_ACTIVITY_TYPE`: a typed identifier read
 * STRUCTURALLY in the sites that must agree — the reducer's control-dispatch
 * discriminant (`reduce.ts`, the `if`/`switch`/`call_pipeline` precedent), the
 * save-time config rule (`validateDoc`'s `validateFailConfig`), and this catalog
 * entry. Unlike `if`/`switch`, a `fail` produces a FAILURE (`node.failed`), not a
 * branch — so it declares NO branch labels (a branch edge off a `fail` is
 * correctly invalid) and has NO outputs.
 */
export const FAIL_ACTIVITY_TYPE = 'fail';

/**
 * The `Node.type` of the `filter` control activity (#4 A8). Same constant-SSOT
 * rationale as the other control types: a typed identifier read STRUCTURALLY by
 * the reducer's control-dispatch discriminant (`reduce.ts`), the save-time config
 * rule (`validateDoc`'s `validateFilterConfig` + `validateRefs`' composed-expr
 * scan), and this catalog entry. Unlike `if`/`switch` (a branch) and `fail` (a
 * failure), a `filter` produces a normal SUCCESS with an OUTPUT — the input array
 * filtered by a whole-value `${}` predicate — so it declares a `result` output and
 * NO branch labels (a branch edge off a `filter` is correctly invalid).
 */
export const FILTER_ACTIVITY_TYPE = 'filter';

/**
 * The one output a `filter` produces: its input array, filtered. Named once
 * because the reducer WRITES it, the catalog DECLARES it, and the expression
 * picker (#1420) READS it to follow a filtered array back to its source.
 */
export const FILTER_RESULT_OUTPUT = 'result';

/**
 * The `Node.type` of the `wait` control activity (#4 A6). Same constant-SSOT
 * rationale as the other control types: a typed identifier read STRUCTURALLY by
 * the reducer's control-dispatch discriminant (`reduce.ts`), the save-time config
 * rule (`validateDoc`'s `validateWaitConfig`), and this catalog entry. UNLIKE the
 * synchronous control activities (`if`/`switch`/`fail`/`filter`), a `wait` is
 * DURABLE — it parks the node `wait_pending` on S1's alarm (A5) until a `timer.due`
 * fires, then SUCCEEDS with no output. It is the first control activity that both
 * routes structurally AND consumes the durable-alarm machinery.
 */
export const WAIT_ACTIVITY_TYPE = 'wait';

/**
 * The `Node.type` of the `webhook` external-wait control activity (#4 A13). Read
 * STRUCTURALLY by the reducer's control-dispatch discriminant (`reduce.ts`), the
 * save-time config rule (`validateDoc`'s `validateWebhookConfig`), and this catalog
 * entry — the same constant-SSOT rationale as `wait`.
 *
 * The DURABLE twin of `wait`, but a DIFFERENT suspend/resume source: where a `wait`
 * parks `wait_pending` on S1's alarm and resumes when a `timer.due` fires, a
 * `webhook` parks `external_wait_pending` until an inbound, correlated + authed +
 * replay-protected HTTP callback appends `externalWait.completed` (or a timeout
 * alarm appends `externalWait.expired`, folding the node to `failure` so its
 * `failure` edge is the timeout/default path).
 *
 * #4 A16 (inbound half, LANDED) — the callback body is now a TYPED output: it is
 * validated at the HTTP boundary (`checkInboundOutputs`) against the webhook's
 * declared generic-F13 `config.outputs` contract, and the declared-key-filtered
 * payload rides `externalWait.completed.outputs` so `${nodes.w.output.decision}`
 * type-checks and resolves downstream. A webhook that declares no outputs still
 * succeeds with `{}` (the A13 empty-outputs behaviour). Outbound callback
 * registration is deliberately a DIFFERENT activity: the `web` EXECUTION activity
 * with `waitForCallback` dispatches through an `http` connection, injects its
 * derived `callBackUri` (including the opaque correlation token) into the outgoing
 * JSON body, then parks for the callback. Keeping that connector I/O out of this
 * `kind:'control'` activity preserves the no-connector-I/O invariant. Its config rides
 * `Node.config` (a `${}` `timeoutSeconds` + optional `outputs`), NOT `Node.call`,
 * so it is NOT a structural-call and is generically authorable (no palette
 * exclusion).
 */
export const WEBHOOK_ACTIVITY_TYPE = 'webhook';

/**
 * The `Node.type` of the `execute_pipeline` control activity (#4 A9). UNLIKE
 * every other catalogued type, `execute_pipeline` is NOT a new mechanism — it
 * SURFACES the pre-existing structural `call_pipeline` (P2c): the reducer routes
 * a call node by the presence of `Node.call` (`reduce.ts`), never by this type
 * string, so an older build (which lacks this catalog entry) still routes an
 * `{type:'execute_pipeline', call}` node IDENTICALLY. That is why cataloguing it
 * does NOT bump `CATALOG_VERSION` (see `schemas/version.ts`) — it is the sole
 * exception to the "a new TYPE bumps" rule the other control types obey.
 *
 * A first-class TYPE gains it: a catalog entry (palette metadata + the
 * executor's `CONTROL_NOT_DISPATCHABLE` guard for a mis-authored call-less node)
 * and a save-time rule (`validateDoc`: an `execute_pipeline` MUST carry a
 * `Node.call`). Its settings live in `Node.call`, NOT `Node.config` — the
 * `isStructuralCallActivity` exception the generic palette/inspector excludes
 * (call-node authoring is #425).
 */
export const EXECUTE_PIPELINE_ACTIVITY_TYPE = 'execute_pipeline';

/**
 * The `Node.type`s of the `file_read` / `file_write` EXECUTION activities (#4
 * A11) — the first non-http/LLM connector (`fs`). Named constants, not magic
 * strings, because they are TYPED identifiers read in two agreeing places: the
 * catalog entries here, and the server `fs` adapter's dispatch branch
 * (`connectors/fs.ts`) — the `fs` connector is the FIRST to serve MORE THAN ONE
 * activity type through ONE adapter (the registry is keyed by connection KIND,
 * so the adapter must select the operation by `ctx.activityType`). A rename must
 * reach both sites, so each string lives once. UNLIKE the control types above,
 * these are `kind:'execution'` (connector-dispatched I/O), so cataloguing them
 * bumps `CATALOG_VERSION` (an older build lacks the type AND the `fs` connection
 * kind — it would fail `UNKNOWN_ACTIVITY`).
 */
export const FILE_READ_ACTIVITY_TYPE = 'file_read';
export const FILE_WRITE_ACTIVITY_TYPE = 'file_write';

/**
 * The `Node.type`s of the four remaining file EXECUTION activities (#4 A12) —
 * `file_copy` / `file_move` / `file_delete` / `file_list`. Same `fs` connector as
 * the A11 read/write pair, dispatched by `ctx.activityType` through the ONE
 * adapter (`connectors/fs.ts`), so — like `FILE_{READ,WRITE}_ACTIVITY_TYPE` —
 * each string is a TYPED identifier read in two agreeing places (catalog entry +
 * adapter branch) and lives once. All four are `kind:'execution'` runnable TYPES
 * routed BY TYPE at the executor (an older build lacks the entry → `UNKNOWN_
 * ACTIVITY`), so cataloguing them bumps `CATALOG_VERSION` (the A11 rule again).
 */
export const FILE_COPY_ACTIVITY_TYPE = 'file_copy';
export const FILE_MOVE_ACTIVITY_TYPE = 'file_move';
export const FILE_DELETE_ACTIVITY_TYPE = 'file_delete';
export const FILE_LIST_ACTIVITY_TYPE = 'file_list';

/**
 * #1600 OR41 C8a — Get metadata (catalogue §4.3). A new runnable type, read by
 * its catalog entry and the `fs` adapter's dispatch arm, so it lives once here.
 * `file_list` is lowered to it (C8b, §8).
 */
export const GET_METADATA_ACTIVITY_TYPE = 'get_metadata';

/**
 * #1600 OR41 C9a — Delete (catalogue §4.4). A new runnable type, read by its
 * catalog entry and the `fs` adapter's dispatch arm. `file_delete` is lowered to
 * it (C9b, §8).
 */
export const DELETE_ACTIVITY_TYPE = 'delete';

/**
 * #996 M5 — the `copy` activity's `Node.type` (#1134 slice 4b).
 *
 * The identifier lands here, beside the `fs` ones and for the same reason: it is
 * read in two agreeing places (the catalog entry and the adapter branch that
 * dispatches on `ctx.activityType`), so it lives once.
 *
 * It is deliberately AHEAD of its catalog entry. Slice 4b builds the run path;
 * the entry ships in 4c together with the canvas pickers for `connectionIds` and
 * `datasetIds`, because the toolbox makes every catalog entry draggable
 * (`web/.../activityGroups.ts`) and no picker for either pair exists yet — an
 * entry landing alone would put a `copy` node on the canvas that an operator can
 * drop and cannot bind. That is the same hazard slice 4a refused when it kept
 * the entry out ("a user-visible activity that always fails at dispatch"), and
 * it is why a constant with no entry is the honest intermediate state rather
 * than an oversight. Until the entry exists the executor refuses a `copy` node
 * before dispatch, so nothing here is reachable.
 */
export const COPY_ACTIVITY_TYPE = 'copy';

/**
 * #1600 OR41 C1a — Copy in **Files as-is** mode (activity catalogue §4.1): the
 * second type under the ONE Copy palette item. The dock's *Copy* toggle
 * switches a node between `copy` (rows) and this; the palette offers only
 * `copy` (`inPalette: false` on this entry). See `copy-files-config.ts` for
 * why it is a type rather than a mode field.
 */
export const COPY_FILES_ACTIVITY_TYPE = 'copy_files';

/** The two types the one Copy palette item stands for, rows first (the toggle's order). */
export const COPY_TYPES = [COPY_ACTIVITY_TYPE, COPY_FILES_ACTIVITY_TYPE] as const;

/**
 * #996 M12 slice 2 (#1221) — the `lookup` activity `type`, the SOURCE-ONLY half
 * of the data-movement set (spec §5's `lookup` ruling).
 *
 * `lookup` reads ONE dataset and materialises a BOUNDED set of rows into the
 * node's declared outputs. It is the one activity whose rows become DURABLE:
 * §5's rule that "rows never enter `run_events`" is a statement about `copy`,
 * and `lookup` is the deliberate exception — which is why §5 gives it a
 * CONCRETE bound (`LOOKUP_ROW_CAP` in `catalog/lookup-config.ts`, `LOOKUP_BYTE_CAP` in
 * `server/limits.ts`)
 * rather than a "bounded" one, and why the truncation has to be VISIBLE in both
 * the outputs and the run log.
 *
 * Unlike {@link COPY_ACTIVITY_TYPE} this constant is NOT ahead of its catalog
 * entry: the entry ships in the same slice, together with the authoring half
 * (`canvasStore.setNodeBindingEnd`'s completeness predicate, which until this
 * slice committed a dataset binding only as a WHOLE pair and would have left a
 * source-only node permanently half-bound). M12 slice 1 (#1220) is what made
 * the source-only SHAPE legal; this is the first entry that produces it.
 */
export const LOOKUP_ACTIVITY_TYPE = 'lookup';

/**
 * #1600 OR41 C7b — the two types the one Lookup palette item stands for, rows
 * first (the *Read as* select's order). *Whole file as text* IS `file_read`:
 * its shape (an `fs` connection and a `path`, giving `content` and `path`) is
 * already that mode, so a new type would be a second dispatch arm doing the
 * same read. `copy_files` needed a new type only because its config differs
 * from `file_copy`'s. So `file_read` is a mode, not a retired type, and it has
 * no entry in `RETIRED_LOWERINGS`.
 */
export const LOOKUP_TYPES = [LOOKUP_ACTIVITY_TYPE, FILE_READ_ACTIVITY_TYPE] as const;

/**
 * #1600 OR41 C7b — every palette item that stands for more than one type, each
 * listed in its mode select's order. A node switches type only within its own
 * group (`canvasStore.setActivityMode`), and the dock draws the select for a
 * node whose type is in one.
 */
export const ACTIVITY_MODE_GROUPS: readonly (readonly string[])[] = [COPY_TYPES, LOOKUP_TYPES];

/** The mode group `type` belongs to, or `undefined` when it has one mode. */
export function activityModeGroup(type: string): readonly string[] | undefined {
  return ACTIVITY_MODE_GROUPS.find((group) => group.includes(type));
}

/**
 * P3 — the ACTIVITY CATALOG entry: the static, pure metadata for one activity
 * `type` (the `type` on a pipeline `Node`). Lives in `shared` (no I/O) so the
 * SAME entry drives:
 *  - the executor's dispatch decision — `idempotent` becomes the PERSISTED
 *    `node.dispatched.idempotent` flag the boot reconciler reads (never
 *    recomputed), and `connectionKinds` gates which Connection a node may bind;
 *  - the web authoring UI (P5) — `title`, `configSchema`, `outputs` describe
 *    the node's settings form and the outputs it can produce.
 *
 * `outputs` here is CANONICAL METADATA (what this activity type produces), NOT
 * the run-time SSOT for a specific node's stored outputs — that remains the
 * node's own `config.outputs` (see `engine/outputs.ts`), which the reducer
 * stores/validates and static `validateRefs` name-checks. The catalog `outputs`
 * is the template the UI seeds a node's `config.outputs` from.
 */
export interface ActivityCatalogEntry {
  /** The `Node.type` this entry describes (unique key in the catalog). */
  type: string;
  /** Human label for the authoring UI. */
  title: string;
  /**
   * #1413 OR22 — one sentence saying what the activity DOES, for an operator
   * meeting it for the first time: the palette shows it on hover, the property
   * panel under the node's name. Display-only metadata — nothing persists it on
   * a pipeline version, so it never bumps `CATALOG_VERSION`.
   */
  description: string;
  /**
   * #1573 S4 — the Microsoft Learn page for this activity's Azure Data Factory
   * counterpart (`adfDocsUrl`), linked from the panel's `?`. `null` declares a
   * studio-only activity with no ADF page. Optional only so test fixtures need
   * not name it: `docs-url.test.ts` holds every catalog entry to a declaration.
   * Where studio's property set differs from ADF's, the activity catalogue spec
   * (`studio/docs/2026-10-08-activity-catalogue.md` §4) says so. Display-only,
   * like `description`.
   */
  docsUrl?: string | null;
  /**
   * Connector-dispatched vs engine-evaluated. See `ActivityKind` — the field
   * #1 D6 makes the framework's SSOT for which dispatch path an activity takes,
   * so no consumer has to infer it from a proxy like "declares no connection".
   */
  kind: ActivityKind;
  /** Authoring-palette group (U5). See `ACTIVITY_CATEGORIES`. */
  category: ActivityCategory;
  /**
   * #1600 OR41 C1a — `false` keeps the type out of the toolbox. It is still a
   * full catalog type that saves, validates and runs; it is reached from
   * another item instead (`copy_files` through Copy's *Copy* toggle), or it is
   * retired and a stored node opens as its replacement (`file_copy` and
   * `file_move`, #1600 C1b, `retired.ts`). Absent means it is offered.
   */
  inPalette?: false;
  /**
   * Whether re-running this activity is SAFE after a crash (no double side
   * effect). Persisted verbatim into `node.dispatched.idempotent`; the boot
   * reconciler resumes an idempotent in-flight node and FREEZES a
   * non-idempotent one. MUST be a static constant per type — the crash-safety
   * invariant depends on it never varying at run time. Fail-safe default is
   * `false` (unknown safety ⇒ treat as unsafe).
   */
  idempotent: boolean;
  /**
   * The Connection kinds this activity can bind. `[]` means it needs NO
   * connection (a self-contained activity). A non-empty list REQUIRES the node
   * to carry a connection binding whose Connection's `kind` is in the list — the
   * executor fails the node loudly otherwise.
   *
   * For a SINGLE-connection activity (every entry today) that binding is
   * `Node.connectionId`. For a PAIRED activity (`sinkConnectionKinds` below)
   * this list is the SOURCE end's allowlist and the binding is
   * `Node.connectionIds.source`.
   */
  connectionKinds: ConnectionKind[];
  /**
   * M1 (#1104, data-movement spec §1) — the SINK end's kind allowlist, and the
   * declaration that makes this activity PAIRED. A `copy` is heterogeneous by
   * definition (it reads one store and writes another), so the executor must be
   * TOLD which activities bind two connections rather than infer it from the
   * node — a node's shape is operator input, and inferring a contract from it
   * would let a stray `connectionIds` change how an activity dispatches.
   *
   * `undefined` ⇒ NOT paired: the node binds one connection via
   * `Node.connectionId`, and `Node.connectionIds` is inert (never read by the
   * executor or the readiness gate — the same posture as a stray `connectionId`
   * on a connection-less activity, which is refused at DISPATCH, not save).
   *
   * A DECLARED list must be NON-EMPTY, and a paired entry must also declare a
   * non-empty `connectionKinds`. `[]` is not "no sink" (that is `undefined`) —
   * it would mean "paired, but no kind is ever valid", i.e. an entry every
   * dispatch refuses with `CONNECTION_KIND_INVALID`. The polarity is deliberately
   * NOT the same as `connectionKinds: []` (= needs no connection), because
   * absence already carries that meaning here. Pinned by the registry test.
   *
   * NO entry declares this at M1 — `copy` (M5) is the first, and owes the
   * `CATALOG_VERSION` bump for POPULATING it (see `schemas/version.ts`).
   */
  sinkConnectionKinds?: ConnectionKind[];
  /**
   * #1600 OR41 C6c-1a — the kinds the session log's own connection
   * (`Node.connectionIds.log`) may be, and the declaration that the activity has
   * one. Only a PAIRED entry may declare it (pinned by the registry test), and a
   * declared list is non-empty, as `sinkConnectionKinds` is. `undefined` ⇒ a
   * `connectionIds.log` is inert, and is refused at save.
   */
  logConnectionKinds?: ConnectionKind[];
  /**
   * M5 slice 4a (#1130, data-movement spec §3.1) — the DATASET kinds this
   * activity accepts per side, and the declaration that makes it DATASET-BOUND.
   *
   * The posture is `sinkConnectionKinds`' above, for the same stated reason: the
   * executor must be TOLD which activities address a dataset rather than infer
   * it from the node, because a node's shape is operator input and inferring a
   * contract from it would let a stray `datasetIds` change how an activity
   * dispatches. ABSENT ⇒ not dataset-bound, and `Node.datasetIds` stays inert at
   * dispatch (never read by the executor) exactly as it has been since M3.
   *
   * `sink` is OPTIONAL and that is load-bearing, not laxity: M12's `lookup`
   * reads a SOURCE only, and both `schemas/pipeline.ts` (`datasetIds`) and
   * `engine/params.ts` already say so in as many words. A required `sink` here
   * would have to be widened by the very ticket those notes anticipate. The
   * invariants the registry test pins are therefore:
   *   - a DECLARED list is non-empty (`[]` is not "no datasets" — absence is —
   *     it would mean "dataset-bound, but no kind is ever valid", i.e. an entry
   *     every dispatch refuses with `DATASET_KIND_INVALID`);
   *   - `datasetKinds.sink` declared ⇒ `sinkConnectionKinds` declared, because a
   *     sink dataset with no sink CONNECTION names a store that does not exist.
   *
   * This is an ACTIVITY allowlist and is NOT `IMPLEMENTED_DATASET_KINDS`
   * (`catalog/dataset-config.ts`), which says whether a READER/WRITER exists for
   * a kind at all. The two answer different questions and both apply: `copy` may
   * accept `delimited` before M7 builds the CSV reader, and the reader's absence
   * is the reader's refusal to make, not the catalog's.
   *
   * NO entry declares this at slice 4a — `copy` (slice 4b) is the first, and
   * owes the `CATALOG_VERSION` bump for POPULATING it (see `schemas/version.ts`).
   */
  datasetKinds?: {
    source: DatasetKind[];
    sink?: DatasetKind[];
    /**
     * #1600 OR41 C8c — the connection kinds on which the source dataset is
     * OPTIONAL: a node bound to one of them, with neither a saved nor an inline
     * dataset, dispatches with no `ctx.datasets` instead of failing
     * `DATASET_MISSING`. Get metadata reads a file system path without one and a
     * table only through one. A node that does bind a dataset is resolved and
     * checked as on any other kind. Absent means required everywhere.
     */
    optionalOn?: readonly ConnectionKind[];
  };
  /**
   * #1477 OR29 — the property dock's tabs after "General", in order. Required on
   * every entry the generic panel renders; a structural call (`execute_pipeline`)
   * is authored by its own panel and declares none. See `ActivityTab`.
   */
  tabs?: readonly [ActivityTab, ...ActivityTab[]];
  /**
   * #1686 — when a field applies, for the dock to leave out one that cannot
   * (catalogue spec §4.1: Files as-is "shows" the options that apply). A field
   * listed here applies when ANY of its conditions holds; an unlisted field
   * always applies.
   *
   * A VIEW rule, never a validation rule: the schema's own cross-field checks
   * still refuse a field set where it cannot apply, and the dock still draws a
   * field that holds a value (UI STANDARD rule 3), so nothing in the JSON becomes
   * unreachable from the form. Display-only like `tabs`, so declaring it never
   * bumps `CATALOG_VERSION`; `activity-tabs.test.ts` pins it to the schema.
   */
  appliesWhen?: Readonly<
    Record<string, readonly [ActivityFieldCondition, ...ActivityFieldCondition[]]>
  >;
  /**
   * #1600 OR41 C8c — the choices of an enum or enum-set field that each
   * connection kind can answer (Get metadata's field list: a path's fields on
   * `fs`, a table's on a database; C8d-2b its Wait until, no size on a table).
   * The editor offers only the bound kind's, plus any already ticked, and
   * every choice while the kind is unknown. Display-only like
   * `appliesWhen`; the adapters refuse the rest at dispatch.
   */
  fieldOptionsByConnectionKind?: Readonly<
    Record<string, Readonly<Partial<Record<ConnectionKind, readonly string[]>>>>
  >;
  /** Canonical outputs (UI/metadata). See the class doc — not the runtime SSOT. */
  outputs: Output[];
  /**
   * #1600 OR41 C7a — earlier catalog defaults of `outputs`. A node saves its
   * contract into `config.outputs` and keeps it, so a node saved before outputs
   * were added still declares the old set, and the new names are dropped from
   * its run. The editor re-seeds a node whose `config.outputs` is EXACTLY one of
   * these with today's `outputs` when it loads (`refreshFormerOutputs`), and the
   * next Save writes it. A contract that matches none is left alone. Authoring
   * only, like `tabs`.
   */
  formerOutputs?: readonly (readonly Output[])[];
  /**
   * #1600 OR41 C7d — the outputs, in order, whose first logged count fills the
   * Monitor activity-runs table's Rows read column. Absent means `rowsRead`
   * (Copy's name). Each is a declared `number` output (`registry.test.ts`).
   * Display only, like `tabs`, so declaring it never bumps `CATALOG_VERSION`.
   */
  rowsReadOutputs?: readonly [string, ...string[]];
  /**
   * #1600 OR41 C7a — config written into a NEW node when the canvas adds it:
   * ADF's new-node default where it differs from the schema's own default,
   * which stays today's behaviour for stored nodes (catalogue §8). In the doc,
   * so the JSON shows it; never applied at run time. Must parse against
   * `configSchema` (`registry.test.ts`).
   */
  newNodeConfig?: Readonly<Record<string, unknown>>;
  /**
   * #1420 — the known fields of each ELEMENT of an array output, keyed by output
   * name: what the expression picker offers as `${item.<field>}` inside a foreach
   * over that output. UI metadata only. It never reaches typing, which keeps a
   * foreach element run-time-typed (E4: `${item}` infers `any`), so a field
   * missing here is a missed offer and never a refusal.
   */
  outputElements?: Readonly<Record<string, readonly Output[]>>;
  /** Zod schema for this activity's non-secret config settings blob. */
  configSchema: z.ZodType;
  /**
   * #1480 — the schema the adapter parses the node's prepared input with at
   * dispatch, and therefore the one the save gate checks a literal config
   * against (`engine/activity-config-check.ts`): the SAME instance on both
   * sides, so save and dispatch cannot disagree. Often the same object as
   * `configSchema`; it differs where the palette's copy carries authoring-only
   * presentation (`copy`'s authored mapping expression). Absent for control
   * activities, which `validateDoc` checks by hand, and for an activity with no
   * config to parse (`lookup`).
   */
  dispatchConfigSchema?: z.ZodType;
  /**
   * Config field NAMES at which a `{ "$secret": "<name>" }` marker is permitted
   * — a secret SINK (item 7 / S2, #1 F15). A marker is allowed only within the
   * subtree of a declared sink field (its first `config` path segment must be
   * one of these); `validateRefs` refuses a marker anywhere else. `undefined` =
   * no sinks (every activity today, fail-CLOSED: no stored version can hold a
   * marker until a consumer — `http_request`, S4 — declares one).
   */
  secretSinkFields?: readonly string[];
  // D6's remaining fields (`inputs`, `supportsPolicy`, `retryableFailureKinds`,
  // `timeoutScope`, `errorMap`, `secureOutputFields`, `supportsCancel`) are
  // deliberately NOT declared yet: each is sequencing behind a named owner
  // (F2a/F2b/F3/F4/F9b-d — `secretSinkFields` above is F15's input sink, now
  // declared; F4's `secureOutputFields` output/redaction slot is still pending),
  // not an open question. Spec #1's F9a block under D6 is the SSOT for why — it
  // is not restated here, so the ticket that fills a field prunes ONE list, not
  // two.
}

/**
 * The activity catalog: a read-only registry keyed by activity `type`.
 *
 * NB adding a new activity TYPE (as #4 does) needs a `CATALOG_VERSION` bump
 * (`schemas/version.ts`) so an older build refuses a doc it cannot run; adding
 * metadata FIELDS to existing entries — as F9a does — does not, since no export
 * carries them. The load-bearing test is "does an EXPORT now carry an artifact
 * an older build would mis-run": F9a's fields (`false`/`[]` defaults) do not, so
 * no bump; but S4 POPULATING `secretSinkFields: ['secretHeaders']` on
 * `http_request` opens a sink an author can mark, so an export can now carry a
 * `{$secret}` marker only a sink-declaring catalog resolves — an older build
 * would drop the secret header silently. That DID bump `CATALOG_VERSION` (1→2),
 * the escape clause of this rule firing, not a violation of it.
 */
export type ActivityCatalog = ReadonlyMap<string, ActivityCatalogEntry>;

/**
 * The spec's noun for a catalog entry (#1 D6 "ActivityDefinition"). The entry
 * IS the definition — this alias exists so a ticket reading D6 can use the
 * spec's name without a rename churning every consumer.
 */
export type ActivityDefinition = ActivityCatalogEntry;
