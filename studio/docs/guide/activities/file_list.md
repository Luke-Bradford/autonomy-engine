# List directory

List directory lists the files and folders in a directory on a file system connection. It is not offered in the toolbox; use [Get metadata](get_metadata.md) with the **Child items** field ticked, which does the same on more kinds of storage. Pipelines saved with it still run.

## How to use it

In a saved pipeline, the node lists **Folder path** and returns the entries as `${nodes.<id>.output.entries}`.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

List the files and folders in a directory on a file system connection.

- Type: `file_list`
- Group: General
- Connection: File system (`fs`).
- Not in the toolbox: retired. A saved node of this type opens as [Get metadata](get_metadata.md).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-get-metadata-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Folder path | `path` | Must sit inside one of the connection's allowed folders. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `entries` | JSON | |
| `path` | String | |
<!-- generated:end -->
