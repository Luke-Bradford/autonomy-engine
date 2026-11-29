# Lookup

This is the **Whole file as text** mode of [Lookup](lookup.md): it reads a file on a file system connection and returns its contents as one string. You reach it from Lookup's mode switch, not from the toolbox.

## How to use it

1. Drop **Lookup** and switch it to **Whole file as text**.
2. Pick a **File system** connection and set **File path** inside one of its allowed folders.
3. Read the text as `${nodes.<id>.output.content}`.

A file larger than the connection's largest-read limit fails, unless **When over the limit** is set to truncate.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Read the contents of a file on a file system connection.

- Type: `file_read`
- Group: General
- Connection: File system (`fs`).
- Not in the toolbox: you reach it from another activity, or it opens from a saved pipeline.
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-lookup-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| File path | `path` | Must sit inside one of the connection's allowed folders. |
| When over the limit | `overLimit` | A file larger than the connection's Largest file read. Fails unless set to Truncate and warn. Choices: Truncate and warn (`truncate`), Fail (`fail`). Default: `fail`. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `content` | String | |
| `path` | String | |
| `bytes` | Number | |
| `truncated` | Boolean | |
<!-- generated:end -->
