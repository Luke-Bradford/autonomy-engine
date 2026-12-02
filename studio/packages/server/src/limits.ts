import { COPY_DEFAULT_BATCH_ROWS } from '@autonomy-studio/shared';

/**
 * `ISSUE_LIST_CAP` MOVED to `@autonomy-studio/shared`
 * (`shared/src/schemas/zod-issues.ts`) in #1183, and this pointer is left rather
 * than the constant because two of its consumers still live here.
 *
 * The move was forced by a third consumer: `formatZodIssues` is the SSOT
 * renderer for ~44 Zod-failure strings, it lives in `shared`, and `shared`
 * cannot import from `server` — so the cap had to go to the renderer, not the
 * renderer to the cap. `errors.ts`'s `capIssues` and
 * `repo/pipeline-versions.ts`'s `summarizeIssues` now import it from `shared`,
 * and the latter delegates its "…and N more" tail to the shared
 * `summarizeIssueList` so there is one spelling of it.
 */

/**
 * #1119 M4 — how many rows a dataset read pulls from the store before it yields
 * to the event loop (data-movement spec §9).
 *
 * A batch is a SCHEDULING QUANTUM as much as a read unit, and §9 settles why:
 * `better-sqlite3` is synchronous and `worker_threads` appears nowhere in this
 * package, so an in-process scan that drains a cursor in one call blocks the
 * event loop — and with it the driver pump, the SSE stream and the whole HTTP
 * API. Bounding the pull and yielding between pulls is what keeps a long copy
 * from stalling the server, which is also why cancellation and progress are both
 * defined at batch boundaries (§5, §10).
 *
 * It lives HERE rather than beside its consumer, and the departure is worth
 * naming because `RETENTION_BATCH` (`repo/retention.ts`) sits next to its
 * consumer (`DEFAULT_MAX_LIST_ENTRIES` sits in shared, where the fs form's note
 * is built from it, #1712): §5 and §9 name `limits.ts` explicitly as where the data-movement bounds go, and
 * the ones still to come (`LOOKUP_ROW_CAP`, `LOOKUP_BYTE_CAP` at M12) are read
 * by more than one consumer, so the set belongs in one place.
 *
 * `COPY_CONCURRENCY` (below) is §9's OTHER budget: how many copies may hold the
 * executor's global adapter slots at once.
 *
 * #1600 OR41 C3b — the value is shared `COPY_DEFAULT_BATCH_ROWS`, what an empty
 * Batch size means, so the field's help and the readers state one number.
 */
export const COPY_BATCH_ROWS = COPY_DEFAULT_BATCH_ROWS;

/**
 * #1237 — the bytes of raw cell data a sqlite read gathers into ONE batch before
 * it hands the batch on.
 *
 * `COPY_BATCH_ROWS` bounds a batch by rows, which says nothing about cells: the
 * driver materialises every cell as it steps, so 100 rows of large `BLOB`s were
 * 100 large buffers resident together. Once a batch holds this many bytes it
 * ends, so a run of big cells is pulled one batch at a time instead. Postgres
 * cannot end a FETCH early, so its reader halves the next FETCH's row count after
 * a batch over this budget and doubles it back once under. A SINGLE
 * cell is still materialised whole by the driver — there is no bounded-cell read
 * short of rewriting the operator's query (see `lookup-bounds.ts`) — so this
 * caps the sum across a batch, not one cell. A row that alone exceeds it is
 * still yielded, never dropped.
 */
export const SQLITE_BATCH_BYTES = 8 * 1024 * 1024;

/**
 * #1140 — §9's copy budget: at most this many `copy` / `copy_files` activities
 * hold the executor's global adapter slots at once, so a few long copies cannot
 * starve every other activity. Further copies wait in their own queue and take
 * NO global slot while they wait. Must stay below the executor's global cap
 * (default 4) for the guarantee to mean anything.
 */
export const COPY_CONCURRENCY = 2;

