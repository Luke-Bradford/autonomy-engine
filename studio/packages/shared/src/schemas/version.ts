/**
 * Version stamps embedded in every exported config object's JSON (per the
 * target architecture: "Every config object exports as version-stamped
 * JSON — a pipeline authored on an older activity-catalog still loads").
 *
 * `CATALOG_VERSION` — the Activity Catalog version a `PipelineVersion`'s
 * `nodes[]` were authored against (see `pipeline.ts`). `SCHEMA_VERSION` — the
 * shape of these Zod schemas themselves. Both start at 1; bump (and add an
 * upgrade path) when either changes in a way that breaks an older export.
 */
// 2 (item 7 / S4): `http_request` now declares a `secretHeaders` secret SINK, so
// an authored/exported version can carry a `{$secret}` marker that only a
// sink-declaring catalog resolves. A pre-S4 build lacks the sink and would drop
// the secret header SILENTLY at dispatch; stamping 2 makes it refuse the import
// (`portability/envelope.ts`) instead — fail-safe on secrets. See catalog/types.ts.
// 3 (#4 A1): the `if` control activity is a NEW catalog TYPE. A pre-A1 build does
// not route `if` — it treats an `if`'s branch edges as inert and SILENTLY strands
// everything downstream — so a doc using `if` must refuse to import there.
// Stamping 3 makes an older build reject it, the rule catalog/types.ts states for
// adding a type. (Adding metadata FIELDS to existing entries does not bump; adding
// a runnable TYPE does.)
// 4 (#4 A2): the `switch` control activity is a NEW catalog TYPE, same rationale
// as `if` (3): a pre-A2 build does not route `switch`, treats its named-case
// branch edges as inert, and SILENTLY strands everything downstream — so a doc
// using `switch` must refuse to import there.
// 5 (#4 A7): the `fail` control activity is a NEW catalog TYPE, same rationale as
// `if`/`switch`: a pre-A7 build does not route `fail` — it treats the fail node as
// an uncatalogued type (the executor fails it `UNKNOWN_ACTIVITY` rather than
// force-failing with the authored message), so a doc using `fail` must refuse to
// import there. Stamping 5 makes an older build reject it.
// 6 (#4 A8): the `filter` control activity is a NEW catalog TYPE, same rationale
// as `if`/`switch`/`fail`: a pre-A8 build does not route `filter` — it treats the
// node as an uncatalogued type (the executor fails it `UNKNOWN_ACTIVITY` rather
// than engine-evaluating its predicate into a `result` output), so a doc using
// `filter` must refuse to import there. Stamping 6 makes an older build reject it.
// 7 (#4 A5+A6): the `wait` control activity is a NEW catalog TYPE, same rationale
// as `if`/`switch`/`fail`/`filter`: a pre-A6 build does not route `wait` — it
// treats the node as an uncatalogued type (the executor fails it `UNKNOWN_ACTIVITY`
// rather than parking it on a durable timer), so a doc using `wait` must refuse to
// import there. Stamping 7 makes an older build reject it.
// (no bump for #4 A9): `execute_pipeline` is a new catalogued TYPE, yet it is the
// EXCEPTION to the "a new TYPE bumps" rule the five above obey. Those route BY
// TYPE, so a pre-X build lacks the branch and mis-runs them (`UNKNOWN_ACTIVITY` /
// inert branches). `execute_pipeline` instead SURFACES the pre-existing structural
// `call_pipeline` (P2c): the reducer routes a call node by the presence of
// `Node.call`, NEVER by the type string, and that routing predates every catalogued
// control type — so an older build (lacking the entry) still routes an
// `{type:'execute_pipeline', call}` node IDENTICALLY. No export carries an artifact
// an older build mis-runs (the bump rule's load-bearing test, catalog/types.ts), so
// bumping would only make an older build wrongly REFUSE a doc it can run. Stays 7.
// 8 (#4 A11): `file_read`/`file_write` are NEW runnable EXECUTION types on a NEW
// `fs` connection kind — the bump-rule's normal case, NOT the `execute_pipeline`
// exception. They route BY TYPE at the executor (an older build lacks the catalog
// entry → `UNKNOWN_ACTIVITY`, `executor.ts`), and their `fs` connection kind is
// not even parseable by an older `ConnectionKindSchema` — so an export using them
// carries artifacts an older build mis-runs and must refuse to import. Stamping 8
// enforces that (`portability/envelope.ts`), the rule catalog/types.ts states.
// 9 (#4 A12): `file_copy`/`file_move`/`file_delete`/`file_list` are NEW runnable
// EXECUTION types on the EXISTING `fs` connection kind — the A11 bump-rule case,
// NOT the `execute_pipeline` exception. They route BY TYPE at the executor (an
// older build lacks the catalog entry → `UNKNOWN_ACTIVITY`, `executor.ts`), so an
// export using any of them carries an artifact an older build mis-runs and must
// refuse to import. Stamping 9 enforces that (`portability/envelope.ts`), the
// rule catalog/types.ts states. (No new connection kind this time — `fs` already
// parses at 8 — so no migration; only the new activity types force the bump.)
// 10 (#4 A13): `webhook` is a NEW control TYPE the reducer routes BY TYPE (its own
// dispatch-prep branch + `externalWait.*` folds an older build lacks) — the normal
// bump-rule case the control types obey, NOT the `execute_pipeline` structural
// exception (which routes by `Node.call`, not the type string). An export using a
// `webhook` node carries an artifact an older build mis-runs (`UNKNOWN_ACTIVITY` /
// an inert unrouted control node), so it must refuse to import. Stamping 10
// enforces that (`portability/envelope.ts`), the rule catalog/types.ts states.
// 12 (#2 L4a): `llm_call` STRUCTURED output. A `structured` node declares an
// `outputSchema` (a restricted subset) that LOWERS at save into `config.outputs`,
// so a downstream `${nodes.x.output.category}` binds to a typed field. A pre-L4a
// build ignores `outputMode`/`outputSchema` entirely and runs the node in TEXT
// mode — producing `{text, stopReason}` — so the reducer's `validateOutputs`
// (`engine/outputs.ts`) then FAILS the node on `missing declared output
// 'category'` against the persisted `config.outputs`. That is an ACTIVE
// node-failure mis-run (not merely an empty output), the same bump-rule shape as
// A16, so it bumps 11→12: a pre-12 build must refuse an L4a export at import
// (`portability/envelope.ts`) rather than fail the structured node at run time.
// (#2 L4b — provider structured request + runtime strict parse/validate — rides
// this SAME 12: it adds no new type/field/artifact, only makes the adapters
// ENFORCE the `outputSchema` v12 already declares. No bump — an L4a and an L4b
// export are byte-identical; the L4b runtime behaviour is not a persisted shape.)
// 11 (#4 A16): `webhook` typed OUTPUT. No new TYPE and no new catalog-entry field
// (webhook outputs are author-declared via the generic F13 `config.outputs`, like
// `execute_pipeline`'s child-projected outputs) — but this is NOT the A9 structural
// exception. An A16 export authors a webhook whose declared `config.outputs` a
// downstream `${nodes.w.output.decision}` depends on; a pre-A16 build (which parks
// + completes the webhook but NEVER populates its outputs — the inbound body was
// OPAQUE in A13) leaves that ref unresolved and mis-runs the export. That is the
// bump-rule's load-bearing test (an older build mis-runs the artifact), met exactly
// as A11/A13's `UNKNOWN_ACTIVITY` mis-run was — so it bumps, unlike A9 (whose
// exports were IDENTICALLY runnable on older builds). Stamping 11 makes a 10-build
// refuse an A16 export at import (`portability/envelope.ts`) rather than silently
// leaving the typed output empty at run time.
// 13 (#2 L14b): `llm_call` now also binds an `agent_cli` connection (a CLI/
// subscription single-shot). This WIDENS `llm_call.connectionKinds` — no new type
// or field, but it is NOT the `execute_pipeline` structural exception (that node
// is IDENTICALLY runnable on an older build; this one is not). A pipeline binding
// `agent_cli` to an `llm_call` node, loaded on a pre-13 build, imports fine (12 ≯
// 12) but then FAILS at dispatch: `resolveConnection` rejects `agent_cli` — it is
// not in the pre-13 `connectionKinds` list → the node fails `permanent`. That is
// the A11/A13 loud-fail mis-run the bump rule exists for (catalog/types.ts), so
// stamping 13 makes a pre-13 build refuse the import (`portability/envelope.ts`)
// instead of failing the node at run time. (The metering plumbing L14a shipped is
// inert without this binding, so no older-build data concern beyond the refusal.)
// 14 (#2 L11b): `agent_task` STRUCTURED output. An `agent_task` node may now
// declare an `outputSchema` (the same restricted subset `llm_call` uses) that
// LOWERS at save into `config.outputs`, so a downstream `${nodes.x.output.field}`
// binds a typed field the subprocess returns via its sentinel-delimited stdout
// block. This is the IDENTICAL bump-rule shape as L4a (comment 12): a pre-L11b
// build ignores `outputSchema` and runs the node in the opaque `{output, exitCode}`
// mode, so the reducer's `validateOutputs` (`engine/outputs.ts`) then FAILS the
// node on `missing declared output '<field>'` against the persisted schema-lowered
// `config.outputs` — an ACTIVE node-failure mis-run, so it bumps 13→14: a pre-14
// build must refuse an L11b export at import (`portability/envelope.ts`) rather
// than fail the structured node at run time. (The envelope stamps `catalogVersion:
// 14` UNCONDITIONALLY, so — as with every bump — a pre-14 build refuses ANY v14
// export, structured or not; the point specific to L11b is that only a STRUCTURED
// node's persisted config actually mis-runs on an older build, which is what makes
// the refusal a correctness gate here rather than mere version bookkeeping. A
// non-structured `agent_task` node carries no `outputSchema` and its config is
// byte-identical across the bump.)
// 15 (#2 L10a): `llm_call` LOCAL TOOLS. A node may declare `tools[]` (pure
// `${tool.args.*}` expressions, the T11 ToolDef contract) + `toolChoice`; the
// reducer's dispatch-prep EXCLUDES the `tools` subtree from substitution
// (deferred-eval) and the adapters drive a single tool round-trip. A pre-15
// build has NO `tool` expression root and NO prepInput exclusion, so loading a
// tools-declaring export there makes the blanket substitution walk
// `tools[].expression` and THROW `unresolvable reference ${tool.args.…}` at
// dispatch-prep — an ACTIVE node-failure mis-run (the A11/A13 loud-fail shape),
// so it bumps 14→15: a pre-15 build must refuse an L10a export at import
// (`portability/envelope.ts`) rather than fail the tools node at run time. (A
// no-tools `llm_call` config is byte-identical across the bump.)
// 16 (#2 L10b): `llm_call` BOUNDED TOOL LOOP. A tools node may declare
// `maxToolIterations: N` (1–25, absent = 1), the per-attempt tool round-trip
// budget. A pre-16 build passes the unknown key through (`llmCallConfigSchema`
// is non-strict) and RUNS the node — but with the hard-wired budget of 1, so
// the node fails `permanent` ("tool budget") the moment the model actually
// spends a second round-trip. That mis-run is CONDITIONAL on runtime model
// behaviour (unlike bumps 13/14's deterministic failures) — but an artifact
// that is not runnable AS AUTHORED still mis-runs (the A11/A13 loud-fail
// shape, not the A9 "identically runnable" exception), so it bumps 15→16: a
// pre-16 build must refuse an L10b export at import (`portability/envelope.ts`)
// rather than under-run the authored budget at run time. (A tools config
// without the key is byte-identical across the bump.)
// 17 (#2 L12): `llm_call` MULTI-TURN DATAFLOW. A node may declare `history` (a
// whole-value `${...}` resolving to a turn array, prepended at dispatch) and/or
// `emitMessages: true` (lowers a `{messages, json}` output row at save; the
// executor emits the transcript). A pre-17 build mis-runs BOTH persisted
// shapes deterministically. `history`: the pre-17 adapter parse succeeds and
// STRIPS the unknown key (Zod's default object drops unknown keys), so the
// resolved turn array never reaches that build's `normalizeLlmRequest` at all
// — the conversation past is silently DROPPED and only the authored turns are
// sent (a silent-WRONG completion, worse than a loud failure). `emitMessages`:
// the persisted contract declares
// `messages`, which a pre-17 executor never emits, so the reducer fails the
// node on `missing declared output 'messages'` (the A11/A13 loud-fail shape).
// The silent-drop half alone mandates the bump: a pre-17 build must refuse an
// L12 export at import (`portability/envelope.ts`) rather than run a
// conversation node without its conversation. (A config with neither key is
// byte-identical across the bump.)
// 18 (#2 L13b): CONNECTION PARAMETERS. A node may carry top-level
// `connectionParams` — per-dispatch `${}`-bound overrides the executor
// shallow-merges over the bound connection's static `config` (gated by the
// connection's declared `parameters` allowlist). `NodeSchema` is a plain
// `z.object` (read-tolerant, strips unknown keys), so a pre-18 build importing
// a connectionParams doc silently DROPS the field and dispatches on the
// connection's UNMODIFIED static config — wrong model/endpoint/knobs sent,
// the silent-WRONG shape (worse than a loud failure) that mandates a bump on
// its own. The same bump covers CONNECTION envelopes: `parameters` rides
// `ConnectionPublicSchema` into exports, and `parseAndUpgradeEnvelope`
// refuses a newer `catalogVersion` for every envelope kind, so a pre-18 build
// refuses (rather than silently strips the allowlist from) a v18 connection
// export. (A doc/connection without the new keys is byte-identical across the
// bump; pre-18 exports lacking `parameters` are healed by its fail-closed
// `.default([])` on read.)
// 19 (#816): AGENT_CLI QUOTA CLASSIFICATION SCOPE. An `agent_cli` connection may
// declare `quota.classifyActivityTypes` — which invocation shapes (`llm_call`,
// `agent_task`) the `exhaustionPattern` produces a quota verdict on; absent = both
// (the #799 semantics). `agentConnectionConfigSchema` is a plain `z.object`, so a
// pre-19 build STRIPS the key and classifies BOTH shapes, including the one the
// operator explicitly scoped out. The mis-run is the #799 carve-out firing where
// it was declared not to: a completed non-zero exit whose transcript merely
// MENTIONS the pattern is turned into a `rate_limit` failure that also arms a
// CONNECTION-WIDE admission window, refusing dispatch for every other run bound
// to that connection until it elapses. Same shape as bumps 16 and 18 — a
// non-strict schema silently dropping a knob so the artifact is not runnable AS
// AUTHORED — and like 18 it rides CONNECTION envelopes, since `config` is on
// `ConnectionPublicSchema` (only `secretRef` is omitted). So a pre-19 build must
// REFUSE an #816 connection export at import (`parseAndUpgradeEnvelope` refuses a
// newer `catalogVersion` for every envelope kind) rather than over-throttle a
// connection at run time. (A quota block without the key is byte-identical across
// the bump; the direction of the mis-run is the SAFE one — over-classifying, not
// under-classifying — but bumps 16/18 settled that a conditional mis-run still
// bumps, and this one is deterministic given a matching non-zero exit.)
// 20 (#816 half 1): AGENT_CLI QUOTA MATCH SOURCE. An `agent_cli` connection may
// declare `quota.matchSource: {format:'json-lines', errorEnvelopeTypes:[…]}` —
// the CLI speaks JSON-per-line on stdout, so `exhaustionPattern` is matched
// against stderr plus ONLY the decoded string leaves of the named error
// envelopes — never agent content it did not deliberately format AS a declared
// envelope — or, under `{format:'stderr'}`, against stderr alone. Absent = `text` = the whole stderr+stdout join
// (the #799 semantics). Same shape as 16/18/19: a plain `z.object` strips the key
// on a pre-20 build, which then matches the FULL transcript the operator
// explicitly narrowed away — the #816 false positive (an agent session that
// merely DISCUSSES a usage limit arming a connection-wide window) restored on an
// artifact that declared it away. Direction of the mis-run is again the SAFE one
// (over-classifying), and again that does not exempt it: bumps 16/18/19 settled
// that a silently-dropped knob bumps. Second-order effect worth naming: pre-20
// also computes a DIFFERENT `MAX_CLI_MATCH_CHARS` excerpt, since narrowing runs
// before that cap. Rides CONNECTION envelopes (`config` is on
// `ConnectionPublicSchema`), so a pre-20 build must REFUSE the export at import
// rather than run it wide. (A quota block without the key is byte-identical
// across the bump.)
// 21 (#1101): AGENT_TASK DECLARES `truncated`. The `agent_task` catalog entry
// gained a third output — `truncated: boolean`, true when the supervisor's shared
// stdout+stderr byte budget stopped collection, so `output` is a prefix. F13b
// lowering seeds the catalog outputs into `config.outputs` at SAVE time, so a
// pipeline authored here declares it, and a pre-21 build's adapter never yields
// it: `validateOutputs` reports a MISSING declared output and fails the node on
// every run. Unlike bumps 16/18/19/20 (a stripped knob, a silent mis-run) this
// one is a hard refusal at run time rather than a wrong result — but it is the
// same rule and the same remedy, and the artifact is equally not runnable AS
// AUTHORED, so `parseAndUpgradeEnvelope` must refuse the import instead. Rides
// PIPELINE envelopes (`config.outputs` is node state). Declared REQUIRED, not
// optional, deliberately: an optional output would let a pre-21 build RUN the doc
// and hand downstream `truncated: null` (`storeOutputs` normalizes an absent
// optional to present-null) — a manufactured "not truncated"-looking value, the
// silent-wrong direction bumps 17/18 exist to prevent.
// NO BUMP for M1 (#1104), recorded because every other `NodeSchema` shape change
// IS in this ledger and a silent one is the drift this file exists to prevent.
// `NodeSchema.connectionIds` (the paired source/sink binding) is additive and, at
// M1, INERT *at dispatch*: no catalog entry declares a sink
// (`ActivityCatalogEntry.sinkConnectionKinds`, pinned by the registry test), so
// neither the executor nor the readiness gate reads the pair — a doc authored
// here runs identically on a pre-M1 build. The SAVE-time validator does read it
// (`engine/params.ts` scans both ends and refuses the inert combinations), which
// is not a counter-example: a save-time refusal cannot make a stored doc run
// differently, and that is the only property this ledger is about. The governing rule is `catalog/types.ts` ("does an EXPORT now carry an
// artifact an older build would MIS-RUN"), and the answer is no: unlike bump 18
// (`connectionParams`, which a pre-18 build dropped and then dispatched on
// unmodified config), a dropped `connectionIds` changes nothing a pre-M1 build
// would have done anyway. Bumping would refuse imports that cannot differ.
// WHAT VOIDS THIS: the first catalog entry to declare a sink — `copy` (M5) —
// makes the field load-bearing, and owes the bump. That is a bump for POPULATING
// the field, not merely for the new activity type.
// DISCHARGED at 23 below (M5 slice 4c, #1139), which is where that entry landed.
// NO BUMP for M3 (#1117) either, recorded for the same reason and on the same
// argument. `NodeSchema.datasetIds` (the paired source/sink dataset ADDRESS) is
// additive and INERT *at dispatch*: no catalog entry declares a dataset, so
// neither the executor nor the readiness gate reads it — a doc authored here
// runs identically on a pre-M3 build. As with
// M1, the save-time validator DOES read it (`engine/params.ts` scans both ends
// and refuses it on a call node), which is not a counter-example: a save-time
// refusal cannot make a stored doc run differently, and that is the only
// property this ledger is about. Apply the governing rule in `catalog/types.ts`
// ("does an EXPORT now carry an artifact an older build would MIS-RUN") and the
// answer is no — a pre-M3 build drops the key and dispatches exactly as it
// would have without it. Bumping would refuse imports that cannot differ.
// AMENDED by M5 slice 4a (#1130), and the amendment is the point: this entry
// also used to say "and the reducer does not resolve it". Slice 4a falsifies that
// clause — `prepDispatch` now resolves the pair onto `resolvedDatasetIds`. The
// VERDICT survives untouched, because the reducer resolving a field is not what
// makes a doc run differently: the resolved pair is EPHEMERAL (re-derived per
// reduce, never persisted) and the EXECUTOR still ignores it, since no catalog
// entry declares `datasetKinds`. A pre-M3 build still drops the key and
// dispatches identically. The clause is struck rather than left standing because
// a ledger whose stated reasons have quietly stopped being true cannot be
// audited, which is the one job it has.
// WHAT VOIDS THIS: the same event that voids M1's entry — `copy` (M5 slice 4c,
// #1139), the first catalog entry to declare BOTH `sinkConnectionKinds` and
// `datasetKinds`, makes the fields load-bearing and owes the bump. One bump
// covers both; they become load-bearing together.
// DISCHARGED at 23 below. Written here as "slice 4b" until #1139: the ADAPTER
// landed at 4b (#1134) and the ENTRY at 4c, and this clause is about the entry.
// A predicted-void clause naming the wrong event is the drift this ledger exists
// to catch, so it is corrected rather than left to read as still pending.
// CATALOG_VERSION 22 (#1119 M4): the `sqlite` STORE connection kind.
// A BUMP, and the ledger already settled why a kind is different in kind from a
// field: bump 8 was taken for `fs` on exactly this argument — a new
// `ConnectionKind` "is not even parseable by an older `ConnectionKindSchema`, so
// an export using them carries artifacts an older build mis-runs and must refuse
// to import" — and bump 9 recorded the converse ("No new connection kind this
// time — `fs` already parses at 8 — so no migration"). Measured consequence of
// NOT bumping: an older build's `workspace-parse` turns the connection file into
// a generic `unparseable` diagnostic and CONTINUES, so the connection is
// silently dropped from the apply set instead of refused with a version message
// that names the real cause. That is the "mis-run" this number exists to
// prevent, and it is why M4 bumps where M1 and M3 (both additive INERT fields)
// deliberately did not.
// CATALOG_VERSION 23 (#1139, M5 slice 4c): the `copy` ACTIVITY. A bump, and it
// discharges the two standing "WHAT VOIDS THIS" clauses above (M1's
// `connectionIds`, M3's `datasetIds`) in one, exactly as M3's entry said it
// would: they become load-bearing together and one bump covers both. THREE
// reasons, not two, and the third is the one easiest to miss:
//  (i) a new runnable EXECUTION type. A pre-23 build has no `copy` entry, so
//      `executor.ts` refuses the node with `UNKNOWN_ACTIVITY` — a hard refusal,
//      not a mis-run, but bump 21 settled that an artifact which is not runnable
//      AS AUTHORED must be refused at import rather than fail at run time.
//  (ii) the first POPULATED `sinkConnectionKinds` + `datasetKinds`. This is what
//      the two clauses were waiting for: a pre-M1/M3 build DROPS `connectionIds`
//      and `datasetIds` and dispatches as though they were never there, which
//      was harmless only while nothing read them. It now reads both, so the same
//      dropped keys become a copy dispatching against the wrong ends.
//  (iii) F13b lowering flips this node's `config.outputs` from absent to five
//      DECLARED required outputs at SAVE (`catalog/lower.ts`), and
//      `validateOutputs` then fails the node for any the adapter omits. That is
//      bump 21's `agent_task.truncated` argument verbatim, applied to five
//      outputs instead of one. Benign in THIS build — `connectors/copy.ts`
//      yields all five unconditionally — and recorded anyway, because the reason
//      a bump was taken is the only thing that makes the next one auditable.
// NO BUMP for M7 slice 1 (#1163), recorded because a silent no-bump is the
// drift this ledger exists to prevent. `delimited` traded
// `unimplementedDatasetConfigSchema` for §2.6's eight real keys, which sounds
// like a shape change and is not one that this number governs: a dataset's
// `config` is stored and applied VERBATIM (`routes/datasets.ts`,
// `workspace-apply.ts`) with no per-kind parse on the import path, and the
// catalog entry — `connectionKinds`, `datasetKinds`, the node's declared
// outputs — is untouched. The decisive fact is that
// `IMPLEMENTED_DATASET_KINDS` is unchanged too: a pre-#1163 build has no
// `delimited` reader and neither does this one, so there is no artifact this
// build can run that an older one would mis-run. The bump belongs to the slice
// that widens the catalog entry, and it is named there.
//
// CATALOG_VERSION 24 (#996 M7 slice 3, #1167): `copy` widened its SOURCE
// allowlists — `connectionKinds` ['sqlite'] -> ['sqlite','fs'] and
// `datasetKinds.source` ['table','query'] -> ['table','query','delimited'].
// This is the bump the #1163 entry above named in advance ("The bump belongs to
// the slice that widens the catalog entry, and it is named there"); this is that
// slice. The reason is bump 21's rule and not a shape change: a pre-24 build's
// `copy` entry lists neither, so a CSV->SQLite node authored here is refused on
// it — `CONNECTION_KIND_INVALID` for the `fs` connection (`run/executor.ts`) or
// `DATASET_KIND_INVALID` for the `delimited` dataset. A hard refusal, never a
// mis-run, which is precisely the state bump 21 settled must be refused at
// IMPORT rather than discovered at run time.
// The SINK halves are unchanged, so nothing about an existing sqlite->sqlite
// artifact moves; a pre-24 build runs one exactly as this one does.
//
// NOT an upgrader. `portability/envelope.ts` checks `catalogVersion` as a
// CEILING (refuse an artifact newer than this build) and keys `UPGRADERS` on
// `schemaVersion` alone, so a catalog bump is purely an import floor and
// migrates nothing.
// CATALOG_VERSION 25 (#1189, M10 slice 1): the `postgres` STORE connection kind.
// A BUMP, on the settled precedent this ledger has now applied twice — bump 8
// for `fs` and bump 22 for `sqlite` — that a new `ConnectionKind` is different
// in kind from a new field: it "is not even parseable by an older
// `ConnectionKindSchema`", so an export carrying one is an artifact an older
// build mis-runs and must refuse to import. Bump 22 recorded the MEASURED
// consequence of not bumping, and it applies here unchanged: an older build's
// `workspace-parse` turns the connection file into a generic `unparseable`
// diagnostic and CONTINUES, so the connection is silently dropped from the apply
// set instead of refused with a version message naming the real cause.
//
// A SECOND reason this time, which `fs` and `sqlite` did not have: `postgres` is
// the first CREDENTIALLED store kind, so it also widens
// `SECRET_REQUIRING_CONNECTION_KINDS`. A pre-25 build that somehow parsed the
// kind would derive `secretStatus: 'not_required'` for it and let a
// password-less connection through the `CONNECTION_NOT_READY` gate — the import
// floor is what stops that reading from being reached at all.
//
// NOT a bump for any DATASET reason. `DATASET_CONNECTION_KINDS` is deliberately
// unchanged in this slice (no `table`/`query` dataset may name a postgres
// connection until slice 2 has a reader), so no artifact's dataset half moves.
// CATALOG_VERSION 26 (#1190, M10 slice 2): the DATASET reason bump 25 said it
// was not. Two validation lists widen together and neither can move alone —
// `DATASET_CONNECTION_KINDS` gains `postgres` for `table`/`query`, and `copy`'s
// `connectionKinds` gains it so the executor will dispatch on it. An older build
// refuses both: a dataset naming a postgres store fails `datasetConfigSchema`'s
// connection-kind check, and a pipeline whose `copy` binds a postgres source
// fails the catalog's `connectionKinds` check. That is bump 24's precedent
// exactly — widening this same `connectionKinds` list `['sqlite'] -> ['sqlite',
// 'fs']` was itself that bump — resting on bump 21's rule that an artifact which
// is not runnable AS AUTHORED is refused at IMPORT rather than half-loaded.
// CATALOG_VERSION 28 (#1215, M11 slice 2): `copy.datasetKinds.source` gains
// `excel`. Bump 24's precedent verbatim, from the other axis: an older build
// has no `excel` reader (`IMPLEMENTED_DATASET_KINDS`) and no `excel-io.ts`, so
// a pipeline whose `copy` binds an excel source is not runnable AS AUTHORED
// there — bump 21's rule then says such an artifact is refused at IMPORT rather
// than half-loaded. Deliberately NOT paired with a `connectionKinds` widening,
// which is not an exception to bump 24's pairing rule but its precondition
// already being met: an `excel` dataset lives on an `fs` connection and `fs`
// joined that list at bump 24. The SINK halves do not move — M11 built a reader
// and no writer.
// NO BUMP for M12 slice 1 (#1220), recorded because a silent no-bump is the
// drift this ledger exists to prevent — and because the OBVIOUS argument for it
// is the wrong one. `NodeSchema.datasetIds.sink` became optional, so a doc can
// now carry a source-only dataset binding, and "backward-compatible on immutable
// rows" does NOT settle it: this number governs whether an EXPORT carries an
// artifact an older build would MIS-RUN, and a pre-#1220 build meets such a file
// with a Zod failure that `workspace-parse` turns into a generic diagnostic and
// CONTINUES past, silently dropping the resource from the apply set. That is
// exactly the shape bump 26 (M4) was taken for.
// It survives on the narrower fact instead: in THIS slice nothing can author the
// shape. No catalog entry declares `datasetKinds.sink === undefined`, and
// `canvasStore.setNodeBindingEnd` commits a binding pair only when both ends are
// known, so no authoring surface emits a source-only pair — only the API can.
// M12 slice 2 (#1221) adds the first such entry and owes the bump there, which
// is bump 24's "the bump belongs to the slice that widens the catalog entry"
// precedent applied one milestone later.
// No `SCHEMA_VERSION` bump and no upgrader either: `NodeExportSchema.datasetIds`
// widened its `sink` from required-nullable to OPTIONAL-nullable, which only
// admits a shape older exports could not contain. Every pre-#1220 export carries
// both ends and parses here unchanged, so there is nothing for an upgrader to
// repair — see `portability/envelope.ts` for why the null and absent cases must
// stay distinguishable rather than being collapsed into the existing null.
// CATALOG_VERSION 29 (#1221, M12 slice 2): the `lookup` ACTIVITY. Bump 23's
// precedent (the `copy` activity) verbatim — a new catalog type is not runnable
// AS AUTHORED on a build that has no entry for it, where the executor refuses it
// before dispatch as `UNKNOWN_ACTIVITY`, so bump 21's rule refuses the artifact
// at IMPORT rather than half-loading it.
// IT ALSO DISCHARGES SLICE 1's NO-BUMP, which is the half a reader would
// otherwise have to reconstruct. That note (#1220, above) let a source-only
// `datasetIds` land unbumped on the narrower fact that nothing could AUTHOR the
// shape: "No catalog entry declares `datasetKinds.sink === undefined`, and
// `canvasStore.setNodeBindingEnd` commits a binding pair only when both ends are
// known, so no authoring surface emits a source-only pair — only the API can."
// This slice falsifies BOTH halves in the same commit — the `lookup` entry is
// that catalog entry, and the canvas predicate now comes from the catalog — so
// the shape becomes reachable from the UI exactly here. The deferral is
// therefore settled by this number rather than expiring quietly, which is what
// slice 1 predicted when it wrote that slice 2 "owes the bump there".
// No `SCHEMA_VERSION` bump: `NodeSchema` is untouched. `Node.config.outputs` on a
// `lookup` node is seeded from this entry by F13b lowering at SAVE time, so a
// pre-29 build meeting such a doc fails the node on a declared output its
// adapter cannot yield — bump 21's shape exactly, and the same remedy.
// CATALOG_VERSION 30 (#1131): the `binary` DATA TYPE. A bump, on the settled
// precedent of bumps 8, 22 and 25 — a new closed-enum member "is not even
// parseable by an older" schema. `DataTypeSchema` gates BOTH a dataset's
// declared `columns[].type` and a `copy` node's `mapping[].type`, so a pre-30
// build meets `'binary'` in two envelope kinds and parses neither: a DATASET
// file becomes `workspace-parse`'s generic `unparseable` diagnostic and is
// silently dropped from the apply set (bump 22's measured consequence), and a
// PIPELINE whose copy maps a BLOB is not runnable as authored (bump 21's rule).
// The import floor refuses both with a version message naming the real cause.
// No `SCHEMA_VERSION` bump and no upgrader: the member only ADMITS a value no
// older export can contain, so every pre-30 artifact parses here unchanged.
// CATALOG_VERSION 31 (#796 item 2): `call.wait: false` is READ. The field has
// parsed since P2c and nothing consumed it, so every earlier build accepts a
// `wait: false` call node and silently WAITS on it: the node takes the child's
// outcome and outputs, and a failing child fails a parent its author meant to
// be indifferent to. That is bump 21's case — parseable, not runnable as
// authored — so the import floor refuses the artifact on a pre-31 build rather
// than run it wrong. No `SCHEMA_VERSION` bump and no upgrader: the field's
// shape is unchanged, and absent still means wait, so every pre-31 artifact
// runs here exactly as it did.
// CATALOG_VERSION 32 (#1144): DATASET PARAMETERS. A node may carry top-level
// `datasetParams` — per-end, `${}`-bound overrides the executor merges over each
// bound dataset's stored `config`, gated by that dataset's `parameters`
// allowlist. Bump 18's argument exactly, one layer down: `NodeSchema` is a plain
// `z.object`, so a pre-32 build importing such a doc silently DROPS the field
// and copies from the dataset's UNMODIFIED path/sheet/bind values — the
// silent-WRONG shape that mandates a bump on its own. No `SCHEMA_VERSION` bump
// and no upgrader: a doc without the key is byte-identical across the bump.
// NO BUMP for #605 (L9b), recorded because a silent no-bump is the drift this
// ledger exists to prevent. `llm_call` gained an optional `capture:
// 'metadata'|'full'` config key. `llmCallConfigSchema` is a plain (non-strict)
// `z.object`, so a pre-#605 build importing a `capture: 'full'` node PARSES it
// and strips the key — it cannot fail the import the way bump 22's unparseable
// shapes did. What it then runs is identical: the key is observability only, so
// the node sends the same request and yields the same outputs, and the one
// difference is that its `activity.captured` holds lengths and hashes instead
// of text. That is the SAFE polarity — the older build stores LESS than the
// author asked for, never more — and it is not bump 21's "parseable, not
// runnable as authored": nothing the run computes depends on it.
// NO BUMP for #605's reasoning trace either. `llm_call` gained an optional
// boolean `captureReasoning`; like `capture`, a pre-#605 build parses and strips
// it, and records no reasoning — LESS than asked, the safe polarity. Unlike
// `capture` it is not purely observational: on Anthropic it adds
// `thinking.display: 'summarized'` to the request. That changes what the
// response SHOWS, not what the model does or bills or what the node outputs, so
// the older build's run still computes the same outputs.
// BUMP 32→33 for #844 V5: two new control TYPES, `set_variable` and
// `append_variable` (the A11 rule — an older build lacks the types, so it must
// refuse a doc holding them rather than route them as unknown), together with
// the foreach container's optional `allowNondeterministicVars` opt-in. A
// pre-V5 build would strip that key (`ContainerSchema` is a plain `z.object`),
// which is the SAFE polarity on its own (the save gate then refuses the
// parallel writer rather than admitting it), but it rides the same bump because
// no doc can use it without a `set`/`append` node.
// NO BUMP for #1477: a connection gained `description` + `annotations`
// (ADF's linked-service Description and Annotations). Both are optional on the
// connection envelope, and `ConnectionExportDataSchema` is a plain `z.object`,
// so a pre-#1477 build parses such a file and strips them. Nothing a run does
// reads either: the connection reaches the same system with the same config,
// so the older build loses descriptive metadata and nothing else — the inert
// additive shape M1 and M3 did not bump for, and the one #1 F8a's pipeline
// description/annotations rode in without a bump.
// NO BUMP for #1600 OR41 C0b: `NodeSchema.description`, an activity's free-text
// description. Additive and read by nothing a run does — the executor, the
// reducer and the readiness gate never look at it — so a pre-C0b build strips it
// and dispatches the doc exactly as authored: descriptive metadata lost, nothing
// mis-run. The inert shape M1, M3 and #1477 did not bump for. Not evaluated, so
// a `${nodes.<id>…}` inside one is text: the paste guard does not count it as a
// read (`uncopiedReads`), while `remapNodeRefs` still rewrites it on a duplicate
// or paste, which keeps such a mention pointing at the copied node.
// BUMP 33→34 for #1600 OR41 C0c: `NodeSchema.state` + `onInactiveMarkAs`, an
// activity switched off. NOT the inert shape C0b rode in on: a pre-C0c build
// strips `state` (plain `z.object`) and DISPATCHES the node for real — a
// deactivated `file_delete` would delete. That is bump 32's silently-wrong
// case, so an older build must refuse the doc rather than run it.
// NO BUMP for #1600 OR41 C0d: `NodeSchema.userProperties`, an activity's
// user properties. A pre-C0d build strips them and dispatches the node exactly
// as authored: they never reach the adapter, and a property that fails to
// resolve records its error rather than failing the run, so nothing the run
// does depends on them. Only the activity runs grid's columns are lost — the
// inert shape C0b rode in on. (`node.dispatched.userProperties` is additive
// and optional, so an older build reading a newer log ignores it.)
// NO BUMP for #1673 (part 1): `node.failed.userProperties`, a pre-dispatch
// failure's user properties. A run-log field, not a doc shape: additive and
// optional, so an older build reading a newer log strips it, and the reducer
// never reads it.
// NO BUMP for #1673 (part 2): user properties on an activity the engine
// evaluates and on a pipeline call. The save now takes them there, and the
// events those append (`condition.evaluated`, `variable.set`, `call.started`,
// …) record them. A pre-#1673 build refuses such a doc at save, and runs a
// stored one exactly as authored, because nothing the run does depends on
// them: only the grid's columns are lost, as for C0d. The event fields are additive
// and optional, as part 1's.
// NO BUMP for #1673 (part 3): an inactive activity's literal user properties
// on `node.inactive`, and a rerun's copies on `run.reseeded.copiedUserProperties`.
// Run-log fields only, additive and optional; the reducer reads neither.
// NO BUMP for #1673 (part 4): `ContainerSchema.userProperties`, a container's
// user properties. A pre-part-4 build strips them (plain `z.object`) and runs
// the container exactly as authored: they are resolved into its run state
// (`ContainerRunState.userProperties`, also stripped by an older build) and read
// only by the activity runs grid. No event type or event field was added, so
// an older build still parses every run a newer one logged.
// BUMP 34→35 for #1600 OR41 C0e: `ContainerSchema.state` + `onInactiveMarkAs`
// (and `description`), a container switched off. C0c's reason, for a box: a
// pre-C0e build strips `state` and ENTERS the container for real, running its
// whole body, so an older build must refuse the doc rather than run it.
// BUMP 35→36 for #1600 OR41 C1a: the `copy_files` activity type (Copy · Files
// as-is) and the `fs` connection's `writable` permission. The new-activity-type
// reason the file_* bumps give: a pre-C1a build lacks the entry and fails the
// node `UNKNOWN_ACTIVITY` at its first run, so the doc must say it needs this
// build. `writable` is optional and fail-closed, and nothing older reads it.
// BUMP 36→37 for #1600 OR41 C1b: `copy_files` declares two more required
// outputs, `source` and `dest`, and a `file_copy`/`file_move` node opened in
// the editor saves as `copy_files` carrying them. A pre-C1b build's adapter
// never yields them, so it would fail such a node "missing declared output";
// the doc must say it needs this build.
// BUMP 37→38 for #1600 OR41 C1q: `NodeSchema.inlineDatasets` (a Table or Query
// source declared on the node) and `datasetIds.source` made optional beside it.
// A pre-C1q build strips `inlineDatasets` and dispatches such a copy or lookup
// with no source at all, which fails DATASET_MISSING at best; the doc must say
// it needs this build.
// BUMP 38→39 for #1600 OR41 C1q-c: the `query` dataset config's
// `queryTimeoutSeconds`, which a new inline Query is written with. An inline
// config is parsed `.strict()`, so a pre-C1q-c build imports such a doc (import
// runs no `validateDoc`) and then fails the node at its first run on the
// unknown key: C1a's fails-at-first-run shape, so the doc must say it needs
// this build. (A saved dataset's key is stripped by an older build, which then
// reads with no limit: the bound is lost, the rows are not.)
// BUMP 39→40 for #1600 OR41 C7a: `lookup` declares two more required outputs,
// `count` and `firstRow`, and gains Settings (First row only, Max rows, When
// over the limit). A pre-C7a build never yields the new outputs, so it fails
// such a node "missing declared output"; it also strips `firstRowOnly`, and
// would return every row where the doc asked for one.
// BUMP 40→41 for #1600 OR41 C7c: `file_read` (Lookup · Whole file as text)
// declares two more required outputs, `bytes` and `truncated`, and gains When
// over the limit. A pre-C7c build never yields the new outputs, so it fails such
// a node "missing declared output"; it also strips `overLimit` and fails an
// over-limit file the doc asked to truncate (fail-safe, not a silent change).
// BUMP 41→42 for #1600 OR41 C7d: `lookup`'s Max rows accepts up to 5000 (the
// workspace's Lookup max rows is the run's ceiling). A pre-C7d build's schema
// stops at 1000, so it imports such a doc and fails the node at its first run
// (invalid lookup activity config): bump 39's fails-at-first-run shape, so the
// doc must say it needs this build.
// BUMP 42→43 for #1600 OR41 C8a: a new runnable type, `get_metadata` (Get
// metadata on a file system connection). A pre-C8a build has no catalog entry
// for it, so it refuses the doc's node as an unknown activity: C1a's reason.
// BUMP 43→44 for #1600 OR41 C8e: `get_metadata`'s Include subfolders
// (`recursive`). A pre-C8e build's schema strips the key and lists the top
// level only, a silent change to what the node returns, so the doc must say it
// needs this build.
// BUMP 44→45 for #1600 OR41 C8c: `get_metadata` on a sqlite or postgres
// table — two new connection kinds, a source dataset, three new fields
// (`structure`, `columnCount`, `rowCount`) and their outputs, and `path` now
// optional. A pre-C8c build refuses the connection at dispatch and the new
// fields at its schema.
// BUMP 45→46 for #1600 OR41 C8c-2: `get_metadata` on a delimited or Excel
// dataset (Structure and Column count of a file). A pre-C8c-2 build refuses the
// dataset's kind at dispatch, so it imports such a doc and fails the node at its
// first run: C7d's fails-at-first-run reason.
// BUMP 46→47 for #1600 OR41 C8d: `get_metadata`'s Wait until (`waitUntil`,
// `minimumSize`, `checkEverySeconds`, `giveUpAfterSeconds`). A pre-C8d build's
// schema strips the keys and reads the path once, so a node meant to wait for a
// file fails or answers early: a silent change, C8e's reason.
// BUMP 47→48 for #1600 OR41 C8d-2a: Wait until on a delimited or Excel dataset.
// A pre-C8d-2a build refuses it at save and at dispatch.
// BUMP 48→49 for #1600 OR41 C8d-2b: Wait until on a table (SQLite, Postgres).
// A pre-C8d-2b build refuses it at dispatch (and an inline Table's at save).
// BUMP 49→50 for #1600 OR41 C9a: a new runnable type, `delete`, C8a's reason.
// BUMP 50→51 for #1600 OR41 C9c: Delete's session log fields and its `logPath`
// output. A pre-C9c build never yields `logPath`, so it fails such a node
// "missing declared output".
// BUMP 51→52 for #1600 OR41 C11a: a new runnable type, `web`. A pre-C11a build
// refuses the unknown type at import (C8a's reason).
// BUMP 52→53 for #1600 OR41 C11c: Web's Wait for callback settings. A pre-C11c
// build would send the request and succeed without waiting.
// BUMP 53→54 for #1600 OR41 C11c-2: a Web with Wait for callback and no Request
// URL only waits. A pre-C11c-2 build would dispatch it and fail it (no URL, no
// connection).
// BUMP 54→55 for #1600 OR41 C12a: Set variable's Operation. A pre-C12a build
// ignores `operation`, so a Set variable · Append would replace the array.
// BUMP 55→56 for #1600 OR41 C3a: Copy's Write behaviour Truncate then insert and
// Upsert, with `keyColumns`. A pre-C3a build refuses both modes at dispatch, so
// the bump is for import: it would accept the version and fail every run.
// BUMP 56→57 for #1600 OR41 C3b: Copy's Pre-copy script and Batch size. The copy
// dispatch schema is not strict, so a pre-C3b build would ignore the script and
// copy without it.
// BUMP 57→58 for #1600 OR41 C3c: Copy's Table option (Auto-create from mapping).
// The copy dispatch schema is not strict, so a pre-C3c build would ignore it and
// refuse the copy for a missing table.
// NO BUMP for #1600 OR41 C6a: Copy's `logLevel` (the session log, to the run
// log). The copy dispatch schema is not strict, so a pre-C6a build strips it and
// copies the same rows: only the log lines are lost, never data or an outcome.
// NO BUMP for #1600 OR41 C6b: Copy · Files as-is's `logLevel`, on the same
// reasoning. `copyFilesConfigSchema` is not strict either, so a pre-C6b build
// strips it and copies the same files, losing only the log lines.
// BUMP 58→59 for #1600 OR41 C6d-1: Copy's Skip incompatible rows. The copy
// dispatch schema is not strict, so a pre-C6d build would ignore it and FAIL a
// copy this build finishes, which is an outcome, not only a log line.
// BUMP 59→60 for #1600 OR41 C6d-2: Copy · Files as-is's Skip missing files
// (on by default) and Skip forbidden files. `copyFilesConfigSchema` is not
// strict, so a pre-C6d-2 build would strip them and FAIL a copy this build
// finishes, which is an outcome, not only a log line.
// BUMP 60→61 for #1600 OR41 C6e-1: Copy's Verify after copy
// (`validateDataConsistency`). The copy dispatch schema is not strict, so a
// pre-C6e build would strip it and COMMIT a copy this build rolls back and
// fails, the reverse of C6d-1's direction and the worse one.
// BUMP 61→62 for #1600 OR41 C6e-2: Copy · Files as-is's Verify copied files
// and Skip inconsistent files. `copyFilesConfigSchema` is not strict, so a
// pre-C6e-2 build would strip them and LAND a file this build fails or skips.
// BUMP 62→63 for #1600 OR41 C6f-1: Copy's complete outputs, in both modes
// (`rowsSkipped`, `durationMs`, `throughput`, `consistency`), with
// `formerOutputs` snapshots. A pre-C6f-1 build never yields the required ones,
// so it fails such a node "missing declared output".
// BUMP 63→64 for #1600 OR41 C6f-2: Copy's `usedParallelCopies` output, in both
// modes, and Copy · Files as-is's Degree of copy parallelism. A pre-C6f-2 build
// never yields the output, so it fails such a node "missing declared output".
// BUMP 64→65 for #1600 OR41 C6c-1a: Copy · Files as-is's session log written
// to a folder on a log connection (`connectionIds.log`, `logTo`, `logFolder`)
// and its `logPath` output, with a `formerOutputs` snapshot. A pre-C6c build
// strips the log end and the two fields and writes no file, and never yields
// `logPath`.
// BUMP 65→66 for #1600 OR41 C6c-1b: a rows Copy's session log written to a
// folder on a log connection, and its `logPath` output, with a `formerOutputs`
// snapshot. A pre-C6c-1b build strips the log end and the two fields and writes
// no file, and never yields `logPath`.
// BUMP 66→67 for #1600 OR41 C6c-2: Copy's session *Log mode* (`logMode`), in
// both modes. Neither copy schema is strict, so a pre-C6c-2 build strips it and
// FAILS (a rows Copy: rolls back) a copy whose folder log could not be written,
// which Best effort finishes with a warning: an outcome, not only a log line.
// Reliable is the default and keeps the old outcome, so a node saved before
// C6c-2 behaves as it did; its log is now written after each file or batch
// rather than once 64 KiB is held, more and smaller writes.
// BUMP 67→68 for #1600 OR41 C6f-3: a rows Copy's Partition option Dynamic range
// (`partitionOption`, `partitionColumnName`, the two bounds) and its Degree of
// copy parallelism. `copyInputSchema` is not strict, so a pre-C6f-3 build strips
// them and reads with one reader: the same rows on PostgreSQL, but a
// `usedParallelCopies` of 1 where this build reports the ranges, and a SQLite or
// file source this build refuses would copy. An outcome, not only a speed.
// BUMP 68→69 for #1600 OR41 C12b: Set variable's third Operation, Pipeline
// return value (`operation: 'return'`, `returnValues`). A pre-C12b build reads an
// unknown Operation and ends the run `invalid_event`, so an export it imports
// would save and never run; and its child projection lets any node's
// `pipelineReturnValue` output through.
// BUMP 69→70 for #1600 OR41 C5a: a rows Copy's Load Incremental (`load`,
// `watermarkColumnName`, `watermarkFrom`, `watermarkOld`) and its `watermark`
// output, with a `formerOutputs` snapshot. `copyInputSchema` is not strict, so a
// pre-C5a build strips the four fields and copies EVERY source row on each run,
// where this build copies only the rows above the old watermark: an outcome,
// not only a speed.
// BUMP 70→71 for #1600 OR41 C5b: a Files as-is copy's Load Incremental (`load`
// on `copy_files`, *Modified since last successful run*) and its `watermark`
// output, with a `formerOutputs` snapshot. `copyFilesConfigSchema` is not
// strict either, so a pre-C5b build strips `load` and copies EVERY selected file
// on each run, where this build copies only the files changed since the last
// successful one.
// BUMP 71→72 for #1600 OR41 C10a: a new runnable type, `script`. A pre-C10a
// build refuses the unknown type at import (C8a's reason).
// BUMP 72→73 for #1600 OR41 C10b-1: `script.connectionKinds` gains `postgres`.
// Bump 26's precedent: a pre-C10b build refuses a Script bound to a postgres
// connection at the catalog's `connectionKinds` check, so it is refused at
// import rather than half-loaded.
// BUMP 73→74 for #1600 OR41 C10b-2a: a Script block's `parameterDirections`
// (Out and In-out parameters, filling `outputParameters`). The block is strict,
// so a pre-C10b-2a build refuses the new key at import rather than
// half-loading the script.
// BUMP 74→75 for #1600 OR41 C10b-2b: a Script's `blockTimeoutSeconds` and
// `captureMessages`, and its `outputLogs` output. The config object is not
// strict, so a pre-C10b-2b build strips both keys and runs the script without
// the Block timeout its author set, and without the messages a downstream
// `outputLogs` read expects: a silently-dropped knob that changes a run, which
// bumps (16/18/19/20). A Script saved before keeps its five outputs
// (`formerOutputs`).
// BUMP 75→76 for #1405 OR14: a rows Copy may write into a file. `copy` gains
// `fs` in `sinkConnectionKinds` and `delimited` in `datasetKinds.sink`, a
// delimited dataset gains `compression`, and the `json`, `jsonl` and `parquet`
// dataset kinds join Copy (both ends), Lookup and Get metadata. A pre-OR14 build refuses a Copy whose
// sink is a file connection at the catalog's sink-kind check, so it is refused
// at import rather than half-loaded (bump 27's precedent), and it would read a
// gzipped file's bytes as text.
// BUMP 76→77 for #1600 OR41 C2a: a Files as-is copy's Path type Inline content
// (`pathType: 'inline'`, `content`), and `sourcePath` optional beside it. A
// pre-C2a build refuses the unknown Path type at the schema, so a pipeline that
// writes inline content is refused at import rather than half-loaded.
// BUMP 77→78 for #1478 OR30: `delimited` joins the inline source kinds, so a
// Copy or Lookup can read a file in a folder kept with the pipeline. A pre-OR30
// build refuses the kind at the node schema, so such a pipeline is refused at
// import rather than half-loaded.
// BUMP 78→79 for #1600 OR41 C2b: `inline` (Inline rows) joins the dataset and
// inline source kinds, so a rows Copy can read rows kept in the node. A pre-C2b
// build refuses the kind at the node schema, so such a pipeline is refused at
// import rather than half-loaded.
// BUMP 79→80 for #1404 OR13 S1: the `s3` connection kind, and `copy` and
// `lookup` gain it in `connectionKinds` (their source stores), for `delimited`
// datasets on it. A
// pre-OR13 build refuses the unknown kind at the connection schema, so such a
// pipeline is refused at import rather than half-loaded.
// BUMP 80→81 for #1404 OR13 S3a: `s3` joins `copy.sinkConnectionKinds`, so a
// Copy can write a delimited object to S3. A pre-S3a build refuses a Copy whose
// sink is an s3 connection at the catalog's sink-kind check (bump 76's
// precedent), so it is refused at import rather than half-loaded.
// BUMP 81→82 for #1404 OR13 S3b: `s3` joins `delete.connectionKinds`, so a
// Delete can remove objects on S3. A pre-S3b build refuses a Delete bound to
// an s3 connection at the catalog's connection-kind check, so it is refused at
// import rather than half-loaded.
// BUMP 82→83 for #1404 OR13 S3c: `s3` joins `get_metadata.connectionKinds`
// (and its `optionalOn`), so Get metadata can read an object or folder on S3.
// A pre-S3c build refuses a Get metadata bound to an s3 connection at the
// catalog's connection-kind check, so it is refused at import rather than
// half-loaded.
// BUMP 83→84 for #1404 OR13 S3d: `s3` joins `copy_files.connectionKinds` and
// `sinkConnectionKinds`, so Copy · Files as-is runs fs → s3, s3 → fs and
// s3 → s3. A pre-S3d build refuses a Files as-is copy bound to an s3
// connection at the catalog's connection-kind check, so it is refused at
// import rather than half-loaded.
// BUMP 84→85 for #1404 OR13 S4a: the `azure_blob` connection kind, and `copy`
// and `lookup` gain it in `connectionKinds` (their source stores), for
// `delimited` datasets on it. A pre-S4a build refuses the unknown kind at the
// connection schema, so such a pipeline is refused at import rather than
// half-loaded.
// BUMP 85→86 for #1404 OR13 S4b: `azure_blob` joins `copy.sinkConnectionKinds`,
// so a Copy can write a delimited blob to Azure. A pre-S4b build refuses a Copy
// whose sink is an azure_blob connection at the catalog's sink-kind check (bump
// 81's precedent), so it is refused at import rather than half-loaded.
// BUMP 86→87 for #1404 OR13 S4c: `azure_blob` joins `delete.connectionKinds`,
// so a Delete can remove blobs on Azure. A pre-S4c build refuses a Delete bound
// to an azure_blob connection at the catalog's connection-kind check, so it is
// refused at import rather than half-loaded.
// BUMP 87→88 for #1404 OR13 S4d: `azure_blob` joins `get_metadata.connectionKinds`
// (and its `optionalOn`), so Get metadata can read a blob or folder on Azure.
// A pre-S4d build refuses a Get metadata bound to an azure_blob connection at
// the catalog's connection-kind check, so it is refused at import rather than
// half-loaded.
// BUMP 88→89 for #1404 OR13 S4e: `azure_blob` joins `copy_files.connectionKinds`
// and `sinkConnectionKinds`, so Copy · Files as-is runs to and from Azure Blob.
// A pre-S4e build refuses a Files as-is copy bound to an azure_blob connection
// at the catalog's connection-kind check, so it is refused at import rather
// than half-loaded.
// BUMP 89→90 for #1404 OR13 S4f: an `azure_blob` connection's `auth` gains
// `service_principal`, with the `tenantId`, `clientId` and `authorityHost`
// keys. A pre-S4f build refuses that auth value at the connection schema, so
// such a connection is refused at import rather than half-loaded.
// BUMP 90→91 for #1404 OR13 S5a: the `gcs` connection kind, and `copy` and
// `lookup` gain it in `connectionKinds` (their source stores), for `delimited`
// datasets on it. A pre-S5a build refuses the unknown kind at the connection
// schema, so such a pipeline is refused at import rather than half-loaded.
// BUMP 91→92 for #1406 OR15 S4a: the `mysql` connection kind, as bump 25 did
// for `postgres`. No activity lists it yet; a pre-S4a build refuses the unknown
// kind at the connection schema, so such a connection is refused at import
// rather than half-loaded.
// BUMP 92→93 for #1406 OR15 S4b: `mysql` joins `copy.connectionKinds`,
// `lookup.connectionKinds` and `get_metadata.connectionKinds`, and `table` and
// `query` datasets may live on it. A pre-S4b build refuses a Copy, Lookup or Get
// metadata bound to a mysql connection at the catalog's connection-kind check,
// so such a pipeline is refused at import rather than half-loaded.
// BUMP 93→94 for #1406 OR15 S4c: `mysql` joins `copy.sinkConnectionKinds`,
// so a Copy writes into a table on it. A pre-S4c build refuses a Copy whose sink
// is a mysql connection at the catalog's sink-kind check, so such a pipeline is
// refused at import rather than half-loaded.
// BUMP 94→95 for #1788 OR41 C6f-3b: a rows Copy's `partitionOption` gains
// Physical partitions of table, with `partitionNames`; a Dynamic range's column
// may be left empty (the primary key) and its bounds may be dates. A pre-C6f-3b
// build refuses the new option at the config schema, so such a pipeline is
// refused at import rather than read with one reader.
// BUMP 95→96 for #830: an `agent_cli` connection may declare `outputFormat:
// {format:'json-lines', answer:{type,path}}`, so an Agent task's `output` is the
// answer text and structured mode reads its fence from it. A pre-830 build strips
// the key and would run the connection with raw JSONL output, so such a connection
// is refused at import rather than run with the wrong output.
// BUMP 96→97 for #1753: Delete's session *Log mode* (`logMode`). Delete's schema
// is not strict, so a pre-1753 build strips it and writes the folder log once, at
// the end, where this build appends each line as it is deleted. Best effort
// finishes a Delete whose log could not be written with a warning, where a
// pre-1753 build fails it: an outcome, not only a log line. Reliable is the
// default and keeps the old outcome.
export const CATALOG_VERSION = 97;
// SCHEMA_VERSION 2 (#5 S8): `TriggerSchema` gained two required-nullable stored
// fields since 1 — `recurrence` (#5 S5b, which should have bumped this and did
// not: a latent import break for every pre-S5b trigger export, healed by the
// same upgrader) and `event` (#5 S8). A v1 trigger envelope carries neither
// key, so it would fail the final Zod validation on import; the registered
// v1→v2 upgrader (`portability/envelope.ts`) backfills `null` — the honest
// "never had one" value — for both, on `kind:'trigger'` envelopes only.
// SCHEMA_VERSION 3 (#5 S9): `TriggerSchema` gained the required-nullable
// stored field `window` (the tumbling-window geometry). A v2 trigger envelope
// does not carry the key, so it would fail the final Zod validation on import;
// the registered v2→v3 upgrader (`portability/envelope.ts`) backfills `null` —
// the honest "never had one" value — on `kind:'trigger'` envelopes only.
// SCHEMA_VERSION 4 (#3 G1): every exported resource gained the
// required-nullable `resourceId` (stable cross-workspace identity — the
// stored schemas require it NON-null; the export shape is nullable so the
// deterministic v3→v4 upgrader can backfill `null` = "exported before stable
// identity existed" rather than minting a random id). Unlike v1→v3 this
// touches ALL THREE kinds, including the nested `data.pipeline` +
// `data.versions[]` of a pipeline envelope.
export const SCHEMA_VERSION = 4;
