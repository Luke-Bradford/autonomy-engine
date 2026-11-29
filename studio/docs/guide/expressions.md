# Expressions

An expression puts a value that is only known at run time into an activity's
setting: a parameter, an earlier activity's output, a variable, or the time the
run started. You write it inside `${ }`, for example `${params.region}`.

For every function you can call, see the
[function reference](expression-functions.md).

## Whole value or text

Where an expression sits in the field decides what you get.

- **Whole value.** The field is one `${...}` and nothing else, such as
  `${params.limit}`. The result keeps its type: a number stays a number, an
  array stays an array.
- **Text.** The field mixes text and expressions, such as
  `report_${params.region}.csv`. Each expression is turned into text and joined.

Some settings need a whole value: a condition, a wait time, an array to filter.
The form says so under the field, and save refuses text around the braces
there, because `true` would become the string `"true"`.

To write a literal `${` in text, write `$${`.

## What an expression can hold

An expression is one of three things:

- a **literal**: a number (`42`, `7.5`), `true` or `false`, or a string in
  single or double quotes (`'eu'`, `"eu"`);
- a **reference** to a value, such as `params.region` (below);
- a **function call**, such as `concat('file_', params.region)`. Arguments may be
  literals, references or other calls.

There are no operators. Write `greater(a, b)` instead of `a > b`,
`add(a, b)` instead of `a + b`, and `equals(a, b)` instead of `a == b`. Save
names the function to use when it finds an operator.

Quotes have no backslash escape. A string in single quotes may hold a double
quote, and the other way round.

Values are never converted for you: `add('2', 3)` fails instead of giving `5`.
Use the conversion functions, such as `int('2')`, when you mean it.

## References

| Reference | What it is |
| --- | --- |
| `${params.<name>}` | A pipeline parameter, set when the run starts. |
| `${vars.<name>}` | A pipeline variable, declared on the pipeline's Variables tab and changed by [Set variable](activities/set_variable.md). |
| `${global.<name>}` | A workspace global parameter, as it was when the run started. |
| `${nodes.<id>.output.<name>}` | An output of an earlier activity. Each activity's page lists its outputs. |
| `${nodes.<id>.status}` | An earlier activity's outcome, once it has finished: success, failure or skipped. |
| `${item}` | The current element inside a ForEach container, or inside Filter's **Keep when**. |
| `${run.<field>}` | A fact about this run (below). |
| `${trigger.<field>}` | A fact about what started this run (below). |
| `${tool.args.<name>}` | An argument the model passed to a tool, only inside an LLM call's tool definitions. |

### Run fields

- `${run.runId}`: this run's id.
- `${run.startedAt}`: when the run started, as an ISO 8601 UTC time.
- `${run.pipelineVersionId}`: the pipeline version this run is running.
- `${run.triggerId}`: the trigger that started the run, or null for a manual run.
- `${run.parentRunId}`: the run that called this one through Execute pipeline, or null.

### Trigger fields

- `${trigger.triggerId}`: the trigger's id, or null when no trigger fired.
- `${trigger.scheduledTime}`: the time a schedule trigger was due, or null.
- `${trigger.body}`: the payload a webhook or event trigger sent, as JSON.

A tumbling window trigger also has `${trigger.windowStart}` and
`${trigger.windowEnd}`. They can only be used in that trigger's parameter
bindings: pass them to the pipeline as parameters.

## Reaching inside a value

Use `.` for a field and `[ ]` for a position or a key:

- `${nodes.lookup.output.firstRow.customer_id}`
- `${nodes.lookup.output.rows[0].sku}`
- `${params.config['file-name']}` for a key with a character that cannot follow a `.`
- `${nodes.lookup.output.rows[params.i]}`: the index may itself be an expression.

A path that walks into a missing field or past the end of an array fails the
activity. Wrap it in `default()` to use a fallback instead:
`${default(nodes.lookup.output.firstRow.note, 'none')}`.

## Arrays and `item`

Three functions take a condition or a value to compute per element, and read
the element as `item`: `filter`, `map` and `count`. For example,
`${count(nodes.lookup.output.rows, equals(item.status, 'open'))}` counts the
open rows.

## Dates and times

Expressions have no clock of their own, so a run gives the same answers when it
is replayed. Date functions take a timestamp you give them, such as
`${run.startedAt}` or `${trigger.scheduledTime}`, and work in UTC. For
example, `${formatDateTime(run.startedAt, 'yyyy-MM-dd')}` gives the run's date.

## Where you can see an expression's value

A run records what each expression became, and the value of each reference it
read, so you can check what an activity was actually given. Secret values are
never recorded.