/**
 * #1125 M5 slice 2 — how long a SQLite open/lock may wait before it reports
 * `SQLITE_BUSY`, in milliseconds.
 *
 * This exists because better-sqlite3's default is 5000ms and that default is a
 * **synchronous busy-wait**, which is precisely the §9 hazard the data-movement
 * spec forbids: "an in-process SQLite scan blocks the event loop, and with it
 * the driver pump, the SSE stream and the whole HTTP API."
 *
 * Measured cross-process on better-sqlite3 12.11.1: with process A holding
 * `BEGIN IMMEDIATE`, process B's `db.exec('begin immediate')` blocked for
 * **2868ms during which ZERO `setInterval` ticks fired**. Nothing yields; the
 * whole server is frozen for the duration. Lowering the ceiling does not make
 * contention succeed more often — it makes the failure arrive fast, as
 * `SQLITE_BUSY`, which `isTransientSqliteCode` already classifies `transient`
 * and which a copy can therefore retry from row 0 safely (§4.1: the transaction
 * guarantees no partial write survived).
 *
 * 250ms is chosen to absorb a brief overlap — a checkpoint, another connection
 * committing — without ever being a stall an operator would notice. The tradeoff
 * is stated rather than hidden: a store under sustained write contention will
 * report `transient` sooner than it would with the default, and retry is the
 * mechanism that handles it. That is the correct polarity for a shared server.
 *
 * It applies to the READER too, whose opens carried the 5000ms default from M4.
 * The residual is the same on both sides and there is no reason to fix half of
 * it in the file being edited.
 */
export const SQLITE_BUSY_TIMEOUT_MS = 250;

/**
 * #1489 — how long the sqlite sink keeps retrying a `COMMIT` that meets a
 * reader's shared lock, in milliseconds, and how long it sleeps between tries.
 *
 * The commit's own busy wait is synchronous (`SQLITE_BUSY_TIMEOUT_MS`), so a
 * reader in this process, parked at an `await`, could never drain while it ran.
 * The sink therefore tries once with no busy wait, and retries ASYNC, sleeping
 * between tries so that reader gets its turns. A long read delays the commit
 * rather than failing it; past this budget the commit fails `transient`, as a
 * store held by another process does.
 */
export const SQLITE_COMMIT_RETRY_MS = 15_000;
export const SQLITE_COMMIT_RETRY_PAUSE_MS = 5;

/**
 * #1410 OR19 — how long the MAIN database (`db/client.ts`) waits on a lock held
 * by another connection before reporting `SQLITE_BUSY`, in milliseconds.
 *
 * Stated rather than inherited: better-sqlite3's own default is 5000ms, and the
 * wait is the same synchronous busy-wait `SQLITE_BUSY_TIMEOUT_MS` describes, so
 * for its whole length the event loop, every SSE stream and the HTTP API are
 * frozen. This process is the main DB's only writer, so a lock it meets belongs
 * to something outside it — the `sqlite3` shell, a backup, a second server
 * started on the same file by mistake.
 *
 * Longer than the datamove stores' 250ms on purpose. A failed write here is not
 * a retryable copy: it is a run event or a state change the caller loses, so the
 * main DB should ride out a backup step or a checkpoint. 2000ms does that and
 * still caps the freeze at a length an operator notices as a hiccup, not a hang.
 */
export const MAIN_DB_BUSY_TIMEOUT_MS = 2000;

/**
 * #996 M7 slice 2 (#1165) — how much of a file a streaming read pulls per
 * syscall, in bytes.
 *
 * ONE constant for both streaming file readers, which is the point of naming
 * it: `file_copy` has streamed at 64 KiB since A12 (as a bare
 * `Buffer.allocUnsafe(64 * 1024)`) and the `delimited` dataset reader wants the
 * identical granularity for the identical reason — a read that is memory-bounded
 * regardless of file size. Two spellings of one number is how they drift.
 *
 * It is a throughput/RSS tradeoff and nothing more: no behaviour depends on the
 * value, because both consumers are chunk-boundary-independent by construction
 * (the CSV grammar is a single pass with no lookahead, and `TextDecoder`
 * carries a partial multi-byte sequence across `{ stream: true }` calls).
 */
