import type { AgentName } from '@contentful/experience-design-system-backend-pipeline';
import { AGENT_LABELS } from '@tui/settings/configuration/agents/agent-store.js';
import { agentModelLabel, resolvedAgentModel } from '../../shared/agent-model-label.js';
import { jobData, jobLines } from '../../shared/job-log.js';
import type { RunningLine } from '../../shared/running-step/logic.js';
import type { GenerationInput, GenerationResult } from './types.js';

// What the debug log says about the Generation: which agent ran and with what, how many of the accepted components came
// out, what each job did and how long it took, and where it stopped if it failed. The counts are logged, not the lists of
// names; the Scope gate log has the names. When components failed in the agent, the log also says how big each prompt
// was and what made it that size, and how each call ended: sizes and counts only, never the prompt itself.

type FailedResult = Extract<GenerationResult, { ok: false }>;

type Diagnosed = NonNullable<FailedResult['componentDiagnostics']>[number];
type Trace = NonNullable<Diagnosed['attempts'][number]['trace']>;

const num = (count: number): string => count.toLocaleString('en-US');
const chars = (count: number): string => `${num(count)} characters`;

function callLine(attempt: number, trace: Trace): string {
  const setup = [
    trace.cli_version ? `Claude Code ${trace.cli_version}` : undefined,
    trace.model,
    trace.context_window ? `context window ${num(trace.context_window)}` : undefined,
  ].filter(Boolean);
  const tools = trace.tool_calls.length
    ? trace.tool_calls
        .map((call) => `${call.name} (${num(call.input_chars)} in, ${num(call.result_chars ?? 0)} back)`)
        .join(', ')
    : 'none';
  const servers = trace.mcp_servers?.map((server) => `${server.name} (${server.status})`).join(', ');
  const ended = trace.result?.message ?? trace.errors?.at(-1);
  return [
    `  - call ${attempt}: ${setup.length ? `${setup.join(', ')}; ` : ''}${trace.requests.length} request${trace.requests.length === 1 ? '' : 's'}, peak input ${num(trace.peak_input_tokens)} tokens`,
    `tools: ${tools}`,
    ...(servers ? [`MCP: ${servers}, ${trace.mcp_tools ?? 0} tools`] : []),
    ...(ended ? [`ended: ${ended}`] : []),
  ].join('; ');
}

function contextLine(probe: NonNullable<Diagnosed['context_probe']>): string {
  if ('error' in probe) return `  - context: not available (${probe.error})`;
  const largest = [
    ...probe.mcp_servers.map((server) => ({ label: `MCP ${server.name}`, tokens: server.tokens })),
    ...probe.memory_files.map((file) => ({ label: `memory ${file.type}`, tokens: file.tokens })),
  ]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 5)
    .map((entry) => `${entry.label} ${num(entry.tokens)}`);
  return `  - context: ${num(probe.total)} total, ${num(probe.occupied)} used, ${num(probe.reserved)} reserved, ${num(probe.free)} free${largest.length ? `; largest: ${largest.join(', ')}` : ''}`;
}

function agentLines({ attempts, context_probe }: Diagnosed): string[] {
  return [
    ...attempts.flatMap((attempt) => (attempt.trace ? [callLine(attempt.attempt, attempt.trace)] : [])),
    ...(context_probe ? [contextLine(context_probe)] : []),
  ];
}

