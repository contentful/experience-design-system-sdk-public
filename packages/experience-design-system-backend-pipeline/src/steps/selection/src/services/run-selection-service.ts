import { buildPrompt, createLocalCliAgentInvoker, parseSelectToolCalls } from '../../../../agents/index.js';
import { describeAgentFailure } from '../../../../agents/helpers/metadata/describe-agent-failure.js';
import { runInPromptBatches } from '../../../../agents/helpers/run-in-prompt-batches.js';
import type { RunSelectionServiceOptions, SelectionServiceResult, ComponentSelection } from '../types/contract.js';

const DEFAULT_TIMEOUT_MS = Number(process.env.EDS_AGENT_TIMEOUT_MS ?? 5 * 60 * 1000);

export async function runSelectionService(options: RunSelectionServiceOptions): Promise<SelectionServiceResult> {
  const { components, agent, model } = options;
  if (components.length === 0) return { selections: [], warnings: [] };

  const warnings: string[] = [];
  const invoker = createLocalCliAgentInvoker({});

  // One prompt per batch of components, so the prompt does not grow with the size of the library. The agent answers by
  // component name, so the calls from every batch merge into one list.
  const batches = await runInPromptBatches({
    items: components,
    buildPrompt: (batch) =>
      buildPrompt({
        skill: 'select',
        mode: 'autonomous',
        rawComponentsInline: JSON.stringify(batch, null, 2),
        outDir: process.cwd(),
        ...(options.promptPath ? { skillPathOverride: options.promptPath } : {}),
        ...(options.promptText !== undefined ? { skillContentOverride: options.promptText } : {}),
      }),
    invoke: (prompt) => invoker.invoke({ agent, model, prompt, timeoutMs: DEFAULT_TIMEOUT_MS }),
  });

  const calls: ReturnType<typeof parseSelectToolCalls>['calls'] = [];
  for (const { result } of batches) {
    if (result.timedOut) throw new Error('selection agent timed out');
    if (result.exitCode !== 0) throw new Error(`selection ${describeAgentFailure(result)}`);

    const parsed = parseSelectToolCalls(result.stdout);
    for (const warning of parsed.warnings) warnings.push(`selection agent: ${warning}`);
    // An agent that was asked about components and decided none of them did not do the job.
    if (parsed.calls.length === 0) throw new Error(`selection ${describeAgentFailure(result)}`);
    calls.push(...parsed.calls);
  }

  const selections: ComponentSelection[] = calls.map((call) => ({
    name: call.name,
    component_id: call.name,
    decision: call.tool === 'reject_component' ? 'rejected' : 'accepted',
    reason: call.tool === 'reject_component' ? (call.reason ?? null) : null,
  }));

  return { selections, warnings };
}