export const FS_STREAM_CHUNK_BYTES = 64 * 1024;

/**
 * #996 M7 slice 2 (#1165) — the `delimited` reader's accumulation bounds, in
 * CODE POINTS.
 *
 * NOT BYTES, and the distinction is the parser's, not a nicety
 * (`shared/datamove/delimited.ts`): the grammar runs on already-decoded text and
 * iterates code points, so charging UTF-16 units would bill an astral character
 * twice to one bound and once to the other. `bytesRead` is a different
 * measurement made at a different place (§5, at the copy boundary).
 *
 * They exist because "yields a stream" and "never holds the whole file" are
 * different properties and only the second is what §12 asks M7 for. A binary, a
 * gzip, or a CSV with one unclosed quote has no row terminator the grammar can
 * find, so an UNBOUNDED machine would accumulate the entire file into a single
 * field — satisfying the streaming signature while violating its whole point.
 *
 * `DELIMITED_MAX_ROW_CHARS` must stay >= `DELIMITED_MAX_FIELD_CHARS`, or the
 * field bound is unreachable and only ever reports as a row overflow. The row
 * bound charges EVERY character the row consumed, including delimiters and
 * quoting, because the row ARRAY is the accumulator that has to be bounded —
 * `,,,,,…` adds no character to any field and would otherwise grow without
 * limit.
 *
 * The values are deliberately generous. A 1 MiB single CSV field is already
 * pathological, and 8 MiB per row is far more than any real record; the bounds
 * are here to make a MALFORMED file fail fast, not to police a large one.
 */
export const DELIMITED_MAX_FIELD_CHARS = 1_048_576;
export const DELIMITED_MAX_ROW_CHARS = 8_388_608;

/**
 * #1405 OR14 — the longest text one JSON record (an array element, or a JSON
 * Lines line) may run to: `DELIMITED_MAX_ROW_CHARS`' bound and reason. An
 * unclosed string has no end, so without it the reader would hold the whole
 * file as one record.
 */
export const JSON_MAX_RECORD_CHARS = DELIMITED_MAX_ROW_CHARS;

/**
 * #1405 OR14 — rows per row group in a Parquet file a copy writes. The writer
 * holds one group (its values, then its encoded bytes) at a time, so this bounds
 * its memory; 65,536 rows also keeps each group large enough for the format's
 * column compression and statistics to pay.
 */
export const PARQUET_ROW_GROUP_ROWS = 65_536;

/**
 * §5's bounded-streaming rule, applied to xlsx — where "stream the sheet" is
 * NOT on its own enough to bound memory.
 *
 * A worksheet streams row by row, so rows are bounded by `COPY_BATCH_ROWS` the
 * same way a CSV's are. Two things in the container are not:
 *
 * - **the shared-string table.** xlsx stores most text once in
 *   `xl/sharedStrings.xml` and cells reference it by index, so a cell cannot be
 *   resolved until the table is in hand. Memory is therefore proportional to
 *   DISTINCT STRINGS plus one row batch — never to rows, which is the property
 *   that matters, but still unbounded without a cap.
 * - **inflation.** Every entry is deflated. A zip's declared `uncompressedSize`
 *   is attacker-controlled and must never be trusted as the bound, so the count
 *   is of bytes ACTUALLY inflated, checked as they arrive.
 *
 * These are the reason the readers measured for #1213 were rejected rather than
 * capped: exceljs's non-streaming path peaked at 1001 MB on a 6.8 MB workbook
 * and OOM-crashed under a 128 MB heap. A cap makes the bound a guarantee
 * instead of a hope.
 *
 * Generous on the same reasoning as `DELIMITED_MAX_*` directly above: a 64 MiB
 * string table is already a pathological workbook, and these exist to make a
 * malformed or hostile file fail FAST, not to police a large one.
 */
