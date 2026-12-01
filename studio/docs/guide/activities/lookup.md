# Lookup

Use Lookup to read a small set of rows from a dataset, so later activities can use them: a list of tables to copy, a configuration row, or the last watermark. Switch it to **Whole file as text** to read a file as one string; see [Lookup (whole file)](file_read.md).

## How to use it

1. Pick a source dataset: a table, a SQL query, or a file such as a CSV.
2. Turn on **First row only** to get one row, or leave it off to get every row up to **Max rows**.
3. Read one value as `${nodes.<id>.output.firstRow.<column>}`, or loop over `${nodes.<id>.output.rows}` with a ForEach container.

Lookup is for small reads. To move many rows, use [Copy data](copy.md).

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Read a bounded set of rows from a dataset, or a whole file as text, so later activities can use them.

- Type: `lookup`
- Group: General
- Connection: SQLite (`sqlite`), File system (`fs`), PostgreSQL (`postgres`), Amazon S3 (`s3`), Azure Blob storage (`azure_blob`), Google Cloud storage (`gcs`), MySQL (`mysql`).
- Source dataset: Database table (`table`), SQL query (`query`), Delimited text (CSV) (`delimited`), Excel workbook (`excel`), JSON (`json`), JSON lines (`jsonl`), Parquet (`parquet`).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-lookup-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| First row only | `firstRowOnly` | Returns one row, as firstRow. Off returns every row, as rows. Default: `false`. |
| Max rows | `maxRows` | Held to the workspace's Lookup max rows in Settings (1000 unless changed). Not used with First row only. Default: `1000`. |
| When over the limit | `overLimit` | More than Max rows, or more data than a lookup may hold. Choices: Truncate and warn (`truncate`), Fail (`fail`). Default: `truncate`. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `rows` | JSON | |
| `rowCount` | Number | |
| `count` | Number | |
| `firstRow` | JSON | |
| `bytes` | Number | |
| `truncated` | Boolean | |
<!-- generated:end -->
