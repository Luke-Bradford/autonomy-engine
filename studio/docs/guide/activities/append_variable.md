# Append variable

Append variable adds one value to the end of an array variable. It is no longer offered on its own: [Set variable](set_variable.md) with the **Append** operation does the same. Pipelines saved with it still open and run.

## How to use it

Use Set variable for new work. In a saved pipeline, the node keeps its **Variable name** and **Value** and runs as before.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Add a value to the end of an array variable.

- Type: `append_variable`
- Group: Control flow
- Needs no connection.
- Not in the toolbox: retired. A saved node of this type opens as [Set variable](set_variable.md).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-append-variable-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Variable name | `variable` | The name of an array variable declared on the pipeline's Variables tab. To replace a value instead, use Set variable. |
| Value | `value` |  |

### Outputs

No outputs.
<!-- generated:end -->