export const XLSX_MAX_SHARED_STRINGS_BYTES = 67_108_864;
export const XLSX_MAX_ENTRY_BYTES = 268_435_456;
export const XLSX_MAX_CELL_CHARS = 1_048_576;

/**
 * The three SMALL parts — `xl/workbook.xml`, its rels, and `xl/styles.xml` —
 * are read by NAME and fully materialised into one string each, because none of
 * them can be interpreted incrementally: a sheet cannot be resolved until the
 * whole `<sheets>` list is in hand.
 *
 * They therefore sit OUTSIDE the "proportional to distinct strings plus one row
 * batch" guarantee above and need their own, much tighter bound. Under
 * `XLSX_MAX_ENTRY_BYTES` a hostile container could force ~256 MiB of inflation
 * per part — ~512 MiB resident as UTF-16, three times over — while every real
 * workbook's three parts together are a few KB.
 *
 * 16 MiB is still far above anything Excel emits (its 65,490-cell-format
 * ceiling puts a pathological `styles.xml` in the low tens of MB only if every
 * format is also enormous) and 16x below the streamed-entry cap, which is the
 * point: the amplification is gone and no legitimate file is refused.
 */
export const XLSX_MAX_SMALL_PART_BYTES = 16_777_216;

/**
 * The one bound that is not a byte count, and the reason it cannot be.
 *
 * A cell reference carries a COLUMN in letters, and the reader derives an index
 * from it. That derivation is exponential in the letter run while the bytes are
 * linear: `r="ZZZZZZ1"` is fifteen bytes of XML and decodes to ~321 million.
 * The sheet parser fills interior blanks by growing the row's `cells` array to
 * the declared index, so a few bytes could force a multi-gigabyte synchronous
 * allocation — an exhaustion path every `XLSX_MAX_*_BYTES` above is blind to,
 * because they measure what ARRIVES and this is what is DERIVED.
 *
 * 16,384 is not a policy choice: it is XFD, the format's own last column, so
 * nothing Excel can emit is refused and everything past it is malformed by
 * definition rather than merely large.
 */
export const XLSX_MAX_COLUMNS = 16_384;

/**
 * How many central-directory entries a container may declare.
 *
 * The other bound the byte caps cannot reach. `XLSX_MAX_*_BYTES` all measure an
 * entry's CONTENT, and the directory walk that finds the entries runs to
 * completion first — so a zip declaring a very large number of tiny nominal
 * entries builds the whole index Map before any content cap can apply. The
 * entries are cheap individually and unbounded in number, which is the shape of
 * every exhaustion bug in this file.
 *
 * A real workbook holds a handful: the four small parts, one worksheet per
 * sheet, and whatever drawings or media it embeds. Even a pathologically
 * image-heavy one stays in the low thousands.
 *
 * 16,384 rather than something larger, and the reason is the format's: a
 * classic zip records its entry count in the EOCD as a **uint16**, so it cannot
 * declare more than 65,535 at all. A cap at or above that would therefore never
 * bind on an ordinary container and would bite only on ZIP64 — a bound that
 * looks like protection and is dead code for the common case. This one binds on
 * both.
 */
export const XLSX_MAX_ENTRIES = 16_384;

// `LOOKUP_ROW_CAP` moved to `@autonomy-studio/shared`'s `catalog/lookup-config.ts`
// (#1600 OR41 C7a), where it is also the default of a Lookup's Max rows and (C7d)
// of the workspace's Lookup max rows, `LOOKUP_ROW_CEILING_MAX` bounding both, as
// `DEFAULT_MAX_LIST_ENTRIES` sits in shared for its note. Behaviour at a cap is
// the node's When over the limit (default Truncate and warn, §5's "truncate
// and mark").

