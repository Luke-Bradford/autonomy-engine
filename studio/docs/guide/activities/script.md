# Script

Use Script to run SQL on a database connection: create or change tables, run a stored procedure, or run a query and use its rows. Blocks run in order, and with **Run as one transaction** on, a failure undoes them all.

## How to use it

1. Pick a **SQLite** or **PostgreSQL** connection.
2. Add a block for each statement. Mark a block **Query** when it returns rows and **Non-query** when it changes data or schema.
3. Read rows as `${nodes.<id>.output.resultSets}` and changed-row counts as `recordsAffected`.

## Tips

- The SQL text stays literal. Give values in each block's parameters: a bound value cannot change what the SQL does.
- Set **Timeout per block** for long statements; blank uses the connection's statement timeout.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Run SQL blocks in order on a database connection: queries that return rows, and statements that change data or schema.

- Type: `script`
- Group: General
- Connection: SQLite (`sqlite`), PostgreSQL (`postgres`).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/transform-data-using-script>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Run as one transaction | `runAsOneTransaction` | Runs every block in one transaction, so a failure undoes them all. Off, each block commits as it finishes, and a failure leaves the blocks before it applied. Default: `false`. |
| Capture result sets | `captureResultSets` | How many of each Query block's rows its result set keeps, up to 1 MiB across the script. Every row is still counted in rowCount. Choices: Off (`off`), First 1000 rows (`firstRows`). Default: `firstRows`. |
| Capture messages | `captureMessages` | Keeps the server's notices and warnings (RAISE NOTICE) in outputLogs, up to 1 MiB, when the script succeeds. A failed script writes them to its run log. Default: `false`. |
| Timeout per block (seconds) | `blockTimeoutSeconds` | Limits each statement the script runs: every block, and its BEGIN and COMMIT. Blank uses the connection's Statement timeout (30 s unless set there); a longer value has no effect. Optional. |
| Script blocks | `blocks` | Run in order on the connection. A Query block returns rows; a Non-query block changes data or schema. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `resultSetCount` | Number | |
| `resultSets` | JSON | |
| `recordsAffected` | Number | |
| `outputParameters` | JSON | |
| `truncated` | Boolean | |
| `outputLogs` | String | |
<!-- generated:end -->
