import { buildPrompt, createLocalCliAgentInvoker, parseSelectToolCalls } from '../../../../agents/index.js';
import { acceptReply, runAgentCall } from '../../../../agents/services/run-agent-call.js';
import { ISOLATED_AGENT_ENV } from '../../../../agents/constants/isolated-agent-env.js';
import { toPromptComponent } from '../../../../agents/prompts/helpers/to-prompt-component.js';
import type { RunSelectionServiceOptions, SelectionServiceResult, ComponentSelection } from '../types/contract.js';

const DEFAULT_TIMEOUT_MS = Number(process.env.EDS_AGENT_TIMEOUT_MS ?? 5 * 60 * 1000);

export async function runSelectionService(options: RunSelectionServiceOptions): Promise<SelectionServiceResult> {
  const { components, agent, model } = options;
  if (components.length === 0) return { selections: [], warnings: [] };

  const warnings: string[] = [];
  const invoker = createLocalCliAgentInvoker({});

  const prompt = await buildPrompt({
    skill: 'select',
    mode: 'autonomous',
    rawComponentsInline: JSON.stringify(components.map(toPromptComponent)),
    outDir: process.cwd(),
    ...(options.promptPath ? { skillPathOverride: options.promptPath } : {}),
    ...(options.promptText !== undefined ? { skillContentOverride: options.promptText } : {}),
  });

  const outcome = await runAgentCall({
    subjectId: 'selection',
    prompt,
    maxAttempts: 1,
    invoke: (attemptPrompt) =>
      invoker.invoke({
        agent,
        model,
        prompt: attemptPrompt,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        env: ISOLATED_AGENT_ENV,
        purpose: 'selection',
      }),
    parse: parseSelectToolCalls,
    validate: acceptReply,
  });
  if (outcome.status === 'timed-out') throw new Error('selection agent timed out');
  if (outcome.status !== 'accepted')
    throw new Error(`selection agent exited with code ${outcome.last.result.exitCode}`);

  const parsed = outcome.value;
  for (const warning of parsed.warnings) warnings.push(`selection agent: ${warning}`);

  const selections: ComponentSelection[] = parsed.calls.map((call) => ({
    name: call.name,
    component_id: call.name,
    decision: call.tool === 'reject_component' ? 'rejected' : 'accepted',
    reason: call.tool === 'reject_component' ? (call.reason ?? null) : null,
  }));

  return { selections, warnings };
}
