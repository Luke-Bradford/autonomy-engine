# Copy file

Copy file is retired. A saved node of this type opens as [Copy data](copy_files.md) in its file mode, with the same source and destination, and runs there. Use Copy data for new work.

## How to use it

Open the pipeline and save it: the node is shown and saved as Copy data. If a path cannot be carried across faithfully, the node stays as it was and still runs.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Copy a file to another path on a file system connection.

- Type: `file_copy`
- Group: General
- Connection: File system (`fs`).
- Not in the toolbox: retired. A saved node of this type opens as [Copy data](copy_files.md).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/copy-activity-overview>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Source path | `source` | Must sit inside one of the connection's allowed folders. |
| Destination path | `dest` | Must sit inside one of the connection's allowed folders. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `bytesWritten` | Number | |
| `source` | String | |
| `dest` | String | |
<!-- generated:end -->
