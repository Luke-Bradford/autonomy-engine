# Set variable

Use Set variable to give a pipeline variable a new value while the run goes on, to add a value to an array variable, or to hand values back to the pipeline that called this one. Declare variables first on the pipeline's **Variables** tab.

## How to use it

1. Declare the variable on the **Variables** tab, with its type and default.
2. Drop **Set variable**, choose the **Operation**, and pick the **Variable name**.
3. Set **Value** to a literal or an expression.
4. Read the variable anywhere later as `${vars.<name>}`.

## Tips

- Two activities that may run at the same time must not set the same variable: the save check refuses that, because the final value would depend on timing.
- Use **Pipeline return value** in a child pipeline to pass results back to [Execute pipeline](execute_pipeline.md).

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Set a pipeline variable, add a value to the end of an array variable, or return values to the calling pipeline.

- Type: `set_variable`
- Group: Control flow
- Needs no connection.
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-set-variable-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Operation | `operation` | Set replaces the value. Append adds one value to the end of an array variable, as is, without converting it. Pipeline return value hands values to the pipeline that called this one. Choices: Set (`set`), Append (`append`), Pipeline return value (`return`). Default: `set`. |
| Variable name | `variable` | The name of a variable declared on the pipeline's Variables tab. Append needs an array variable. |
| Value | `value` |  |
| Return keys | `returnValues` | What this pipeline hands the Execute pipeline that called it. Make sure only one return value activity runs. Optional. |

### Outputs

No outputs.
<!-- generated:end -->
