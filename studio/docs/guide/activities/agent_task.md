# Agent task

Use Agent task to hand a whole task to a coding agent, such as Claude Code or Codex, running on this machine. The agent works in a folder you name and its final message becomes the output. Use it when a job needs tools and several steps; use [LLM call](llm_call.md) for a single prompt and reply.

## How to use it

1. Create an **Agent CLI** connection naming the agent and its working directory.
2. Drop **Agent task** on the canvas and pick the connection.
3. Write the **Task** in plain words, with expressions for any inputs.
4. Read the result as `${nodes.<id>.output.output}` and test `exitCode` for success.

## Tips

- An agent can change files. Point **Working directory** at a folder the agent may change, never at your home folder.
- `truncated` is true when the agent wrote more than the collection limit; the output is then only the first part.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Hand a task to a coding agent such as Claude Code or Codex and capture its result.

- Type: `agent_task`
- Group: AI
- Connection: Agent CLI (subscription) (`agent_cli`).

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| Task | `task` |  |
| Working directory | `cwd` | Where the agent runs. Overrides the connection's working directory. Optional. |
| Output schema | `outputSchema` | Optional. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `output` | String | |
| `exitCode` | Number | |
| `truncated` | Boolean | |
<!-- generated:end -->
