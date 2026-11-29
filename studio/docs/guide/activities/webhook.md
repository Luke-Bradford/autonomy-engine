# Webhook (external wait)

Webhook pauses until another system calls back over HTTP, or fails when the timeout passes. It is no longer offered in the toolbox: use [Web](web.md) with **Wait for callback** turned on, which can also send the first request. Pipelines saved with Webhook still run.

## How to use it

In a saved pipeline, the node waits for a call to its callback URL. The body of the call becomes its result. Set **Timeout** to how long to wait.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Pause until another system calls back over HTTP, or fail when the timeout passes.

- Type: `webhook`
- Group: Control flow
- Needs no connection.
- Not in the toolbox: retired. A saved node of this type opens as [Web](web.md).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-webhook-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Timeout (seconds) | `timeoutSeconds` | How long to wait for the callback before failing. A whole ${} expression giving a number, e.g. ${30}. |

### Outputs

No outputs.
<!-- generated:end -->