/**
 * §5's other `lookup` bound: how many bytes of materialised rows may reach the
 * outputs, whichever of the two binds first.
 *
 * MEASURED ON THE DURABLE FORM, NOT ON THE SOURCE VALUES, and the difference is
 * the whole point of the constant. The obvious implementation — reuse the pump's
 * `byteSizeOf`, which sizes VALUES because that is what §5 defines `bytesRead`
 * to be — does not bound what this exists to bound. `byteSizeOf` charges a
 * `null` 0 and charges nothing at all for key names, and a lookup's column count
 * is bounded lookup-side by nothing (`XLSX_MAX_COLUMNS` is 16,384). So a
 * 1000-row × 4000-column sheet of blanks measures 0 bytes on the value
 * definition, passes the cap untouched, and still writes a payload of hundreds
 * of megabytes into `run_events.payload` — a column `db/schema.ts` declares as
 * plain `text(..., { mode: 'json' })` with no size limit and no CHECK.
 *
 * So the gate is the UTF-8 length of the row AS SERIALISED — keys, punctuation
 * and nulls included — measured on the already-normalised row, which is exactly
 * the string drizzle's `JSON.stringify` will hand the insert. That makes
 * `truncated` an honest statement about the LOG, which is the fact §5 asks it to
 * protect, and it is why the `bytes` output is named `bytes` rather than
 * `copy`'s `bytesRead`: they are different quantities and sharing a name would
 * be the drift, not the consistency.
 *
 * 1 MiB, per §5. It is a bound on ONE node's outputs, not on the run.
 *
 * WHAT IT BOUNDS AND WHAT IT DOES NOT, said out loud rather than left to be
 * discovered. On its own it caps what is ADMITTED, not what is MATERIALISED:
 * the row used to be normalised and serialised in full before the check that
 * rejects it, so peak memory for a lookup was governed by the largest single ROW
 * in the source. The file kinds cannot reach that (`XLSX_MAX_CELL_CHARS` and
 * `delimited`'s bounds already cap a cell), but a sqlite `BLOB` or a postgres
 * `bytea` has no ceiling.
 *
 * #1224 closed that with a second, EARLIER check — `lookup-bounds.ts` reads a
 * lower bound off the RAW row from the size fields of the only two kinds that
 * arrive unbounded, so no copy is ever made to build a row that will be
 * rejected. This constant is still the quantity both checks compare against.
 *
 * WHAT REMAINS, because a bound this file cannot state is a hazard rather than a
 * fact: the READER materialised the row before the lookup saw it, and hands over
 * a whole batch of them. {@link LOOKUP_BATCH_ROWS} shrinks that batch; the
 * per-CELL residue is #1237, and it needs a bounded-cell read no driver offers
 * today.
 *
 * #1600 OR41 C10a — a Script's result sets are held to it too, across the whole
 * script, for the same reason: they are outputs, and outputs are durable.
 */
export const LOOKUP_BYTE_CAP = 1024 * 1024;

/**
 * How many rows a `lookup` asks its reader for at a time (#1224).
 *
 * {@link COPY_BATCH_ROWS} is sized for a streaming copy, which wants long pulls
 * because every row it reads is a row it will write. A lookup is the opposite
 * shape: it keeps at most the workspace's Lookup max rows (`LOOKUP_ROW_CAP`
 * unless raised, #1600 C7d) and {@link LOOKUP_BYTE_CAP} bytes and discards the
 * rest, so a 1000-row pull buys
 * it nothing and costs it up to 1000 fully-materialised rows resident at once —
 * which for the SQL kinds is the one quantity nothing else bounds.
 *
 * 100 is a tenth of the copy batch, so a default (1000-row) lookup is at most
 * ten pulls and a raised one at most fifty, and a tenth of the
 * peak. Not 1, which would make a bounded read a per-row round trip against the
 * store for no further bound — the largest single row still dominates.
 */
export const LOOKUP_BATCH_ROWS = 100;

