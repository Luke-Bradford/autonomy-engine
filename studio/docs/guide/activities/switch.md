# Switch

Use Switch to pick one of several branches by a value, such as a region or a file type. Each case is a branch; a value that matches no case takes the default branch.

## How to use it

1. Set **Switch on** to an expression, e.g. `${params.region}`.
2. Add a case for each value you handle, such as `eu` and `us`.
3. Connect each case's handle, and the default handle, to the activities that branch runs.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Pick the branch whose case matches a value, or the default branch when none does.

- Type: `switch`
- Group: Control flow
- Needs no connection.
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-switch-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Switch on | `on` |  |
| Cases | `cases` | Each case is a branch; a value matching none takes the default branch. |

### Outputs

No outputs.
<!-- generated:end -->
