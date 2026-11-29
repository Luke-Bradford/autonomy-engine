# HTTP request

HTTP request is the earlier, simpler HTTP activity. It is no longer offered in the toolbox, and pipelines saved with it still run. Use [Web](web.md) for new work: it does everything this one does, plus status handling, size limits and callbacks.

## How to use it

Open a saved pipeline that holds one. The node keeps its settings and runs as before. Read the reply as `${nodes.<id>.output.body}`.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Send a request to a URL over an HTTP connection and capture the response.

- Type: `http_request`
- Group: General
- Connection: HTTP (`http`).
- Not in the toolbox: retired. A saved node of this type opens as [Web](web.md).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-web-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Request URL | `url` | The address to call, joined to the connection's base URL when it is relative. |
| HTTP method | `method` | Defaults to GET. Optional. |
| Request headers | `headers` | Optional. |
| Request body | `body` | Optional. |
| Secret headers | `secretHeaders` | Headers whose values come from stored secrets, sent last and never echoed. Optional. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `status` | Number | |
| `body` | String | |
| `headers` | JSON | |
<!-- generated:end -->
