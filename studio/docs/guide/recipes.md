# Recipes

Whole pipelines for common jobs. Each one lists what to create, the activities
to drop and how to set them up. Ids such as `fetch` are the activity ids the
expressions use; give your activities the same ids, or change the expressions
to match. Read [Getting started](getting-started.md) first if you have not
built a pipeline yet.

## Nightly CSV to PostgreSQL

Load a CSV file that lands in a folder into a PostgreSQL table every night.

**Create first**

- A **File system** connection that allows the folder the file lands in.
- A **PostgreSQL** connection to the database.
- A **Delimited text (CSV)** dataset on the file connection, pointing at the
  file, with **First row is a header** on if the file has one.
- A **Database table** dataset on the PostgreSQL connection, naming the table.

**Build**

1. Drop a [Copy data](activities/copy.md) activity. Pick the CSV dataset as
   the source and the table dataset as the sink.
2. Open **Mapping** and map each CSV column to a table column. If the table
   does not exist yet, set **Table option** to **Auto-create from mapping**.
3. Set **Write behaviour**. **Truncate then insert** replaces the table each
   night; **Upsert** with **Key columns** updates the rows that are there and
   adds the rest.
4. Save the version, then add a **Schedule** trigger: frequency `day`, hour `2`,
   minute `0`, in your time zone.

**Check it**: the run's Copy data row shows `rowsWritten`. The copy is one
transaction, so a failed night leaves yesterday's data in place.

## API to a table, page by page

Read every page of a paged API, such as `GET /orders?page=1`, `page=2` and so
on, and store the rows in PostgreSQL. This example assumes each page's body is
`{"items": [...]}` and that the first empty page means there are no more.

**Create first**

- An **HTTP** connection with the API's base URL and its sign-in.
- A **PostgreSQL** connection, and an `orders` table with `id` and `total`
  columns.
- On the pipeline's **Variables** tab, a variable `page` of type number,
  default `1`.

**Build**

1. Drop an **Until** container. Set **Exit when** to
   `${empty(nodes.fetch.output.body.items)}` and **Max rounds** to a safe cap,
   such as `500`.
2. Inside it, drop a [Web](activities/web.md) activity with id `fetch`.
   Set **Request URL** to `/orders?page=${vars.page}`. Turn on **Retry on 429
   and 503** and set **Retries** on its General tab, so a busy API does not
   fail the run.
3. After `fetch`, drop a [Script](activities/script.md) activity on the
   PostgreSQL connection with one **Non-query** block:

   ```sql
   INSERT INTO orders (id, total)
   SELECT id, total FROM json_to_recordset(CAST(:rows AS json)) AS r(id int, total numeric)
   ON CONFLICT (id) DO UPDATE SET total = EXCLUDED.total
   ```

   In the block's **Parameters**, set `rows` to
   `${string(nodes.fetch.output.body.items)}`. `string` turns the array into
   JSON text; the SQL itself is never filled in from an expression, so the data
   cannot change what it does.
4. After the Script, drop a [Set variable](activities/set_variable.md) that
   sets `page` to `${add(vars.page, 1)}`.

Each round reads one page, stores it and moves to the next. The loop ends on
the first empty page; it fails if it reaches **Max rounds** first, which
catches an API that never runs out.

## Enrich rows with an LLM

Ask a language model to classify each new support ticket and store its answer.

**Create first**

- A connection for your model provider, such as **Anthropic API**, with a
  default model.
- A **PostgreSQL** connection, and a **SQL query** dataset on it:
  `SELECT id, body FROM tickets WHERE category IS NULL LIMIT 200`.

**Build**

1. Drop a [Lookup](activities/lookup.md) with id `pending` on the query
   dataset. Its rows come out as `${nodes.pending.output.rows}`.
2. Drop a **ForEach** container after it. Set **Items** to
   `${nodes.pending.output.rows}` and **Batch count** to `5`, so five rows are
   classified at once.
3. Inside it, drop an [LLM call](activities/llm_call.md) with id `classify`:
   - **System prompt**: `Classify the support ticket as billing, bug or other.`
   - **User prompt**: `${item.body}`
   - **Output mode**: Structured, with an **Output schema** that has one string
     property, `category`. The answer is then
     `${nodes.classify.output.category}`.
4. After `classify`, still inside the ForEach, drop a
   [Script](activities/script.md) with one **Non-query** block,
   `UPDATE tickets SET category = :category WHERE id = :id`, and parameters
   `category` = `${nodes.classify.output.category}` and `id` = `${item.id}`.

**Check it**: the run's **Cost** tab shows the tokens each call used. Leave
**Capture level** at Metadata only unless you need the ticket text kept in the
run history. Schedule the pipeline to pick up new tickets as they come in; the
`category IS NULL` filter means a row is never classified twice.

## Process files as they arrive

Load every new CSV file that lands in a folder, then move it out of the way so
it is not loaded again.

**Create first**

- A **File system** connection that allows the landing folder and a
  `processed` folder beside it, with writes allowed.
- A **Delimited text (CSV)** dataset on it. Tick its **File path** (`path`)
  under **Overridable per node**, so each copy can name its own file.
- The sink: a **Database table** dataset, as in the first recipe.

**Build**

1. Drop a [Get metadata](activities/get_metadata.md) with id `list` on the
   file connection. Set **File or folder path** to the landing folder, tick
   **Child items** in **Field list**, set **Child entries** to Files only and
   **Filter** to `*.csv`.
2. Drop a **ForEach** after it, with **Items** set to
   `${nodes.list.output.childItems}`. Each item has a `name` and a `type`.
3. Inside it, drop a [Copy data](activities/copy.md) with id `load` from the
   CSV dataset to the table. Set the source dataset's `path` to
   `${concat(nodes.list.output.path, '/', item.name)}`.
4. After `load`, drop a second **Copy data** switched to **Copy files** mode
   (see [Copy data (files)](activities/copy_files.md)). Set **Path type** to
   File, **Source path** to the same
   `${concat(nodes.list.output.path, '/', item.name)}`, **Sink folder** to
   `processed` and **After copy** to Delete, so the file leaves the landing
   folder.
5. Add a **Schedule** trigger that fires every 5 minutes (frequency `minute`,
   every `5`), with concurrency **Skip if running** so two runs never load the
   same file.

A file that fails to load stays in the landing folder, so the next run tries
it again. To wait for one known file instead of polling a folder, use Get
metadata's **Wait until** setting.

Another system can also start the pipeline the moment a file lands: give the
pipeline an **Event** trigger and have that system post the event name to
`/api/events`, with the file's name in the payload, read as
`${trigger.body.<field>}`.
