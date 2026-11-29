# If condition

Use If condition to take one branch when a condition is true and another when it is false. Connect the activities that should run on true to the **true** branch, and the rest to **false**.

## How to use it

1. Drop **If condition** on the canvas after the activity whose result you test.
2. Set **Condition** to a whole expression that gives true or false, e.g. `${greater(nodes.count.output.rowCount, 0)}`.
3. Drag from the true and false handles to the activities each branch runs.

## Tips

- There are no operators such as `>` or `==` in expressions. Use the functions `greater`, `equals`, `and` and `not`. See the [expression reference](../expression-functions.md).
- The condition must be the whole field: `${...}` with no text around it. Text around it turns the result into a string.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Run one branch when a condition is true and another when it is false.

- Type: `if`
- Group: Control flow
- Needs no connection.
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-if-condition-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Condition | `condition` | A whole ${} expression. True takes the true branch, false the false one. |

### Outputs

No outputs.
<!-- generated:end -->
