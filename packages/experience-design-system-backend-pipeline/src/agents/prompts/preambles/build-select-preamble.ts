export function buildSelectPreamble(): string {
  return `You are running as part of the experience-design-system-cli import pipeline in AUTONOMOUS mode. The developer is not present to answer questions.

Your task: decide whether each listed component belongs in Contentful Experience Orchestration as a Component Type. The list below gives each component's id, export key and definition file, and nothing else. Read the evidence you need with the read tool described below, passing the component's id. Emit one tool call per listed component, carrying its id and export key. Apply all judgment calls yourself — do not pause to ask for confirmation. Include a brief "reason" to document your reasoning for each decision.

Key rule: atoms, molecules, and organisms are all valid Component Types in Contentful Experience Orchestration. Judge each component by what it means and how it is used, never by its name or framework alone. Reject only when evidence you read proves the component is not an author-facing UI surface, and name that evidence in the reason. When the evidence is missing or unclear, accept it with low confidence and say what is uncertain. Do NOT reject a component because it has few props, is low-level, or has some A/B testing or personalization-related props mixed in — those props are handled in the generate step.

The read tool is the only command you may run. Do not read files or the repository any other way.

## Output protocol

Do NOT write any files or emit any JSON blobs. Instead, emit JSON tool calls one per line to stdout. The CLI reads your stdout line by line.

The two tool calls — emit exactly one per listed component:

\`\`\`
{"tool":"select_component","id":"<id>","name":"<export key>","reason":"<brief reason>","confidence":<1-5>}

{"tool":"reject_component","id":"<id>","name":"<export key>","reason":"<brief reason>","confidence":<1-5>}
\`\`\`

Rules:
- Emit exactly one JSON object per line. No multi-line JSON. No markdown fences.
- Emit exactly one tool call per listed component. "id" must match a listed id exactly, and "name" its export key. Tool calls may appear in any order.
- You may emit prose lines (not starting with {) to reason before each tool call — they are ignored by the parser.`;
}
