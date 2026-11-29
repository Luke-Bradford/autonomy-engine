# Web

Use Web to call an API or any URL and use the reply later in the pipeline. The connection holds the base URL, the sign-in and the timeout; the activity names the path, the method, the headers and the body.

## How to use it

1. Create an **HTTP** connection with the API's base URL.
2. Drop **Web** on the canvas and pick the connection.
3. Set **Request URL** to a path such as `/v1/orders?page=${params.page}`.
4. Read the reply in a later activity as `${nodes.<id>.output.body}` and the status as `${nodes.<id>.output.status}`.

## Tips

- Put tokens in **Secret headers**, never in **Request headers**: a secret header is never echoed into the run log.
- Turn off **Fail on HTTP error** when a 404 is an answer you want to branch on, then test `status` in an [If condition](if.md).
- Turn on **Wait for callback** to hand work to another system and pause until it calls back. This replaces the separate [Webhook](webhook.md) activity.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Call a URL over an HTTP connection and read its response.

- Type: `web`
- Group: General
- Connection: HTTP (`http`).
- Azure Data Factory counterpart: <https://learn.microsoft.com/azure/data-factory/control-flow-web-activity>

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Request URL | `url` | The address to call, joined to the connection's base URL when it is relative. With Wait for callback on and this empty, nothing is sent and the activity only waits. Optional. |
| Method | `method` | Choices: GET (`GET`), POST (`POST`), PUT (`PUT`), PATCH (`PATCH`), DELETE (`DELETE`), HEAD (`HEAD`). Default: `GET`. |
| Request headers | `headers` | Optional. |
| Body | `body` | The payload sent with POST, PUT, PATCH or DELETE. GET and HEAD send none. Optional. |
| Secret headers | `secretHeaders` | Headers whose values come from stored secrets, sent last and never echoed. Optional. |
| Fail on HTTP error | `failOnHttpError` | Fail when the response status is 400 or above. Off, every status succeeds and is read from the status output. Default: `true`. |
| Treat as success | `successStatusCodes` | Status codes that succeed even though Fail on HTTP error is on, e.g. [404]. Optional. |
| HTTP request timeout | `httpRequestTimeoutSeconds` | Seconds the whole exchange may take, 1 to 600. Empty uses the connection's timeout, or 30. ADF's httpRequestTimeout. Optional. |
| Parse as | `parseAs` | JSON reads the body into a value; an empty body is null. Text keeps it a string. An error status let through keeps a body that is not JSON as text. Choices: JSON (`json`), Text (`text`). Default: `json`. |
| Max size (bytes) | `maxResponseBytes` | The largest response body read, up to 10485760. ADF's limit, 4 MB, by default. Default: `4194304`. |
| When over the limit | `whenOverLimit` | Fail, or keep the first Max size bytes, set truncated and warn. Truncate needs Parse as Text. Choices: Fail (`fail`), Truncate (`truncate`). Default: `fail`. |
| Wait for callback | `waitForCallback` | Wait until studio's callback URL is called; its JSON body is the callback output. With a Request URL, callBackUri is added to the JSON body; without one, nothing is sent. ADF's Webhook activity. Default: `false`. |
| Callback timeout | `callbackTimeoutSeconds` | Seconds to wait for the callback after the request succeeds (or from the start, with no Request URL), 1 to 604800. Empty waits 600. A wait that runs out fails the activity. Optional. |
| Report status on callback | `reportStatusOnCallback` | A callback whose StatusCode is 400 or above fails the activity, with its Error.ErrorCode and Error.Message. Default: `false`. |
| Retry on 429 and 503 | `retryOnThrottle` | A 429 or 5xx is retried under the activity's retry policy, after the server's Retry-After when it sends one. Off, a 429 or 503 fails without retrying; any other 5xx is still retried. Default: `true`. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `status` | Number | |
| `headers` | JSON | |
| `body` | JSON | |
| `bytes` | Number | |
| `durationMs` | Number | |
| `truncated` | Boolean | |
| `callback` | JSON | May be null. |
<!-- generated:end -->
