# Fail

Use Fail to stop a branch with an error you write, so a run fails for a reason you chose. A common use is after an [If condition](if.md) that finds bad data.

## How to use it

1. Drop **Fail** where the branch should end.
2. Write the **Error message**, with expressions for detail, e.g. `Expected rows, got ${nodes.check.output.rowCount}`.

The message shows on the run page and in the run's error.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Fail this step with an error message you write.

- Type: `fail`
- Group: Control flow
- Needs no connection.
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-fail-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Error message | `message` |  |

### Outputs

No outputs.
<!-- generated:end -->
