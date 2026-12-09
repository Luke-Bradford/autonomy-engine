# LLM call

Use LLM call to send a prompt to a language model and use its reply in later activities: summarise text, classify a row, extract fields, or draft a message. The connection names the provider (Anthropic, OpenAI, Ollama, or a local agent CLI) and holds its key.

## How to use it

1. Create a connection for your provider and choose a default model on it.
2. Drop **LLM call** on the canvas and pick the connection.
3. Write the **User prompt**. Pull data in with expressions, e.g. `Summarise: ${nodes.fetch.output.body}`.
4. Read the reply as `${nodes.<id>.output.text}`.

## Tips

- Set **Output mode** to structured and give an **Output schema** to get JSON fields you can address one by one.
- To enrich many rows, put the LLM call inside a **ForEach** container over the rows and use `${item}` in the prompt.
- Leave **Capture level** at metadata unless you need the full text in the run history: full text keeps prompts and replies on disk.

<!-- generated:start (do not edit; see user-guide.test.ts) -->
## Reference

Send a prompt to a language model and use its reply in later activities.

- Type: `llm_call`
- Group: AI
- Connection: Anthropic API (`anthropic_api`), OpenAI API (`openai_api`), Ollama (`ollama`), Agent CLI (subscription) (`agent_cli`).

### Settings

| Setting | Key | What it does |
| --- | --- | --- |
| User prompt | `prompt` | A single user message. Use this or Conversation, not both. Optional. |
| System prompt | `system` | Optional. |
| Conversation | `messages` | Role-tagged turns sent in order. Use this or User prompt, not both. Optional. |
| Model for this step | `model` | Optional. |
| Max output tokens | `maxTokens` | Optional. |
| Temperature | `temperature` | The allowed range depends on the provider. Optional. |
| Top P | `topP` | Optional. |
| Stop sequences | `stop` | Optional. |
| Seed | `seed` | Optional. |
| Reasoning effort | `reasoningEffort` | Choices: Low (`low`), Medium (`medium`), High (`high`), Max (`max`). Optional. |
| Output mode | `outputMode` | Choices: Text (`text`), Structured (`structured`). Optional. |
| Output schema | `outputSchema` | Optional. |
| Tool definitions | `tools` | Optional. |
| Tool choice | `toolChoice` | Choices: Model decides (`auto`), Must call a tool (`required`), No tool calls (`none`). Optional. |
| Max tool rounds | `maxToolIterations` | How many tool round trips one attempt may spend. Defaults to 1. Optional. |
| History | `history` | A whole ${} expression giving earlier turns, e.g. another step's messages output. Optional. |
| Emit transcript | `emitMessages` | Adds a messages output holding the whole conversation. Not with structured output. Optional. |
| Capture level | `capture` | Metadata only keeps lengths and hashes; Full text also keeps the text. Defaults to Metadata only. Choices: Metadata only (`metadata`), Full text (`full`). Optional. |
| Capture reasoning trace | `captureReasoning` | Also records the model's reasoning summary. Needs Capture level full. Optional. |

### Outputs

Read an output in a later activity as `${nodes.<id>.output.<name>}`.

| Output | Type | Note |
| --- | --- | --- |
| `text` | String | |
| `stopReason` | String | |
<!-- generated:end -->
