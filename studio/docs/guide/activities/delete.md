# Delete

Use Delete to remove one file, or the files in a folder that match a wildcard, on a file system, S3 or Azure Blob connection. Use it to clear a landing folder after a copy, or to remove old files by date.

## How to use it

1. Pick the connection and choose **Path type**: File or Folder.
2. Set **File or folder path**. For a folder, set **Wildcard**, e.g. `*.csv`.
3. Narrow by date with **Modified from** and **Modified before** if needed.
4. Read how many files went as `${nodes.<id>.output.filesDeleted}`.

## Tips

- Turn on **Fail if nothing matched** when an empty folder means something went wrong.
- The folder itself is kept; turn on **Delete empty folders** to tidy the subfolders left empty.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Delete a file, or the files in a folder that match a wildcard, on a file system, S3 or Azure Blob connection.

- Type: `delete`
- Group: General
- Connection: File system (`fs`), Amazon S3 (`s3`), Azure Blob storage (`azure_blob`).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/delete-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Path type | `pathType` | File deletes one file. Folder deletes the files in a folder that match the wildcard; the folder itself is kept. Choices: File (`file`), Folder (`folder`). Default: `folder`. |
| File or folder path | `path` | The file to delete, or the folder to delete files from. Absolute, or relative to the connection's first allowed folder. |
| Wildcard | `wildcard` | Folder only. Deletes files whose name matches: * is any run of characters, ? is one character. Default: `*`. |
| Include subfolders | `recursive` | Folder only. Also deletes matching files in every subfolder. The subfolders are kept unless Delete empty folders is on. Default: `false`. |
| Modified from | `modifiedStart` | Only files last modified at or after this UTC time, e.g. 2026-10-13T00:00:00Z. Optional. |
| Modified before | `modifiedEnd` | Only files last modified before this UTC time. Optional. |
| Max concurrent deletes | `maxConcurrentConnections` | How many files are deleted at once, 1 to 64. ADF's Max concurrent connections, default 1. Default: `1`. |
| Fail if nothing matched | `failIfNothingMatched` | Fail, before deleting anything, when no file matches. A missing path matches nothing. Default: `false`. |
| Delete empty folders | `deleteEmptyFolders` | After the files, remove every subfolder left empty, ones empty already included. Never the folder at the path. Default: `false`. |
| Session log | `logLevel` | Warnings logs what was skipped or kept, and any failure. Everything also logs each item or batch handled. Choices: Off (`off`), Warnings (`warning`), Everything (`info`). Default: `warning`. |
| Write to | `logTo` | Run log keeps up to 1000 lines with the run, in its Logs tab. Folder writes every line to a CSV file. Choices: Run log (`run`), Folder (`folder`). Default: `run`. |
| Log folder | `logFolder` | The folder the CSV file is written to, on the same connection. Absolute, or relative to the connection's first allowed folder. It must exist. Optional. |
| Log mode | `logMode` | Reliable writes the log after each file or batch, and stops the copy if it cannot. Best effort writes it in batches and keeps copying, so the file can miss lines. Choices: Best effort (`bestEffort`), Reliable (`reliable`). Default: `reliable`. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `path` | String | |
| `filesDeleted` | Number | |
| `foldersDeleted` | Number | |
| `logPath` | String | May be null. |
<!-- generated:end -->