/**
 * #1484 OR35 M1 — the most runs one CSV export of the runs grid holds.
 *
 * The export walks the list's own pages (`run/runs-export.ts`) and replies only
 * when the walk is done, so this bounds both the response and the memory it is
 * built in: at ~400 bytes a row, 10,000 runs is a ~4 MB file. An export that hits
 * it says so in `RUNS_EXPORT_TRUNCATED_HEADER`, whose value is this number, and
 * the page tells the operator to narrow the filters; it is never cut silently.
 */
export const RUNS_EXPORT_MAX_ROWS = 10_000;

/**
 * Max request body size. Equal to Fastify's own default (1 MiB) — set
 * EXPLICITLY so the bound is a stated decision, not an inherited default worth
 * re-verifying on every Fastify upgrade. It is the upstream cap the error
 * handler's `ISSUE_LIST_CAP` complements: this bounds what a caller can POST;
 * that bounds what a validation failure of it returns (#496).
 *
 * Moved here from `index.ts` in #1586: the pipelines bundle export refuses a
 * file larger than this, because `POST /api/import` could never read it back.
 */
export const REQUEST_BODY_LIMIT_BYTES = 1024 * 1024;

/**
 * #1410 OR19 — how long a client has to finish SENDING one request (headers and
 * body), in milliseconds; past it Node answers 408 and drops the socket.
 *
 * Fastify's default is 0, no limit, so a client that opens a request and then
 * trickles bytes holds its socket for ever. This bounds the RECEIVE only: an SSE
 * stream or a long run read is a request that arrived long ago, and is not cut.
 * A body is at most `REQUEST_BODY_LIMIT_BYTES` (1 MiB), which no working client
 * takes a minute to send.
 */
export const REQUEST_TIMEOUT_MS = 60_000;

/**
 * #1410 OR19 — each owner's budget of calls that reach out to a store with its
 * credential: a connection test (draft or saved), a dataset preview (draft or
 * saved), a copy preview, a table list and a schema read. One shared budget, as
 * they all cost the same thing — a connection to someone else's server.
 *
 * Every one is a click, so 30 a minute is far above a person at the form and
 * well below a script or a stuck retry loop hammering a remote database through
 * this server. Past it the route answers 429 `busy` with `Retry-After`
 * (`routes/rate-limit.ts`).
 */
export const STORE_PROBE_RATE_LIMIT = { max: 30, windowMs: 60_000 } as const;

/**
 * #1600 C1q-c — how many rows a dataset Preview shows. A preview is a look at
 * the shape and a sample, not a read of the data. It runs Lookup's bounded read
 * (`LOOKUP_ROW_CAP` rows, `LOOKUP_BYTE_CAP` bytes) and keeps this prefix of it.
 * Reading up to 1000 rows to show 100 is the price of not being a second reader,
 * and it is bounded by the same caps a Lookup activity pays.
 */
export const PREVIEW_ROW_CAP = 100;

/**
 * #1478 OR30 — how much of a file `/api/datasets/sniff` reads to suggest its
 * format: the first 64 KiB, which holds the first rows of any file a person
 * would open in a spreadsheet. Read once from a confined descriptor, never more.
 */
export const SNIFF_BYTE_CAP = 64 * 1024;

/**
 * How many previews may read a store at once, server-wide. Probe's shape
 * (`PROBE_CONCURRENCY`): a slot is held until the real read settles, so a hung
 * store cannot accumulate uncounted sessions, and a flood queues rather than
 * being refused. A pool of its own, deliberately: a run of slow previews must
 * not stall Test connection, so the two together may hold eight sessions.
 */
export const PREVIEW_CONCURRENCY = 4;

/**
 * When a preview's caller is answered regardless, queue time included. The read
 * is then aborted, which a postgres cursor sees between fetches (each fetch is
 * itself bounded by the connection's `statementTimeoutMs`). A sqlite statement
 * runs synchronously and cannot be interrupted mid-step; its slot frees when it
 * returns.
 */
export const PREVIEW_BACKSTOP_MS = 60_000;
