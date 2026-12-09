# Write file

Write file writes text to a file on a file system connection. It is not offered in the toolbox; pipelines saved with it still run. For new work, use [Copy data](copy_files.md) with the **Inline content** path type, which writes text you give it as one file.

## How to use it

In a saved pipeline, the node writes **Content** to **File path**, which must sit inside one of the connection's allowed folders.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Write text to a file on a file system connection.

- Type: `file_write`
- Group: General
- Connection: File system (`fs`).
- Not in the toolbox: retired. A saved node of this type opens as [Copy data](copy_files.md).

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| File path | `path` | Must sit inside one of the connection's allowed folders. |
| Content | `content` |  |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `bytesWritten` | Number | |
| `path` | String | |
<!-- generated:end -->
