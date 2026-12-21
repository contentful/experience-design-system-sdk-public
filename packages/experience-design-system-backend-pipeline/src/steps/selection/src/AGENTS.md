# Step 3 — Selection

Runs the AI agent to decide which extracted components belong in the final CDF.

## What it does

1. Builds a selection prompt (`skill: 'select'`, `mode: 'autonomous'`) with the full component list inlined.
2. Invokes the agent via `createLocalCliAgentInvoker` and parses `select_component` / `reject_component` tool calls.
3. Returns one `ComponentSelection` per decision — accepted entries pass through to generation; rejected entries carry a reason string.

Empty input short-circuits with no agent call. A timeout or a non-zero exit throws.

## Input

`SelectComponentsEndpointRequest`

| Field                                 | Type                             | Notes                                                   |
|---------------------------------------|----------------------------------|---------------------------------------------------------|
| `components`                          | `RawComponentDefinition[]`       | From Step 2 (or Step 1 when composition is skipped)     |
| `agent`                               | `AgentName?`                     | Defaults to `claude`                                    |
| `model`                               | `string?`                        | Per-agent model override                                |
| `promptText` / `promptPath`           | `string?`                        | Override the built-in `select` skill prompt             |
| `onWarning`                           | callback                         | Human-readable warnings                                 |

## Output

`SelectComponentsEndpointResponse` — `{ selections: ComponentSelection[], warnings: string[] }`. Each selection: `{ name, component_id, decision: 'accepted'|'rejected', reason: string|null }`.

## Cache

None. Every run calls the agent.

## External calls

AI agent via `createLocalCliAgentInvoker` from this package's `src/agents/`. Timeout: `EDS_AGENT_TIMEOUT_MS` env or 5 min. Claude and Codex prompts go over stdin by default; other agents use argv. There is no application prompt-size limit. No HTTP calls.

## DSI contribution

Narrows the component set before generation runs — expensive agent calls in Step 4 only fire for accepted components. Selection results are not recorded in analytics today: the completion event has an `accepted_component_count` field, but nothing sets it. Only the extracted component count is recorded.
