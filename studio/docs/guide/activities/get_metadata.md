# Get metadata

Use Get metadata to read facts about a file, a folder or a table before acting on it: does it exist, how big is it, when did it change, what columns does it have, or what does a folder hold. With **Wait until**, it also waits for a file or table to be ready.

## How to use it

1. Pick a connection and set **File or folder path**, or choose a source dataset.
2. Tick the facts you need in **Field list**, such as Exists, Size or Child items.
3. Read each fact as `${nodes.<id>.output.<field>}`, e.g. `${nodes.meta.output.exists}`.

## Tips

- To process every file in a folder, tick **Child items** and loop over `childItems` with a ForEach container.
- To wait for a file to arrive, set **Wait until** and **Give up after**. The run waits without holding a worker.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Read facts about a file, folder or table: whether it exists, its size, dates or columns, or list what a folder holds.

- Type: `get_metadata`
- Group: General
- Connection: File system (`fs`), SQLite (`sqlite`), PostgreSQL (`postgres`), Amazon S3 (`s3`), Azure Blob storage (`azure_blob`), MySQL (`mysql`).
- Source dataset: Database table (`table`), Delimited text (CSV) (`delimited`), Excel workbook (`excel`), JSON (`json`), JSON lines (`jsonl`), Parquet (`parquet`).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-get-metadata-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| File or folder path | `path` | Absolute, or relative to the connection's first allowed folder. Leave empty to read a delimited or Excel dataset chosen as Source dataset instead. Optional. |
| Field list | `fieldList` | Each ticked field fills the output of the same name; the rest are null. With Exists ticked, a missing path or dataset file gives false instead of failing. A file's Structure and Column count are read through its dataset. Choices: Exists (`exists`), Item name (`itemName`), Item type (`itemType`), Size (`size`), Created (`created`), Last modified (`lastModified`), Content MD5 (`contentMD5`), Child items (`childItems`), Structure (`structure`), Column count (`columnCount`), Row count (`rowCount`). |
| Filter | `childFilter` | Child items whose name matches this wildcard (* and ?). Default: `*`. |
| Child entries | `childType` | Which entries Child items lists. All includes links and other entries too. Choices: All (`all`), Files only (`files`), Folders only (`folders`). Default: `all`. |
| Include subfolders | `recursive` | Also lists every subfolder's contents, each named by its path, e.g. 2026/a.csv. Default: `false`. |
| Modified from | `modifiedStart` | Only files last modified at or after this UTC time. Folders are left out when set. Optional. |
| Modified before | `modifiedEnd` | Only files last modified before this UTC time. Folders are left out when set. Optional. |
| Wait until | `waitUntil` | Check the path, or the Source dataset's file or table, again on a timer until this holds, then read the ticked fields (ADF's Validation). A missing file, folder or table counts as not yet, and a table is not empty once it has a row. The run waits without holding a worker. Choices: Off (`off`), It exists (`exists`), It is not empty (`nonEmpty`), It is at least N bytes (`minimumSize`). Default: `off`. |
| Minimum bytes | `minimumSize` | The file must be at least this many bytes. A folder at the path fails the node. Optional. |
| Check every (seconds) | `checkEverySeconds` | Seconds between checks. ADF's Sleep, default 10. Default: `10`. |
| Give up after (seconds) | `giveUpAfterSeconds` | Fail the node if the condition still does not hold this long after the first check. ADF's Timeout, default 43200 (12 hours), at most 7 days and 5000 checks. Default: `43200`. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `path` | String | |
| `exists` | Boolean | May be null. |
| `itemName` | String | May be null. |
| `itemType` | String | May be null. |
| `size` | Number | May be null. |
| `created` | String | May be null. |
| `lastModified` | String | May be null. |
| `contentMD5` | String | May be null. |
| `childItems` | JSON | May be null. |
| `structure` | JSON | May be null. |
| `columnCount` | Number | May be null. |
| `rowCount` | Number | May be null. |
<!-- generated:end -->