/** One line per diagnosed component, plus the size of the target space once, since every prompt carries a summary of it. */
function diagnosticLines(result: FailedResult): string[] {
  const diagnosed = result.componentDiagnostics ?? [];
  if (diagnosed.length === 0) return [];
  const space = diagnosed.find((entry) => entry.prompt.space)?.prompt.space;
  return [
    `Failed in the agent: ${result.failedComponents ?? diagnosed.length} component${(result.failedComponents ?? diagnosed.length) === 1 ? '' : 's'}`,
    ...(space ? [`Target space: ${space.components} components, ${space.tokens} tokens`] : []),
    'What went into the prompts:',
    ...diagnosed.flatMap((entry) => {
      const { component, prompt, attempts } = entry;
      const largest = `${prompt.largest_section} ${prompt.sections[prompt.largest_section]?.toLocaleString('en-US') ?? 0}`;
      const calls = attempts
        .map((attempt) => `exit ${attempt.exit_code}${attempt.timed_out ? ' (timed out)' : ''}`)
        .join(', ');
      return [
        `- ${component}: ${chars(prompt.prompt_chars)}, largest input ${largest}; ${attempts.length} call${attempts.length === 1 ? '' : 's'}: ${calls}`,
        ...agentLines(entry),
      ];
    }),
  ];
}

/** The log's two sections: `summary` for a person, `data` for AI, both carrying the same facts. */
export function generationLog({
  input,
  result,
  rows,
}: {
  input: GenerationInput;
  result: GenerationResult;
  /** The rows the screen showed, with how long each one took. */
  rows: readonly RunningLine[];
}): { summary: string[]; data: Record<string, unknown>; status: 'success' | 'error' } {
  const settings = {
    agent: input.agent,
    agent_model: input.agentModel ?? '',
    resolved_model: input.agentModel || resolvedAgentModel(input.agent, undefined),
    accepted: input.decisions.accepted.length,
    left_out: input.decisions.rejected.length,
    has_tokens: input.hasTokens,
    cache: !input.noCache,
    prompt_overrides: input.promptOverrides.length,
    custom_generate_prompt: Boolean(input.generatePromptPath),
  };
  const summary = [
    `Agent: ${AGENT_LABELS[input.agent as AgentName] ?? input.agent} (${agentModelLabel(input.agent, input.agentModel)})`,
    `To generate: ${settings.accepted} accepted, ${settings.left_out} left out`,
    `Design tokens: ${settings.has_tokens ? 'used' : 'none'}`,
    `Cache: ${settings.cache ? 'on' : 'off'}`,
    `Prompt overrides: ${settings.prompt_overrides}`,
    `Custom generate prompt: ${settings.custom_generate_prompt ? 'yes' : 'no'}`,
  ];

  if (!result.ok) {
    summary.push(
      `Result: failed at ${result.step}: ${result.message}`,
      ...diagnosticLines(result),
      'What ran:',
      ...jobLines(rows),
    );
    return {
      summary,
      data: {
        ...settings,
        result: 'failed',
        failed_step: result.step,
        error: result.message,
        ...(result.componentDiagnostics?.length
          ? { failed_components: result.failedComponents, component_diagnostics: result.componentDiagnostics }
          : {}),
        jobs: jobData(rows),
      },
      status: 'error',
    };
  }

  const { generation } = result;
  if (generation.route === 'review') {
    summary.push(
      generation.generationIssues?.length ? 'Result: continued with generation warnings' : 'Result: done',
      `Generated: ${generation.generatedCount} of ${generation.acceptedCount} accepted`,
      `Token mapping: ${generation.mapTokensEligible ? 'ran' : 'not needed'}`,
      `Session: ${generation.sessionId}`,
      'What ran:',
      ...jobLines(rows),
    );
    return {
      summary,
      data: {
        ...settings,
        result: 'done',
        route: generation.route,
        session_id: generation.sessionId,
        generated: generation.generatedCount,
        ...(generation.generationIssues?.length ? { generation_issues: generation.generationIssues } : {}),
        map_tokens_eligible: generation.mapTokensEligible,
        jobs: jobData(rows),
      },
      status: 'success',
    };
  }

  summary.push(`Result: done (${generation.route})`, 'What ran:', ...jobLines(rows));
  return {
    summary,
    data: { ...settings, result: 'done', route: generation.route, jobs: jobData(rows) },
    status: 'success',
  };
}
