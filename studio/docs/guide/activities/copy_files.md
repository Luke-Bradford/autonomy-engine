# Copy data

This is the **Copy files** mode of [Copy data](copy.md): it copies files as they are, without reading them as rows, from one file connection to another. Use it to move files between a local folder, S3 and Azure Blob, to archive processed files, or to write text you give it as a file. You reach it from Copy data's mode switch.

## How to use it

1. Drop **Copy data** and switch it to **Copy files**.
2. Pick the source and sink connections.
3. Choose **Path type**: one file, a folder with a wildcard, a list of files, or inline content.
4. Set **Sink folder**, and choose **After copy** to keep, delete or move each source file.

## Tips

- Set **Load** to Incremental to copy only files that changed since the last successful run.
- **Copy behaviour** Merge joins every file into one, for example many daily CSV files into one.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Copy files as they are, without parsing them, from one file connection to another.

- Type: `copy_files`
- Group: General
- Source connection: File system (`fs`), Amazon S3 (`s3`), Azure Blob storage (`azure_blob`).
- Sink connection: File system (`fs`), Amazon S3 (`s3`), Azure Blob storage (`azure_blob`).
- Not in the toolbox: you reach it from another activity, or it opens from a saved pipeline.
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/copy-activity-overview>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Path type | `pathType` | File copies one file. Folder copies the files in a folder that match the wildcard. File list copies the files named in a text file. Inline content writes the Content box as one file. Choices: File (`file`), Folder (`folder`), File list (`list`), Inline content (`inline`). Default: `folder`. |
| Source path | `sourcePath` | The file, or the folder to copy from. With a file list, the folder its paths are relative to. Absolute, or relative to the connection's first allowed folder. Optional. |
| Content | `content` | Inline content only. The text to write, as UTF-8, to the file named under Sink. It may hold dynamic content, such as an earlier activity's output. Optional. |
| Wildcard | `wildcard` | Folder only. Matches file names: * is any run of characters, ? is one character. Default: `*`. |
| File list path | `fileListPath` | File list only. A text file with one path per line, relative to the source path. Absolute, or relative to the connection's first allowed folder. Optional. |
| Include subfolders | `recursive` | Folder only. Also copies matching files in every subfolder. Default: `true`. |
| Load | `load` | Incremental copies only the files created, changed or moved in since the last successful run; the first run copies every file. Each source and sink folder keeps its own time, so a sink folder that changes on every run copies every file. Choices: Full (`full`), Incremental (`incremental`). Default: `full`. |
| Modified from | `modifiedStart` | Only files last modified at or after this UTC time, e.g. 2026-10-13T00:00:00Z. Optional. |
| Modified before | `modifiedEnd` | Only files last modified before this UTC time. Optional. |
| After copy | `afterCopy` | What happens to each source file once it is copied. Delete and Move need writes allowed on the source connection. Choices: Keep source (`keep`), Delete source (`delete`), Move source to (`move`). Default: `keep`. |
| Move to | `moveTo` | Move only. The folder each source file moves to, keeping its subfolders. Absolute, or relative to the connection's first allowed folder. Optional. |
| Sink folder | `sinkFolder` | The folder files are written to. Empty means the connection's first allowed folder. Absolute, or relative to the connection's first allowed folder. Optional. |
| File name | `sinkFileName` | For one file or a merge: the name to write, which may include subfolders. Empty keeps the source name. Optional. |
| Copy behaviour | `copyBehavior` | Preserve keeps the source subfolders, Flatten writes every file into the folder, Merge joins every file into one. Choices: Preserve hierarchy (`preserve`), Flatten (`flatten`), Merge into one file (`merge`). Default: `preserve`. |
| If file exists | `ifExists` | Choices: Overwrite (`overwrite`), Skip (`skip`), Fail (`fail`). Default: `overwrite`. |
| Skip missing files | `skipMissingFiles` | Folder or file list only. Skips and logs a file or subfolder removed by someone else during the copy, instead of failing. A file-list line naming a file that is not there still fails. Default: `true`. |
| Skip forbidden files | `skipForbiddenFiles` | Folder or file list only. Skips and logs a file or subfolder the connection is not permitted to read, instead of failing. Default: `false`. |
| Verify copied files | `validateDataConsistency` | Checks that each file did not change while it was copied, and that the file written is the size read. If not, the copy fails and that file is not written. Preserve hierarchy only. Default: `false`. |
| Skip inconsistent files | `skipInconsistentFiles` | Folder or file list, with Verify copied files. Skips and logs a file that changed while it was copied, instead of failing. Default: `false`. |
| Session log | `logLevel` | Warnings logs what was skipped or kept, and any failure. Everything also logs each item or batch handled. Choices: Off (`off`), Warnings (`warning`), Everything (`info`). Default: `warning`. |
| Write to | `logTo` | Run log keeps up to 1000 lines with the run, in its Logs tab. Folder writes every line to a CSV file. Choices: Run log (`run`), Folder (`folder`). Default: `run`. |
| Log folder | `logFolder` | The folder the CSV file is written to, on the log connection. Absolute, or relative to that connection's first allowed folder. It must exist. Optional. |
| Log mode | `logMode` | Reliable writes the log after each file or batch, and stops the copy if it cannot. Best effort writes it in batches and keeps copying, so the file can miss lines. Choices: Best effort (`bestEffort`), Reliable (`reliable`). Default: `reliable`. |
| Degree of copy parallelism | `parallelCopies` | How many files are copied at once, 1 to 64. A merge writes one file, so it copies one at a time. Default: `1`. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `filesRead` | Number | |
| `filesWritten` | Number | |
| `filesSkipped` | Number | |
| `filesDeleted` | Number | |
| `filesMoved` | Number | |
| `bytesRead` | Number | |
| `bytesWritten` | Number | |
| `source` | String | |
| `dest` | String | |
| `durationMs` | Number | |
| `throughput` | Number | May be null. |
| `consistency` | JSON | |
| `usedParallelCopies` | Number | |
| `logPath` | String | May be null. |
| `watermark` | JSON | May be null. |
<!-- generated:end -->
