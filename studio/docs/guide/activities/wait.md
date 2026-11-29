# Wait

Use Wait to pause one branch for a number of seconds, for example to give another system time to finish before you check it. Other branches keep running.

## How to use it

Set **Wait time** to a whole expression giving the seconds, e.g. `${30}` or `${params.delaySeconds}`. A bare number without `${}` is refused at save.

To wait until a file or table is ready rather than for a fixed time, use **Wait until** on [Get metadata](get_metadata.md).

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Pause this branch of the pipeline for a set number of seconds.

- Type: `wait`
- Group: Control flow
- Needs no connection.
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-wait-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Wait time (seconds) | `seconds` | A whole ${} expression giving a number, e.g. ${30}. |

### Outputs

No outputs.
<!-- generated:end -->
