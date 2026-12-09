# Filter

Use Filter to keep only the items of an array that match a condition, such as the rows with a status of `open`. The result is a new array; the input is not changed.

## How to use it

1. Set **Input array** to a whole expression, e.g. `${nodes.lookup.output.rows}`.
2. Set **Keep when** to a condition over `item`, the element being tested, e.g. `${equals(item.status, 'open')}`.
3. Read the kept items as `${nodes.<id>.output.result}`.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Keep only the items of an array that match a condition.

- Type: `filter`
- Group: Control flow
- Needs no connection.
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-filter-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Input array | `items` | A whole ${} expression giving the array to filter. |
| Keep when | `predicate` | A whole ${} expression over item. The items it is true for are kept, in order. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `result` | JSON | |
<!-- generated:end -->
