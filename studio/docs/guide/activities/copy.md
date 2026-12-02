# Copy data

Use Copy data to move rows from a source dataset into a sink dataset: a CSV file into a database table, a table into Parquet, one database into another. Map the columns between them, choose how rows are written, and load everything or only new rows. Switch the activity to its **Copy files** mode to copy files as they are; see [Copy data (files)](copy_files.md).

## How to use it

1. Create the source and sink connections, and a dataset on each (for example a **Delimited text** dataset and a **Database table** dataset).
2. Drop **Copy data**, pick the source and sink datasets.
3. Open **Mapping** and map each source column to a sink column.
4. Choose **Write behaviour**: Append, Overwrite, Truncate then insert, or Upsert.
5. Read the counts afterwards as `${nodes.<id>.output.rowsWritten}` and `rowsSkipped`.

## Tips

- Set **Load** to Incremental with a **Watermark column** to copy only rows added since the last run.
- Turn on **Skip incompatible rows** to log and skip a bad row instead of failing the whole copy.
- Every database copy runs in one transaction: a failed copy leaves the sink as it was.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Copy rows from a source dataset into a sink dataset, mapping columns between them, or copy or move files as they are.

- Type: `copy`
- Group: General
- Source connection: SQLite (`sqlite`), File system (`fs`), PostgreSQL (`postgres`), Amazon S3 (`s3`), Azure Blob storage (`azure_blob`), Google Cloud storage (`gcs`), MySQL (`mysql`).
- Sink connection: SQLite (`sqlite`), PostgreSQL (`postgres`), File system (`fs`), Amazon S3 (`s3`), Azure Blob storage (`azure_blob`), MySQL (`mysql`).
- Source dataset: Database table (`table`), SQL query (`query`), Delimited text (CSV) (`delimited`), Excel workbook (`excel`), JSON (`json`), JSON lines (`jsonl`), Parquet (`parquet`).
- Sink dataset: Database table (`table`), Delimited text (CSV) (`delimited`), JSON (`json`), JSON lines (`jsonl`), Parquet (`parquet`).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/copy-activity-overview>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Column mapping | `mapping` |  |
| Table option | `tableOption` | Auto-create from mapping creates the table from the mapping's sink columns and types when it does not exist, before the Pre-copy script. Every column is nullable, with no primary key. An existing table is used as it is. Choices: Use existing (`none`), Auto-create from mapping (`autoCreate`). Default: `none`. |
| Write behaviour | `mode` | Append adds the rows. Overwrite deletes the rows, then inserts, in one transaction. Truncate then insert empties the table with TRUNCATE (on PostgreSQL it needs the TRUNCATE privilege, fires no delete triggers, refuses a table a foreign key references and blocks readers until the copy commits; SQLite has no TRUNCATE, so there it deletes as Overwrite does). Upsert updates the rows whose Key columns match and inserts the rest. Defaults to Append. Choices: Append (`append`), Overwrite (`overwrite`), Truncate then insert (`truncate`), Upsert (`upsert`). Default: `append`. |
| Key columns | `keyColumns` | The sink columns that identify a row for Upsert, each a mapped sink column. Empty uses the table's primary key. A row whose key is NULL fails the copy, because a NULL key matches no row. On MySQL the key must be exactly one unique index (the primary key counts), and the table may have no other unique index. Optional. |
| Pre-copy script | `preCopyScript` | One SQL statement, run once before the rows inside the copy's transaction, so a failed copy undoes it, and before Write behaviour. Literal: write :name and give its value in Pre-copy bind values. Database sinks only. Optional. |
| Pre-copy bind values | `preCopyScriptParameters` | Optional. |
| Batch size (rows) | `writeBatchSize` | Read and written per batch, 1 to 10000. Empty is 1000. Optional. |
| Session log | `logLevel` | Warnings logs what was skipped or kept, and any failure. Everything also logs each item or batch handled. Choices: Off (`off`), Warnings (`warning`), Everything (`info`). Default: `warning`. |
| Write to | `logTo` | Run log keeps up to 1000 lines with the run, in its Logs tab. Folder writes every line to a CSV file. Choices: Run log (`run`), Folder (`folder`). Default: `run`. |
| Log folder | `logFolder` | The folder the CSV file is written to, on the log connection. Absolute, or relative to that connection's first allowed folder. It must exist. Optional. |
| Log mode | `logMode` | Reliable writes the log after each file or batch, and stops the copy if it cannot. Best effort writes it in batches and keeps copying, so the file can miss lines. Choices: Best effort (`bestEffort`), Reliable (`reliable`). Default: `reliable`. |
| Skip incompatible rows | `skipIncompatibleRows` | Skips and logs a row the sink rejects (a duplicate key, NOT NULL, CHECK, a value the column cannot hold) instead of failing. A trigger's rejection still fails. Not with Upsert. Slower when on. Default: `false`. |
| Load | `load` | Incremental copies only the rows whose watermark column is above the old watermark, up to the highest value the source holds now. With Overwrite or Truncate then insert, the sink then holds only those rows. Choices: Full (`full`), Incremental (`incremental`). Default: `full`. |
| Watermark column | `watermarkColumnName` | A column that only grows, such as a last-modified time or an increasing ID. Rows whose value is NULL, a row committed late with a value at or below the last watermark, and a row Skip incompatible rows skips are never copied. Optional. |
| Watermark from | `watermarkFrom` | Automatic stores the highest value each committed copy read, per activity and source, and the next run starts above it. Expression takes the old watermark from the pipeline, for example a Lookup on a control table. Choices: Automatic (`automatic`), Expression (`expression`). Default: `automatic`. |
| Old watermark | `watermarkOld` | The copy reads rows above this value. It is compared in the source store, in the column's type. A null value copies every row up to the highest value. Optional. |
| Partition option | `partitionOption` | Dynamic range reads a PostgreSQL table or query in ranges of an integer, date or time column, at once. Physical partitions of table reads each partition of a partitioned table on its own session. The rows land in one transaction, in no fixed order. Choices: None (`none`), Dynamic range (`dynamicRange`), Physical partitions of table (`physicalPartitions`). Default: `none`. |
| Partition names | `partitionNames` | The partitions of the table to read, each one of its partitions. Empty reads every partition. Optional. |
| Partition column | `partitionColumnName` | A smallint, integer, bigint, date, time, timestamp or timestamptz column to split the reads on. Empty uses the primary key of a table. A unique column, such as the primary key, splits them evenly. A query names it in its partition condition. Optional. |
| Partition lower bound | `partitionLowerBound` | Sets the ranges' stride, not a filter: rows below it are still copied. Empty is the column's lowest value. Optional. |
| Partition upper bound | `partitionUpperBound` | Sets the ranges' stride, not a filter: rows above it are still copied. Empty is the column's highest value. Optional. |
| Degree of copy parallelism | `parallelCopies` | How many partitions are read at once, 1 to 64, each on its own database session. Used with Partition option Dynamic range. Default: `1`. |
| Verify after copy | `validateDataConsistency` | Before the copy commits, checks that the rows read equal the rows written plus the rows skipped. If they differ, the copy fails and is rolled back, so a trigger or rule that discards rows fails it. Not with Upsert. Default: `false`. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `rowsRead` | Number | |
| `rowsWritten` | Number | |
| `rowsSkipped` | Number | |
| `rowsFailed` | Number | |
| `bytesRead` | Number | |
| `truncated` | Boolean | |
| `durationMs` | Number | |
| `throughput` | Number | May be null. |
| `consistency` | JSON | |
| `usedParallelCopies` | Number | |
| `logPath` | String | May be null. |
| `watermark` | JSON | May be null. |
<!-- generated:end -->
