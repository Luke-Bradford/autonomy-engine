# Transformations: per-row expressions in Copy, and a Transform activity (2026-12-01)

**Status:** spec (OR16, #1407). The build tickets in §9 follow it. The operator approves it, and changes to it go through a PR.

**Asked for by the operator (product review, 2026-09-30):** row-scoped expressions in copy mappings (`${row.price * row.qty}`) and row filtering; a `transform` activity with filter, derive, select and rename, join, aggregate, sort and dedupe, run by pushing SQL down to a database or in a local engine (DuckDB named as a candidate); a visual step list that compiles to SQL, with a preview per step; memory and size bounds.

**Amends:**

- [`2026-08-14-foundation-data-movement.md`](2026-08-14-foundation-data-movement.md), Non-goals: "`transform` / data-flow authoring" stops being a non-goal. The reason given there still holds, and this spec keeps to it: studio does not imitate Mapping Data Flows' Spark runtime. It compiles a short step list to SQL and runs it on a database or an embedded engine (§4).
- [`2026-10-08-activity-catalogue.md`](2026-10-08-activity-catalogue.md) §2: Transform joins *Move & transform* as a palette item (D2).

**Measured baseline:** origin/main `bc5239b7`, `CATALOG_VERSION` 92.

- A Copy mapping row reads a `source` column **or** an `expression` (`catalog/copy-config.ts`, the XOR). The reducer substitutes `${}` once per dispatch, so an `expression` is **one constant for every row** (`shared/src/datamove/pump.ts`, `constantPlan`; data-movement spec, end of §13).
- A Copy has no row filter. The only way to drop or reshape rows is SQL in a `query` source, which works only on a database.
- The `${}` language has no infix operators: `row.price * row.qty` is written `mul(row.price, row.qty)`, and `infixOperatorHint` (`engine/expr.ts`) already tells an author so.
- One precedent exists for an expression evaluated **after** dispatch, against values the reducer never saw: `llm_call.tools`. The reducer skips that subtree (`prepInput` in `engine/reduce.ts`), save scans it with its own scope (`scanLlmToolRefs`), and the adapter evaluates it with `evalToolExpression` (`engine/params.ts`) against an env that binds only the tool's arguments.
- Store kinds that hold rows: `fs`, `sqlite`, `postgres`, `mysql`, `s3`, `azure_blob`, `gcs`. Dataset kinds: delimited, excel, table, query, json, jsonl, parquet, inline. A saved dataset names its own connection (`DatasetSchema.connectionId`).
- OR10 (#1401) previews and Import schema are built on each store's own read-only reader. No embedded analytic engine is a dependency today. `better-sqlite3` is the only native addon.

---

## 1. Decisions in one place

| # | Decision | Section |
|---|---|---|
| D1 | A Copy mapping `expression` that references `${row.<column>}` is a **row expression**: evaluated once per row by the pump, with the same parser and closed function catalogue. An expression with no `row` reference stays one constant per dispatch, so every saved Copy runs unchanged. | §2 |
| D2 | **Transform** is a new palette item in *Move & transform*, type `transform`. It reads named input datasets, applies an ordered step list and writes to a sink exactly as Copy does. It is a new verb (catalogue §1 rule 1), not a Copy option. | §3 |
| D3 | Seven step kinds: Filter, Derive, Select, Join, Aggregate, Sort, Dedupe. Column names are always literal; values come from `${}` row expressions. | §3.3 |
| D4 | Steps compile to **one SQL statement**. *Engine* Auto runs it on the inputs' database when they all share one, and in an embedded **DuckDB** otherwise. Studio's own readers feed DuckDB, and DuckDB's own file and network access is off. | §4 |
| D5 | The Steps tab is a step list with each step's output columns and a **preview per step**. A local preview runs on a sample and says so. | §5 |
| D6 | Every size has a limit, a default and a workspace setting: engine memory, threads, spill space, input rows and bytes, step counts and preview sizes. | §6 |

---

## 2. Row expressions in Copy

### 2.1 The `row` root

A new reference root, `row`, valid only in a Copy's mapping `expression` and its *Keep rows where* field (§2.6), and in Transform steps (§3.3).

| Form | Value |
|---|---|
| `${row.price}` | The source row's `price` column, as the reader produced it (§2.4). |
| `${row['unit price']}` | A column whose name is not a plain identifier. |
| `${mul(row.price, row.qty)}` | Any function from the closed catalogue, nested as today. |
| `${concat(row.first, ' ', row.last)}` or `"${row.first} ${row.last}"` | Whole-value and interpolated modes both work. Interpolated is always a string, as everywhere else. |
| `${mul(row.price, params.vatRate)}` | Run-scope references mix with `row` (§2.2). |

Column lookup is case-insensitive with an exact match first, the rule `planColumns` already applies to `source`, through the same `indexSourceColumns` resolver. A name that matches two columns loosely and neither exactly is refused, as a `source` is.

The ticket's `${row.price * row.qty}` is not valid: the language has no infix operators (Q3).

### 2.2 When it is evaluated

A row expression is **deferred**, in the way `llm_call.tools` is:

1. **Save.** `validateDoc` finds every mapping `expression` that references `row`. It scans those with `row` in scope and checks the column names against the source's declared columns (§2.3). The rest of the config is scanned as today.
2. **Dispatch.** The reducer does **not** substitute a row expression. It leaves the text in `preparedInput` unchanged. It also resolves every non-`row` reference the expression uses (`params`, `vars`, `global`, `nodes.<id>.output`, `run`, `pipeline`, `trigger`, `item`) and stores those values beside it as `rowScope`: only the paths used, pruned. This happens in the reducer, so the values are in the event log and a replay gives the same run.
3. **Run.** The pump parses each row expression once. For every row it evaluates the expression against an env whose `ctx` is the `rowScope` snapshot and whose `row` binding is that row. This is a new `evalRowExpression(expression, rowScope, row)` beside `evalToolExpression` in `engine/params.ts`, with the same rules: whole-value checks, a fresh budget per row, no I/O.

The inert rule holds: a cell whose text is `${...}` is a value, never re-read as an expression.

A row expression does not change `mapping[].expression`'s stored shape. An expression without `row` takes today's path, so no stored pipeline changes meaning. `CATALOG_VERSION` bumps once in TR1, because a pre-TR1 build would refuse `row` at save and would fail an imported doc that uses it, rather than run it wrongly.

### 2.3 Save-time checks

- The source's declared columns are its dataset's `columns` (or the inline Table's after *List columns*). When the source declares columns, an unknown `row.<name>` is refused: "`row.qty`: the source declares no column `qty` (columns: id, price, quantity)."
- When the source declares no columns (a query, or a file never given a schema), names cannot be checked. Save accepts them and the Mapping tab shows an advisory: "The source declares no columns, so `row.qty` is checked when the copy runs." At run time a missing column fails the row as §2.5 says.
- `row` anywhere else is refused with its scope: "`row` is only valid in a Copy mapping expression, its Keep rows where, or a Transform step."
- `row` inside a ForEach still allows `item`. A `filter`/`map` lambda's own `${item}` shadows the ForEach one, as today.

### 2.4 Types

`row.<column>` has the type of the column as declared:

| Declared column type | Expression type | Value |
|---|---|---|
| integer, number | number | A JavaScript number. A value past 2^53, or a store's arbitrary-precision numeric, arrives as its decimal string, typed string. |
| boolean | boolean | |
| string | string | |
| date, timestamp | string | ISO 8601 text, which the date functions read. |
| binary | — | Refused at save: no function reads bytes. |
| not declared | any | Checked by the function at run time. |

The result is coerced into the sink column's `type` through the pump's existing matrix (`coerceValue`), exactly as a `source` column is.

### 2.5 A failure on one row

An expression that throws on a row (a wrong type, a missing column, `div` by zero, a budget overrun) is a **cell failure** with code `expression_failed` and the function's message. It is handled like a coercion failure, with nothing new to learn:

- *On error* Null writes null to that cell;
- *On error* Fail makes the row incompatible: *Skip incompatible rows* skips and logs it, otherwise the copy fails `permanent` naming the row number, column and reason.

The session log records it as any other incompatible row.

### 2.6 Keep rows where

A Copy in Rows mode gains **Keep rows where** (`rowFilter`), at the top of the Mapping tab:

- a whole-value `${}` that returns a boolean, for example `${and(greater(row.qty, 0), not(equals(row.status, 'void')))}`;
- evaluated per row, **before** mapping;
- `true` keeps the row; `false` or null drops it, and drops are counted, not logged;
- a non-boolean result, or a throw, is a cell failure (§2.5) on a column named `(Keep rows where)`, so *Skip incompatible rows* decides;
- empty keeps every row (absent is today's behaviour).

**Outputs:** a new `rowsFiltered` (number) beside `rowsRead`, `rowsWritten` and `rowsSkipped`. `rowsRead` still counts every row read.

**Load Incremental:** the new watermark is the highest value **read**, not the highest copied. A row a filter drops is not read again by the next run.

The filter runs in the pump, not in the source. Pushing it into a database query is a Transform's job (§4.1), or the author's in a Query source.

### 2.7 Preview

`POST /api/datasets/copy-preview` (OR10) evaluates row expressions and *Keep rows where* on the preview rows, through `evalRowExpression`. A non-`row` reference has no value before a run. Preview asks for one (*Preview value for params.vatRate*), as Query bind values do (C1q-c). A dropped row shows greyed with "Dropped by Keep rows where". A failing cell shows its `expression_failed` reason.

### 2.8 Cost

Each row pays one evaluation per row expression. The catalogue's own bounds apply per row: `MAX_EXPR_DEPTH`, `MAX_ARRAY_ELEMENTS`, `MAX_ARRAY_ELEMENTS_TOTAL`. The time is part of the activity timeout. There is no separate cap: a Copy that is slow because of its expressions is a Copy that should be a Transform.

---

## 3. The Transform activity

### 3.1 Palette and tabs

*Move & transform* → **Transform**, type `transform`. Tabs: **General · Inputs · Steps · Sink · Settings · User properties.**

Why a new item: catalogue rule 1 says the palette names the verb. Copy moves rows one to one; Transform joins, groups and reshapes, so a run can write fewer, more or different rows than it reads. Folding it into Copy would put a join behind a Copy toggle. Copy keeps its row expressions and filter (§2) for the one-to-one case.

### 3.2 Inputs

The Inputs tab is a table: **Name · Dataset · Parameters**.

- **Name:** a short alias, `^[a-z_][a-z0-9_]{0,30}$`, unique in the node. Steps name inputs by it. At most 8 inputs.
- **Dataset:** a saved dataset, literal in v1. Steps compile against the dataset's declared columns, so a dataset chosen by `${}` could not be checked at save.
- **Parameters:** the dataset's own parameters, each ⓕ, as on Copy (`datasetParams`).
- **Columns:** an input must declare its columns. A dataset with none shows "Import schema on the dataset first" and *Import schema* as a button (OR10's route).
- **Primary input:** the first row is where the step list starts. Other inputs enter through Join.

**Stored as** `Node.datasetIds.inputs: [{ name, id }]` beside `datasetIds.sink`, with `Node.datasetParams.inputs: { <name>: {...} }`. The ids are first-class fields so the four portability sites remap them (the reason `datasetIds` exists). A site that misses the new key drops it, and Transform then refuses at dispatch: the fail-closed direction, as `connectionIds.log` chose. Each input's connection is its dataset's own `connectionId`. The readiness gate checks every one, and the sink's.

Inline inputs (Table, Query and Inline rows on the node) are a follow-up, not v1.

### 3.3 Steps

`config.steps` is an ordered list. Each step reads the previous step's output (the first reads the primary input) and produces a table with known columns. Every step has `id` (stable, for preview and errors), `kind`, an optional `description` and its fields:

| Kind | Fields | Output columns |
|---|---|---|
| **Filter** | `condition`: a whole-value row expression returning boolean. | Unchanged. Rows where it is false or null are dropped (SQL's `WHERE`). |
| **Derive** | `columns`: rows of **Name** (literal) · **Value** (row expression). A name that exists replaces that column in place. | Input columns plus new ones, in order. |
| **Select** | `columns`: rows of **Column** · **Rename to** (optional), both literal. | Only the listed columns, in list order, renamed. |
| **Join** | `input` (another input's name), `type` Inner · Left · Right · Full, `on`: rows of **Left column** · **Right column**, equality only. | Left columns, then right columns. A right column whose name is taken is renamed `<input>_<column>`; the Steps tab shows the rename. |
| **Aggregate** | `groupBy`: columns. `aggregates`: rows of **Name** · **Function** (`count`, `countDistinct`, `sum`, `avg`, `min`, `max`) · **Column** (optional for `count`). | Group-by columns, then aggregates. No group-by gives one row. |
| **Sort** | `by`: rows of **Column** · Ascending/Descending · Nulls first/last. | Unchanged, ordered. Order reaches the sink only when the sink keeps order (a file; a table does not). |
| **Dedupe** | `keys`: columns (empty means the whole row). `keep` First · Last, by `orderBy` rows as Sort's (required when a key is set). | Unchanged; one row per key. |

Limits: 50 steps, 100 derived columns per Derive, 20 join pairs. All in §6.

**Column names are literal**, never `${}`, the rule the data-movement spec §8 sets for every identifier. The generator quotes them through the existing identifier quoting (`connectors/sql-identifier.ts`), never by splicing text.

**Types flow through the steps at save.** Each step's output columns and types are computed from its input's: Derive takes the expression's type, Aggregate's `count` is integer and `avg` is number, and so on. So a later step's reference to a column dropped or renamed earlier is refused at save, naming the step: "Step 4 (Aggregate): no column `qty` — step 3 (Select) renamed it to `quantity`."

**Step expressions** are row expressions (§2) with one more limit: only functions that have a SQL translation are offered (§4.4). A function without one is refused at save with "`split` cannot run inside a Transform step; use it in a Copy mapping or ask for it to be added." Non-`row` references become bound parameters at dispatch, from a `rowScope` snapshot as in §2.2. They are never SQL text.

### 3.4 Sink

The Sink tab is Copy's, unchanged: connection, dataset or inline Table, write behaviour (append, overwrite, truncate, upsert with key columns), pre-copy script, batch size, auto-create, file formats. The writer is the same code: the result rows go through the pump's sink half.

There is no Mapping tab. The last step's columns go to sink columns **by name** (case-insensitive, as auto-map), coerced through the pump's matrix. A Select step is how you rename or drop. *Auto-create* creates the table from the last step's columns and types. Save warns about sink columns nothing writes, and refuses a non-nullable one with no default, as Copy's advisory does.

### 3.5 Outputs

| Output | Type | Meaning |
|---|---|---|
| `rowsRead` | JSON | Rows read per input, `{ "orders": 120000, "customers": 4100 }`. On the Database engine, `null` per input: the database reads them. |
| `rowsWritten` | number | Rows the sink wrote. |
| `rowsSkipped` | number | Rows the sink refused under *Skip incompatible rows*. |
| `engine` | string | `database` or `local`. |
| `engineReason` | string | Why Auto chose it: "all inputs are on PostgreSQL connection warehouse", or "inputs are on two connections". |
| `sql` | string | The statement run, with parameters as placeholders, never values. Withheld on a secure node. |
| `spilledBytes` | number | Local only: bytes DuckDB wrote to its spill folder (0 on Database). |
| `durationMs` | number | |

### 3.6 Failures

| Case | Kind | Code |
|---|---|---|
| The steps no longer compile (a dataset's columns changed since save) | `permanent` | `transform_compile`, naming the step |
| An input over its row or byte cap (§6) | `permanent` | `transform_input_too_large` |
| DuckDB out of memory after spilling | `permanent` | `transform_memory` |
| Spill folder full | `permanent` | `transform_spill_full` |
| A database error while running the statement | as the store's reader classifies it today | the store's codes |
| Sink errors | as Copy | Copy's codes |
| Activity timeout, cancel | as today | `timeout`, `cancelled` |

A Transform is idempotent only when its sink write is (overwrite, truncate, upsert). The retry policy stays the author's, as for Copy.

---

## 4. Engines

`config.engine`: **Auto** (default) · **Database** · **Local**. The Settings tab shows the field and, below it, which engine Auto chose for the current inputs and why.

### 4.1 Database (push-down)

Auto picks Database when **all** of these hold:

- every input is a `table` or `query` dataset;
- they are all on **one** connection, of kind `sqlite`, `postgres` or `mysql`;
- every step compiles in that dialect (§4.4).

The steps compile to **one** `SELECT`, a chain of CTEs (`WITH s1 AS (…), s2 AS (…) SELECT … FROM s7`). A `table` input is `SELECT <columns> FROM <schema>.<table>`. A `query` input is its SQL as a CTE, with its bind values renamed per input (`:orders__since`) through the shared placeholder scanner, so two inputs' `:since` cannot collide.

The statement runs as a **query source** through that store's existing read-only reader: SQLite opened read-only, PostgreSQL inside `BEGIN READ ONLY`, MySQL inside a read-only transaction. It has the reader's batching, query timeout and cancel. The rows stream into the pump and the sink. So push-down adds a compiler, not a new reader. The database does the joining and grouping, and nothing is loaded into studio's memory but one batch.

Choosing **Database** when the rule fails is refused at save with the reason. The sink may be anywhere, including the same database.

### 4.2 Local (DuckDB)

Auto picks Local otherwise: files, inputs on two connections, inline rows, or a mix.

- **Library:** DuckDB through its official Node client (the duckdb node-api package), a native addon with prebuilt binaries for Linux x64 and arm64, macOS arm64 and x64, and Windows x64. It is loaded lazily on first use. A platform with no binary disables *Local* with the reason, by catalogue rule 3.
- **One database per attempt:** in memory, with its spill folder at `<data dir>/transform-spill/<runId>-<nodeId>-<attempt>/`, removed when the attempt ends and swept at boot.
- **Locked down at open**, before any statement: `memory_limit`, `threads`, `temp_directory` and `max_temp_directory_size` from §6; `enable_external_access = false` (no file, URL or `ATTACH` access); `autoinstall_known_extensions = false` and `autoload_known_extensions = false`; then `lock_configuration = true`, so nothing later can change them.
- **Loading inputs:** each input is read through **the reader Copy uses for that dataset**, in `COPY_BATCH_ROWS` batches, and appended into table `in_<name>` with DuckDB types from the declared columns. So `fs` roots confinement, S3, Blob and GCS credentials, Excel sheets, the delimited dialects and session logs all work unchanged. DuckDB never opens a file or a network connection itself. Loading counts rows and bytes against §6's caps and stops at the cap.
- **Running:** the compiled statement runs on that DuckDB. Its result streams in chunks into the pump and the sink.
- **Cancel and timeout:** `ctx.signal` interrupts the DuckDB connection, then the database is closed and the spill folder removed.
- **Event loop:** DuckDB runs queries on its own threads and the client is asynchronous, so a long aggregate does not block the server. No worker tier is needed.
- **Concurrency:** a pool of its own, `TRANSFORM_LOCAL_CONCURRENCY` (default 2). Worst-case memory is that number times the memory limit, which the Settings page states.
- **Docker image:** the DuckDB binary ships in the image as `better-sqlite3`'s does. TR6 measures the size it adds and records it in the packaging doc.

Why not let DuckDB read Parquet and CSV files itself, which is faster? Its own readers would bypass the `fs` roots check and the cloud credential model, and would parse files differently from Copy. A later slice can let DuckDB read a local Parquet or CSV file directly, after studio's confinement check has resolved the path. It is listed as a follow-up.

### 4.3 What each engine is for

| | Database | Local |
|---|---|---|
| Inputs | Tables and queries on one SQL connection | Any dataset kind, any mix |
| Data moves through studio | Result rows only | Every input row, then result rows |
| Memory | The database's | §6 limits, spill to disk |
| Preview | Exact, on the real data | On a sample (§5.3) |

### 4.4 SQL translation of `${}` functions

Each function in the closed catalogue may carry a translation per dialect (`sqlite`, `postgres`, `mysql`, `duckdb`). Only translated functions are offered in a step. The first set:

- **Logical and comparison:** `and or not equals greater greaterOrEquals less lessOrEquals if`;
- **String:** `concat substring replace trim toLower toUpper startsWith endsWith indexOf length`;
- **Conversion:** `string int float bool coalesce`;
- **Math:** `add sub mul div mod min max`;
- **Date:** `addDays addHours addMinutes addSeconds startOfDay startOfMonth dayOfWeek dayOfMonth formatDateTime` (the catalogue's format tokens only).

A translation must give the **same result** as the JS evaluator, including null, empty string, integer division and 0-based `substring`. Where SQL differs, the translation wraps it (for example `concat` treats null as empty text, so the translation wraps each argument in `COALESCE(…, '')`). A **conformance test** runs every translated function over a fixture of edge values through the evaluator and each dialect, and compares the results. A mismatch fails CI. A function whose result cannot be matched in a dialect has no translation there, and Auto falls back to Local.

Literals and run-scope values in a step reach SQL as **bound parameters**, never as text. Column names reach it quoted. So no `${}` value can become SQL.

---

## 5. The Steps tab and preview

### 5.1 Layout

The Steps tab is a two-column panel:

- **Left: the step list.** One row per step: its number, kind icon, a one-line summary ("Join customers on customer_id = id, Left"), and its output column count. A row with a problem shows it in red with the count of issues. *＋ Add step* opens the seven kinds. Steps reorder by drag and by keyboard (Alt+↑/↓), and each has Duplicate, Disable and Delete. A disabled step is skipped by the compiler and stays in the doc.
- **Right: the selected step.** Its form (the fields in §3.3), then **Columns**: the step's output columns and types, new or renamed ones marked, then **Preview**: that step's first 100 rows.

Column fields (`[▾ columns]`) offer the columns of the step's input, so a name is picked, not typed. Value fields are row expressions with the expression picker, which lists `row.<column>` entries for the step's input columns.

A read-only **SQL** view (a toggle beside Preview) shows the statement up to the selected step, for the engine Auto chose, with parameters as placeholders. It helps an author check the result and learn the mapping; it cannot be edited (Q2).

### 5.2 Compiling

Steps compile in shared code, so the web and the server use one compiler:

1. `config.steps` is parsed by the step schemas (`shared/src/transform/steps.ts`).
2. Column types flow through the steps (§3.3) into a **plan**: one node per step with its input and output columns.
3. A **SQL generator** per dialect turns the plan into the CTE chain. Each step kind is one CTE.

Save runs steps 1 and 2 and refuses what they refuse. Step 3 runs at dispatch and in preview. A plan the generator cannot render for the chosen engine is refused at save too.

### 5.3 Preview per step

`POST /api/transforms/preview` takes the node's inputs, steps and engine, a `stepId`, and preview values for non-`row` references. It answers that step's columns and first 100 rows.

- **Database engine:** the statement up to that step with `LIMIT 100`, through the same read-only reader. It is exact, because it runs on the real data.
- **Local engine:** a preview DuckDB with its own lower limits (§6), loaded with the **first 10,000 rows of each input**. The answer carries `sampled: true`. The tab says: "Showing results over the first 10,000 rows of each input. Joins and totals can differ in the run." A loaded sample is cached for 5 minutes, keyed by dataset, its last change and its parameter values, so clicking between steps does not read the inputs again.
- **Gate and pool:** preview's existing gate, pool (`PREVIEW_CONCURRENCY`) and 60-second backstop. Every preview appends a `store.previewed` audit event per input read, as OR10's do.
- **Errors** name the step: a compile error, a cell that cannot be computed, or a read failure, as Copy preview shows them.

OR10's dataset and Copy previews stay on the stores' own readers. DuckDB is the preview engine for Transform only.

---

## 6. Memory and size bounds

Every limit has a default, a workspace setting, and a per-node override that may only lower it.

| Limit | Default | Workspace setting | When it is hit |
|---|---|---|---|
| Local engine memory | 1 GiB | *Transform memory limit* | DuckDB spills to disk; past spill, `transform_memory` |
| Local engine threads | 2 | *Transform threads* | — |
| Spill space per attempt | 10 GiB | *Transform spill limit* | `transform_spill_full` |
| Local transforms at once | 2 | *Local transforms at once* | The next waits for a slot, logged as a progress line |
| Rows per input (Local) | 10,000,000 | *Transform max input rows* | `transform_input_too_large`, naming the input |
| Bytes per input (Local) | 2 GiB, measured as Copy measures `bytesRead` | *Transform max input size* | `transform_input_too_large` |
| Inputs per Transform | 8 | — (schema) | Refused at save |
| Steps per Transform | 50 | — (schema) | Refused at save |
| Compiled statement | 256 KiB | — | Refused at save |
| Preview rows shown | 100 | — (`PREVIEW_ROW_CAP`) | Prefix shown |
| Preview sample per input (Local) | 10,000 rows | *Transform preview sample* | The sample is a prefix; the tab says so |
| Preview engine memory | 256 MiB | — | The preview answers with the error |
| Preview sample cache | 4 samples, 5 minutes | — | Least recently used is dropped |
| Copy row expressions | the catalogue's per-evaluation limits (§2.8) | — | Cell failure (§2.5) |

The Database engine has no input caps: the data stays in the database, and the statement's own query timeout and the activity timeout bound it. Output has no cap beyond the sink's, as for Copy.

All the limits live in `server/src/limits.ts` (or shared, where the web reads them), each exported once.

---

## 7. Everything else

- **Git and export:** a Transform is a node in a pipeline. `datasetIds.inputs` ids are remapped at the four portability sites and the envelope's exhaustiveness pin. A pipeline export that uses datasets includes them, as today.
- **`CATALOG_VERSION`:** bumps in TR1 (`row` root and Copy `rowFilter`) and in TR5 (the `transform` type and `datasetIds.inputs`).
- **Logging:** as every activity (catalogue §5). The run log gets one progress line per loaded input (`loaded orders: 120,000 rows, 18 MB`) and one for the engine choice. The Monitor's rows and bytes columns fill from `rowsRead` and `rowsWritten`.
- **Security:**
  - no `${}` value becomes SQL: values bind as parameters and names are literal and quoted (§4.4);
  - the Database engine runs only inside a read-only transaction or a read-only file handle;
  - DuckDB has no file, network or extension access and its limits are locked (§4.2);
  - every input is read by studio's confined, credentialled readers;
  - credentials never reach the engine, the compiled SQL or an output.
- **ADF:** ADF's Mapping Data Flows run on Spark with their own expression language and a debug cluster. Studio's Transform runs SQL on a database or on DuckDB and uses the `${}` language. Studio's per-step preview plays the part of data flow debug's data preview. Studio has no Spark, no cluster and no partitioning settings. Fabric's Dataflow Gen2 (Power Query M) has no counterpart. These are deliberate differences, recorded in the catalogue's §9 by TR9.

### Follow-ups, not in this spec's slices

- Inline inputs (Table, Query, Inline rows) on Transform.
- Union, Pivot, Unpivot, Window (running totals, rank) and Top N steps.
- DuckDB reading confined local Parquet and CSV directly (§4.2).
- Pushing a Copy's *Keep rows where* into a database source.
- Non-equality join conditions.

---

## 8. Operator decisions

Each has a recommendation. The build starts with the recommended answer unless the operator says otherwise.

**Q1. Should studio add DuckDB as a dependency for the Local engine?**

- *Yes, DuckDB* (recommended): an analytic engine that spills to disk, groups and joins fast and has rich types. It is a second native addon, so every build artifact must carry its binary.
- *No, use SQLite in memory as the Local engine*: no new dependency, since `better-sqlite3` is already in. It is slower on aggregates and joins, has weak types, and its temp-file spilling is coarser.
- *No Local engine*: Transform works only when every input is on one database. Files and mixed sources cannot be transformed.

**Q2. Should Filter and Derive offer a literal SQL expression as well as `${}`?** Recommended: not in v1. A SQL expression would differ per engine, which breaks Auto's fallback, and cannot be previewed by the same evaluator. The SQL view (§5.1) shows the generated SQL instead.

**Q3. Should the `${}` language gain infix operators (`row.price * row.qty`)?** Recommended: not in this work. It changes every expression field, the picker and the save checker, and deserves its own ticket. Authors write `mul(row.price, row.qty)`, and the existing hint already says so.

---

## 9. Build slices (each a ticket, each a merged PR with tests)

Sizes: S under a day, M one to three days, L more. Each slice's Done when is a checklist the verify step can prove.

**TR1 — Row expressions in Copy mappings (M, shared + server).**
Outcome: a Copy mapping expression that references `${row.<column>}` is evaluated per row.
Done when:
- [ ] `row` root in the save checker, valid only in a Copy mapping expression; unknown columns refused when the source declares columns, advisory otherwise (§2.3).
- [ ] The reducer leaves row expressions unsubstituted and stores the pruned `rowScope` snapshot; a replay test shows the same run.
- [ ] `evalRowExpression` in `engine/params.ts`; the pump evaluates per row; types as §2.4.
- [ ] A failing row expression is a cell failure under On error and Skip incompatible rows, each case tested (§2.5).
- [ ] Every existing Copy test passes unchanged; an expression with no `row` is still one constant; `CATALOG_VERSION` bumped.

**TR2 — Keep rows where (S).** Depends on TR1.
Outcome: a Rows Copy drops rows whose `rowFilter` is false or null.
Done when:
- [ ] `rowFilter` field, whole-value and boolean-checked at save.
- [ ] `rowsFiltered` output; a non-boolean result is a cell failure; Load Incremental's watermark is the highest value read (test).

**TR3 — Row expressions in the Mapping tab and Copy preview (M, server + web).** Depends on TR2.
Outcome: the expression picker offers `row.<column>` entries, and Copy preview shows computed and dropped rows.
Done when:
- [ ] The picker lists the source's declared columns under *Row* in a mapping expression and *Keep rows where* only.
- [ ] `copy-preview` evaluates both and asks preview values for run-scope references (§2.7); route test.
- [ ] An e2e maps `${mul(row.price, row.qty)}` and sees the product in preview.

**TR4 — Step model and compiler (M, shared).**
Outcome: a step list parses, types flow through it, and it compiles to SQL in four dialects.
Done when:
- [ ] Step schemas for the seven kinds and their limits (§3.3, §6).
- [ ] Column and type propagation, with the per-step error messages; tests per kind, including Join's rename and a reference to a dropped column.
- [ ] SQL generators for sqlite, postgres, mysql and duckdb; snapshot tests per kind and dialect; identifiers quoted, values bound.
- [ ] The function translation table (§4.4) and the conformance test against sqlite, postgres and mysql (duckdb joins in TR6).

**TR5 — Transform activity on the Database engine (M, shared + server).** Depends on TR4.
Outcome: a Transform whose inputs share one SQL connection runs as one read-only SELECT into any Copy sink.
Done when:
- [ ] Catalog entry `transform` in Move & transform; `datasetIds.inputs` and `datasetParams.inputs`; `CATALOG_VERSION` bumped.
- [ ] The four portability sites and the envelope pin remap input ids; round-trip test.
- [ ] Readiness checks every input's connection; Auto's rule (§4.1) and its `engineReason`.
- [ ] The compiled statement runs through the store's read-only reader and streams into Copy's sink half; outputs and failures as §3.5 and §3.6.
- [ ] An end-to-end test on sqlite and on postgres: join, aggregate, write to a table.

**TR6 — Local engine on DuckDB (L, server).** Depends on TR5 and Q1.
Outcome: a Transform over files or mixed connections runs in a locked-down DuckDB.
Done when:
- [ ] The dependency, loaded lazily; Local disabled with the reason where no binary exists.
- [ ] The settings in §4.2 applied and locked before any statement; a test shows `read_csv`, `ATTACH` and `SET memory_limit` are refused.
- [ ] Inputs loaded through Copy's readers with row and byte caps; spill folder per attempt, removed after, swept at boot.
- [ ] Cancel and timeout interrupt and clean up; `transform_memory` and `transform_spill_full` tested with small limits.
- [ ] The duckdb dialect joins the conformance test; the Docker image builds and its added size is recorded in the packaging doc.

**TR7 — Step preview (M, server).** Depends on TR5 (TR6 for Local).
Outcome: `POST /api/transforms/preview` answers any step's columns and first rows (§5.3).
Done when:
- [ ] Exact preview on the Database engine; sampled preview on Local with `sampled: true`.
- [ ] The preview gate, pool, backstop and audit events; the sample cache (§6).
- [ ] Route tests for a step error, a sample and a preview value.

**TR8 — The Steps tab (L, web).** Depends on TR7.
Outcome: an author builds, reorders and previews steps (§5.1), with the Inputs tab and the Sink tab.
Done when:
- [ ] The step list and the seven forms, with column pickers from each step's input.
- [ ] Columns, Preview and SQL view for the selected step; the sample note on Local.
- [ ] Engine field with Auto's choice and reason; the Inputs tab with Import schema for a dataset with no columns.
- [ ] An e2e builds join, aggregate and sort over two delimited files and previews each step.

**TR9 — Guide and catalogue (S, docs).** Depends on TR3 and TR8.
Outcome: the user guide has `activities/transform.md` and Copy's row expressions; the catalogue's §2, §4, §6 and §9 and the ADF parity source name Transform and its ADF differences.

**Order:** TR1, TR2, TR3 for Copy; TR4, TR5, then TR6 and TR7, TR8, TR9. The Copy half and the Transform half can run in parallel after TR1. With Q1 answered *SQLite in memory*, TR6 targets SQLite instead; with *No Local engine*, TR6 is dropped and Auto is Database only.

---

## 10. Ticket coverage

| The ticket asks | Answered in |
|---|---|
| Row-scoped expressions in copy mappings | §2.1–§2.5, §2.7 |
| Row filtering | §2.6 |
| A transform activity: filter, derive, select/rename, join, aggregate, sort, dedupe | §3 |
| Push SQL down to a database, or a local engine such as DuckDB | §4 |
| A visual step list compiling to SQL, with a preview per step | §5 |
| DuckDB as OR10's preview engine | §5.3: Transform previews only; OR10's stay on store readers |
| Memory and size bounds | §6 |
| Tickets | §9 |
