# Execute pipeline

Use Execute pipeline to run another pipeline as one step of this one. Use it to share a set of steps between pipelines, or to split a large pipeline into parts you can test on their own.

## How to use it

1. Drop **Execute pipeline** and choose the pipeline and its version.
2. Fill in the child pipeline's parameters, with expressions where needed.
3. Choose whether to wait for the child run to finish.
4. With waiting on, read values the child returned (through [Set variable](set_variable.md)'s **Pipeline return value**) as `${nodes.<id>.output.pipelineReturnValue.<key>}`.

The child appears as its own run, linked to the parent on the run page.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Run another pipeline as a step of this one.

- Type: `execute_pipeline`
- Group: Control flow
- Needs no connection.
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-execute-pipeline-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| `pipelineVersionId` | `pipelineVersionId` |  |
| `params` | `params` |  |
| `wait` | `wait` | Optional. |
| `binding` | `binding` | Optional. |

### Outputs

No outputs.
<!-- generated:end -->
