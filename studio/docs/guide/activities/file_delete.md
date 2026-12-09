# Delete file

Delete file deletes one file on a file system connection. It is not offered in the toolbox; use [Delete](delete.md), which deletes a file or the matching files in a folder, on file system, S3 or Azure Blob connections. Pipelines saved with it still run.

## How to use it

In a saved pipeline, the node deletes the file at **File path**, which must sit inside one of the connection's allowed folders.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Delete a file on a file system connection.

- Type: `file_delete`
- Group: General
- Connection: File system (`fs`).
- Not in the toolbox: retired. A saved node of this type opens as [Delete](delete.md).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/delete-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| File path | `path` | Must sit inside one of the connection's allowed folders. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `path` | String | |
<!-- generated:end -->
