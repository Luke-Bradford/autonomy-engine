# Foundation Spec #4 — Activity library roadmap + Monitoring depth

**Status:** proposed — brainstormed + ADF-grounded 2026-07-14; pending Codex + self review.
**Scope:** the **target activity catalog** (breadth) + a prioritized build order, all riding the
Foundation Spec #1 **Activity Definition contract**; plus the **monitoring depth** items (rerun
actions, filter pane) the operator raised. This is a **roadmap/taxonomy** spec — mechanism lives
in #1 (contract/policy/secure), #2 (AI activities); this says WHAT activities exist and WHY.
**Non-goal:** re-deriving the contract; no UI (UI epic renders the palette + monitor).

## Two activity classes (from #1 D6)

- **Control activities** — **engine-evaluated pure transitions** (no connector, no I/O, no
  retry/timeout policy; DO carry security metadata). Reducer handles them natively.
- **Execution activities** — **connector-dispatched** (I/O via a connection; support policy
  retry/timeout/secure; `idempotent` flag). Driver dispatches to a connector adapter.

## Target catalog (ADF-parity + general automation + AI)

### Control (engine-evaluated)

| type | ADF analog | Notes / status |
| --- | --- | --- |
| `set_variable` / `append_variable` | Set/Append Variable | Spec #1 F6 |
| `return` | Set-pipeline-return-value | Spec #1 F6; child→parent output |
| `if` (condition) | If Condition | branch on a `${}` boolean → **`true`/`false` business-branch edges** (NOT success/failure) |
| `switch` | Switch | branch on a `${}` value → N cases |
| `foreach` | ForEach | **NEW item-based container kind** (A4/T4) — NOT the round-based `loop`; item-iteration + aggregate output + parallelism cap |
| `until` | Until | **container exists** (loop + exitWhen) |
| `wait` | Wait | pause N seconds (driver timer → event; like retry timer in #1) |
| `fail` | Fail | force-fail with a message (error-path testing) |
| `filter` | Filter | array → filtered array via `${}` predicate |
| `execute_pipeline` | Execute Pipeline | **`call_pipeline` exists** — surface as a first-class activity |

### Execution — general / IO

| type | ADF analog | Connector | Priority |
| --- | --- | --- | --- |
| `http_request` | Web | http | **shipped** |
| `webhook` | Webhook | http (wait-for-callback) | med |
| `file_read` / `file_write` / `file_copy` / `file_move` / `file_delete` / `file_list` | (GetMetadata) — **NOT ADF's Copy.** These are FILE operations. ADF's Copy activity (heterogeneous source/sink datasets + column mapping) is a different thing and is specced in `2026-08-14-foundation-data-movement.md`; #993 was filed precisely because `file_copy` read as ADF's Copy and is not | a new **`fs`/`storage` connector** (local FS first; S3/blob later via connector kinds) | **high** (the operator's "file activity, copy steps") |
| `script` / `shell` | Custom/Batch | agent-ish subprocess | med (overlaps `agent_task`) |

### Execution — AI (Spec #2)

`llm_call` (generate/extract/classify/judge/advisor) · `agent_task` (external CLI agent) ·
later: `embed`, `retrieve`/RAG (a vector connector), `classify`/`judge` as palette recipes.

### Data (heavier — later)

`copy` (source→sink datasets), `lookup`, `transform` — ADF's data-movement core. **Deferred**:
needs a dataset/linked-service abstraction we don't have; general automation + AI come first.

## Prioritized build order (A-series — activities)

Rationale: **control-flow completeness** first (real pipelines need branching/iteration), then
**file activities** (the operator's explicit ask), then breadth.

| # | Ticket |
| --- | --- |
| **A0** | **Branch/outcome model** (PREREQUISITE). **The `Edge` union is now BUILT in #1 (F1)** — `BranchEdgeSchema` = `{on:'branch', branch:'<name>'}` (label required; may also be a capped `back:true` arm), operational outcomes stay `success/failure/skipped/completion`. A0 no longer designs the schema; it must (a) implement `if`→`true`/`false` and `switch`→named case/default against it, (b) carry the chosen branch label into run state via `condition.evaluated`/`switch.evaluated` (#1 F1 deliberately did NOT invent a rival mechanism — `edgeState` currently returns `unsatisfied-terminal` for every branch edge and `settle` emits a diagnostic saying so), and (c) REPLACE `validateDoc`'s blanket branch-edge error with the real rule ("a branch edge's source must declare that branch"), which needs the ActivityDefinition contract. **NB `validateDoc` IS a gate — this row's original claim that it was "advisory" and that "the server never validates" was already false when #444 wired it, and is corrected here (#786).** It runs on the WRITE path in `createPipelineVersion`, the single funnel for the save route, git import and workspace-apply alike, and the canvas badge calls the same function so the two cannot drift. What it is NOT is a READ-time check (`pipeline-versions.ts`: "WRITE-PATH ONLY, deliberately: reads never validate"), so a version minted BEFORE a given rule existed still reaches the reducer carrying whatever that rule would now refuse — which is why the reducer's `noteInertBranch` diagnostic still earns its keep, and A0 should retire it only once it has something better for those legacy docs. |
| A1 | `if` control activity → `true`/`false` branches (`condition.evaluated` event) |
| A2 | `switch` control activity → named case/default branches (`switch.evaluated` event) |
| A3 | `until` on the existing `loop` container — document do-while semantics (expr after each round, cap-failure reason, output projection, zero-iteration) |
| A4 | **`foreach` = a NEW container kind** (item-based): `items`, `${item}` context, `batchCount`/parallel cap, deterministic per-item output aggregation + namespacing, variable rules. **Amends #1 container model.** |
| A5 | **Shared durable-wait scheduler primitive** (generalizes #1's retry timer): `timer.waitScheduled`/`timer.due` |
| A6 | `wait` (on A5) |
| A7 | `fail` (+ optional `assert`) → `node.failed` |
| A8 | `filter` — array-safe `${}` predicate (whole-expression, closed-fn, order-preserving) → `node.succeeded` outputs |
| A9 | `execute_pipeline` first-class (surface `call_pipeline`). **Carries #516's requirement (closed into this row 2026-07-22):** when real child-run execution ships, a gone **or present-but-unparseable** child pipeline version (`DocUnresolvableError`, which per #515 covers both) MUST be **classified at the `startChild` seam** — mapped to a typed `call.returned{failure}` / `node.failed{kind:'permanent'}`, or terminalized by the child run's own boot reconcile — NEVER an escaping throw: in a boot re-drive that throw would escape #508's resolve-site guard (`run/reconcile.ts`, which covers only the parent's own version) into #479's per-run catch and re-file the parent `failed` on every boot forever. **#516 SATISFIED 2026-08-12 by #796 (P3b slice 1)**, ahead of A9's authoring half: the `startChild` branch now resolves the child version through `createChildRuns.ensure`, which catches the resolver's throw and returns a TYPED refusal the executor yields as `call.returned{failure}` — alongside refusals for a cross-owner callee, an archived child pipeline, non-replay-safe params and a run-time call-depth breach. Nothing throws out of that branch, which is the property #516 asked for. (The prior note here — "verified unreachable pre-A9 … no server code creates a `parentRunId` run" — described the P3a stub and is now historical.) **#796 item 3 (2026-09-25):** a refused spawn's `call.returned{failure}` now carries `reason`, shown in the run page's Failure section. **#796 item 2 (2026-09-25):** `call.wait: false` is READ — ADF's `waitOnCompletion: false`. The node succeeds on a new `call.detached` event once its child exists and has been kicked, with no outputs (the save gate refuses declared outputs and `${}` refs to them); a spawn refusal still fails it. The child runs to its own end, including across a restart after its parent finished: the reactor returns nothing to a detached parent, #1053's `parent_terminal` freeze and #1041's never-started sweep both exempt it, and "detached" is read from the parent's bound DOC because the executor kicks before the detach is durable. Absent `wait` still waits, and the canvas checkbox now reads checked for it. CATALOG_VERSION 31. |
| A10 | **Connection secret-model split** (public vs secret config) — prerequisite for credentialed connectors. **DISPOSITION SETTLED — [`2026-07-16-foundation-unified-secret-model.md`](./2026-07-16-foundation-unified-secret-model.md) §5:** already satisfied for the single-secret connection (non-secret `config` + separate `secretRef`, public projection strips it); the only remainder is multi-secret / secret-in-`config`, deferred to the A11/A14 connectors that need it and resolved by adopting the F15 `{$secret}` marker inside `config` (not more `secret_ref` columns). Do NOT re-build the split. |
| A11 | local `fs` connector (non-secret config + server-side **allowlisted roots + path-traversal guard**) + `file_read`/`file_write` |
| A12 | `file_copy`/`file_move`/`file_delete`/`file_list` |
| A13 | `webhook` = **external-wait** (`externalWait.created`/`completed`/`expired`; run parks `waiting` until an inbound correlated+authed route appends completion; timeout/default path) |
| A14 | cloud storage connector kinds (S3/blob, secret-backed via A10) — **#1404 OR13 in slices.** S1 built: the `s3` kind (AWS and S3-compatible stores, access key + secret), a source store for `delimited` datasets in Copy and Lookup. S2 built: a `delimited` path whose file name is a wildcard (`in/2026/*.csv`) reads every matching file in that folder, in name order, on `fs` and `s3`; a partition path is the dataset's `path` parameter bound with `${}` (`formatDateTime(params.windowStart, 'yyyy/MM/dd')`). S3a built: `s3` is a Copy sink store — a rows Copy writes a delimited object (gzip optional) on a connection with Allow writes on, in one PUT or a multipart upload, whole or not at all; Append refuses an object already there. S3b built: Delete runs on `s3` — one object, or a folder's objects that match the wildcard and the modified window, with Include subfolders; Delete empty folders and a log folder are refused there (S3 has no folders). S3c built: Get metadata runs on `s3` — an object's or a folder's fields, child items, Wait until, and a delimited dataset's structure and column count; a path is a folder when a key starts with `<path>/`, and Created is always null (S3 keeps no creation time). S3d built: Copy · Files as-is runs fs → s3, s3 → fs and s3 → s3 — File or Folder, Preserve or Flatten, If file exists, Keep or Delete source, the skips and parallel copies; File list, Inline content, Merge, Move, Load Incremental, Verify and a log folder are refused there for now. S4a built: the `azure_blob` kind (Azure Blob Storage, ADLS Gen2 through its Blob endpoint, and Azurite; an account key or a SAS token as the secret), a source store for `delimited` datasets in Copy and Lookup, wildcard paths included. S4b built: `azure_blob` is a Copy sink store — a rows Copy writes a delimited blob (gzip optional) on a connection with Allow writes on, in one Put Blob or as blocks committed by one Put Block List, whole or not at all; Append refuses a blob already there. S4c built: Delete runs on `azure_blob` by S3's rules (one blob, or a folder's matches by wildcard and modified window, with Include subfolders; Delete empty folders and a log folder refused), sharing one runner (`remote-delete.ts`); an ADLS Gen2 directory entry is kept. S4d built: Get metadata runs on `azure_blob` by S3's rules, sharing one runner (`remote-metadata.ts`); Created is filled (Azure keeps a creation time), and an ADLS Gen2 directory is a folder, even an empty one. S4e built: Copy · Files as-is runs with `azure_blob` at either end, to and from fs, s3 or azure_blob, by S3d's rules, sharing one runner (`remote-files-copy.ts`); an ADLS Gen2 directory is not a file. S4f built: `azure_blob` signs in as a service principal (Auth: Service principal, with Tenant ID, Client ID and an optional Sign-in endpoint for a national cloud; the client secret is the connection secret), by Entra ID's client-credentials grant, its token cached until five minutes before expiry. S5a built: the `gcs` kind (a Google Cloud Storage bucket, or an emulator through its endpoint; a service account's JSON key file is the secret, whose private key signs an RS256 JWT exchanged at its `token_uri` for a read-only token, cached until five minutes before expiry), a source store for `delimited` datasets in Copy and Lookup, wildcard paths included. GCS writes, Delete, Get metadata and Files as-is, and SFTP, follow. |
| A15 | `script`/`shell` (or fold into `agent_task`) |
| **A16** | **`webhook` typed-output + callback contract (Round-3, HITL).** **SPLIT — inbound half LANDED, outbound half deferred.** The **inbound** half (built): the inbound authed/replay-protected callback payload is validated at the HTTP boundary against the webhook's declared **`config.outputs`** (reusing the generic F13 contract — no separate `outputSchema` field, since `validateRefs` already type-checks `${nodes.webhook.output.decision}` against `config.outputs`) → carried on `externalWait.completed.outputs` so the ref resolves downstream (ADF `reportStatusOnCallBack`). Unblocks human-approval: the callback URL is retrievable via `GET /api/runs/:id/external-waits`. **OWNER-SIDE SURFACE AS BUILT (2026-08-01, #900):** "retrievable" meant retrievable by an API caller only — nothing in the web app called that route, so the Monitor said `waiting (callback)` and offered no way to find the URL, and the human-approval case this row exists for was reachable only through `curl`. The run monitor now lists each pending wait with its parked node named, its expiry, and the declared-`config.outputs` contract its body must satisfy (read off `outputContract`, so the description cannot drift from what `checkInboundOutputs` enforces); the path is revealed on demand because the token in it is a capability, not an identifier. **COMPLETING THE WAIT AS BUILT (2026-08-05, #901):** the row above deferred this because the only primitive was the anonymous callback route, whose fail-closed identical-404 discipline is right for an untrusted prober and actively unhelpful to the run's owner. It is now a SECOND DOOR onto the same settle, not a second settle: `POST /api/runs/:id/external-waits/complete` is owner-scoped through the run (`requireOwned`), RE-DERIVES the capability token server-side — so the token never reaches the browser at all, which is the reason this exists rather than the SPA POSTing the revealed path — and hands it to the very completer the anonymous seam uses. The two differ only in DISCLOSURE, which is a property of the CALLER rather than of completing: an owner is told `already completed` (409), `expired` (410) or which declared field failed (422 `external_wait_payload`, through the central error handler so the reason survives), while the anonymous seam keeps collapsing every one of those to an identical 404. The request body pins `attemptId` as a CAS basis (#904's shape), so a body composed for the attempt the operator was looking at is refused rather than silently settling a re-parked successor; `payload` is required with NO default, so an absent body cannot be manufactured into "completed with no outputs". The monitor grows a **Complete wait** editor beside the URL, whose draft is held ABOVE the wait-epoch remount so an unrelated wait settling cannot discard half-typed input. The anonymous seam is behaviourally UNCHANGED (it still awaits the resumed drive; the owner route answers 204 the moment the wait is durably settled and drives in the background, per the rerun route's convention). Its non-conforming `422`/`404` error bodies are deferred, deliberately: its clients are external callers, not `apiFetch`. A webhook's declared outputs rendered NOWHERE in the drill-in — the monitor's fold set `outputValues` only from `node.succeeded`, which a parked node never emits, and the panel gates its whole Outputs section on that field — so the payload this row's whole inbound half exists to deliver was invisible on every completion, `curl` or in-app, since A16. Found while building this, filed as #911, FIXED 2026-08-05: `externalWait.completed` now records its `outputs` onto the row (defaulted to `{}` for a pre-A16 event, agreeing with `onExternalWaitCompleted` rather than inventing a third answer), and the e2e asserts the value on the PANEL instead of off the raw event log. The **outbound** half (deferred → follow-up issue): injecting a `callBackUri` + correlation token into an OUTBOUND trigger would require this `kind:'control'` node to perform outbound HTTP I/O, against the #1 D6 no-connector-I/O invariant — it needs its own control-vs-execution disposition and does not block the HITL use-case. |
| **A17** | **`until`/loop wall-clock `timeout`** (ADF parity) — a duration bound alongside the bounce-cap count, so a long human/external loop is time-bounded (consumes the #5 S1 alarm). |

Data activities (`copy`/`lookup`/`transform`) get their own spec if/when a dataset abstraction is
justified — not in this foundation set.

## Monitoring depth (the operator's monitor asks)

These extend UI-epic Monitor (U10–U12) + #1 audit; listed here so they're not lost:

- **Rerun actions** — rerun (same version) + **rerun-from-failed** (Spec #1 F11/F12 + RS
  sub-spec) exposed as Monitor buttons; "may incur cost" warning for billed activities (#2).
- **Filter pane** — ADF-style: by pipeline, status, time range, trigger, annotations/tags
  (#1 pipeline props); saved views. (UI-epic U10 tabs → concrete filters.)
- **Activity-level drill-in** — per-node input/output/error/usage/cost (#2 metering), retry
  history (#1 attempts + `node.retryScheduled` events). **Duration SHIPPED 2026-08-01 (#867)** as a
  per-attempt span derived from the event log's append stamps — the gantt (U12a) is a separate,
  still-unbuilt rendering of the same fact. **Usage/cost + TOOL CALLS SHIPPED 2026-08-01 (#866)**,
  folded per node from `activity.metered`/`activity.toolCalled` through the same fail-closed
  accumulator the run-level projection uses; the per-run/rollup consumption surface is a separate,
  still-unbuilt slice (U27). Input shipped 2026-09-26 (#890, `node.dispatched.input`, with the applied parameters on `.params` — see the UI spec's U24 AS BUILT rows).
- **Run-cost surfacing** — the #2 run-cost projection shown per run + pipeline rollup.
- **Alerts** — ADF's elapsed-time metric analog (#1 pipeline `policy`); a run-exceeds-
  duration or run-failed notification. Built by #1402: `2026-11-30-foundation-alerts.md`.

## How it hangs together

- Every activity here is an entry in the **#1 ActivityDefinition contract** (control vs execution
  path). The palette (UI U5) + properties panel (UI U7) read the contract; no per-activity UI code.
- Control activities lean on existing engine machinery (containers for foreach/until, `call_pipeline`
  for execute_pipeline, the #1 timer pattern for wait).
- File/storage introduces a **new connector kind** (`fs`/`storage`) — the first non-http/LLM
  connector, exercising the #1 "connection config non-secret for every kind" revisit (deferred req
  from P3) for credentialed storage (S3 keys etc.).

## Codex-hardened CORE (folded)

- **Branch model is a prerequisite (A0); the unified `Edge` union is OWNED BY #1 (T3), A0 only
  implements `if`/`switch` against it.** `if`/`switch` must NOT overload
  `success/failure` for business routing (poisons success-semantics + monitoring). Add named
  **branch** edges (`on:'branch', branch:'<name>'`); `if`→`true`/`false`, `switch`→case/default.
  Operational `success/failure/skipped/completion` stay for activity outcome. This extends #1's
  `EdgeOnSchema` — do A0 before F1's skipped work settles, and reconcile pipeline-success semantics.
- **`foreach` is a NEW container kind, not the loop.** The existing `loop` container is round-based
  over the same children (clears outputs each round, `exitWhen`) — that's `until`. `foreach` is
  **item-based**: `items` array, `${item}` context, parallel `batchCount`, deterministic per-item
  output aggregation + per-item namespacing, and #1's parallel-variable-mutation reject applies.
  - **BUILD SPLIT — A4a SHIPPED 2026-07-17 (sequential), A4b SHIPPED 2026-07-23 (parallel, #566
    closed; slice 1 `fd3ecc6` + slice 2 `3ed6616`).** A4a is
    the SEQUENTIAL foreach: `round` doubles as the item index, one item per round, reusing the loop's
    `resetContainerRound`→`resetNodes` machinery; `${item}` seeded per-dispatch via `foreachItemOf`;
    the order-stable `{ results }` aggregate (`${nodes.<foreach>.output.results}`) accumulated on
    `ContainerRunState.results` (partial on a fail-fast child failure); zero-item → immediate success.
  - **A4b SHIPPED SHAPE (two slices).** Slice 1 = intra-run concurrent dispatch (the driver pump
    multiplexes adapter streams so >1 dispatched node progresses per run). Slice 2 =
    `ContainerSchema.batchCount` (foreach-only, `1..50`; absent/`1` = sequential, byte-identical to
    A4a — pinned by a log-equality test). Each in-flight item i's body-node state lives under
    `<nodeId>@<i>` instance keys in `state.nodes`/`outputs`/`branches`; events carry the instance key
    in the EXISTING `nodeId` field (no event-union change — bound logs re-fold unchanged);
    `instance-key.ts` is the ONE grammar (build/parse/strip + `resolveDocNode`, exact-id-first so
    legacy sequential docs with literal `@` ids keep working), shared by reducer, server lookups, and
    the web run view. Save-time refusals (+ runtime mirrors for legacy immutable rows the validator
    never saw): `batchCount` on loop/stage; `batchCount >= 2` with a back-edge touching the body; any
    doc id containing `@`. Fail-fast doom: first blamed item dooms the container — no new items
    start, non-in-flight instances flip to `skipped` (recorded in `doomed.flipped`), `retry_pending`
    holds are CANCELLED to terminal failure (no fresh billable attempt whose result doom discards),
    in-flight work drains; a doom-truncated item keeps its null `results` hole (failure `results` are
    full-length null-holed — deliberately different from sequential's prefix shape, both pinned).
    `recoverInFlight` re-derives per-item dispatches on crash recovery. **F5c
    parallel-variable-mutation reject lands WITH the variables work (F5a)** — variables do not exist
    yet, so there is nothing to reject (#566's own scope note; #566 closed with that disposition).
    **Static-checker limitation (#567):** `${nodes.<foreach>.output.results}` downstream and precise
    `items` dominance draw an ADVISORY save-time false-reject — container ids are not first-class
    producers in `computeGraph`/`outputsById` (a pre-existing loop/stage gap); the RUN path resolves
    them correctly. Canvas authoring of the `foreach` kind is browser-gated → part of the UI epic.
- **`webhook` is external-wait, NOT a timer.** `wait` = a scheduled `timer.due`. `webhook` **parks
  the run `waiting`** until an inbound, **correlated + authed + replay-protected** HTTP route
  appends `externalWait.completed` (or `expired` on timeout). Distinct suspend/resume source; both
  reuse the shared durable-wait primitive (A5) but with different event families.
- **Control activities are engine-evaluated but STILL emit durable events** — no silent projection
  mutation in `settle`. `condition.evaluated`, `switch.evaluated`, `variable.set`, `node.failed`
  (fail), `node.succeeded`+outputs (filter): the decision/output is a fact in the log before the
  downstream walk depends on it (state = fold(events)).
- **Array `${}` (filter/foreach.items) stays within the INERT model:** whole-expression predicates
  only, closed-fn allowlist, no rescanning / side-effects / wall-clock, stable ordering;
  `${item}` with save-time validation; `filter` preserves input order.
- **Storage exposes the connection-secret model immediately** — so the secret-config split (A10)
  lands **before** any credentialed connector. Local `fs` is allowed earlier only if scoped to
  non-secret config + **server-side allowlisted roots + path-traversal guard**.

## Non-goals

- ~~No dataset/linked-service data-movement abstraction (defer `copy`/`lookup`/`transform`).~~
  **RETRACTED 2026-08-14 by operator decision #993** — ADF-grade data movement (heterogeneous
  source/sink + column mapping) is the intent, and it is specced in
  `2026-08-14-foundation-data-movement.md` (the M-series). `transform` alone stays deferred, and is a
  non-goal *of that spec* with its reason stated there.
- No alerting/notification system here (own spec: `2026-11-30-foundation-alerts.md`). No UI.

## Open questions (for Codex / review)

1. `foreach`/`until` — extend the existing loop **container**, or add distinct control activities?
   (Leaning: formalize on the container — reuse the proven walk.)
2. `wait`/`webhook` timers — reuse the #1 driver-timer→event pattern (same as retry) — confirm one
   mechanism, not three.
3. ~~File/storage connector: local-FS-only in v1 (self-host) with S3/blob as later connector kinds,
   or design the storage abstraction up-front?~~ **ANSWERED 2026-08-14** — local `fs` shipped first
   (A11), and the storage abstraction is now designed up-front as the dataset layer in
   `2026-08-14-foundation-data-movement.md` §2. Stores are ordinary `ConnectionKind`s; the *shape* of
   a thing in a store is a `dataset`.
4. `script`/`shell` vs `agent_task` — one subprocess activity or two?
