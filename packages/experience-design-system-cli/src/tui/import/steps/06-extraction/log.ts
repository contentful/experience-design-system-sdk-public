import type { AgentName, FetchAndPersistFailure } from '@contentful/experience-design-system-backend-pipeline';
import { AGENT_LABELS } from '@tui/settings/configuration/agents/agent-store.js';
import { scrubError } from '@tui/shared/debug-trail.js';
import { agentModelLabel, resolvedAgentModel } from '../../shared/agent-model-label.js';
import { jobData, jobLines } from '../../shared/job-log.js';
import type { RunningLine } from '../../shared/running-step/logic.js';
import type { TokensOnlyInput, TokensOnlyResult } from './run-tokens-only.js';
import type { ExtractionInput, ExtractionResult, SelectionStats } from './types.js';

// What the debug log says about the Extraction: which agent ran and with what, what each job did and how long it took, and
// where it stopped if it failed. The credentials are not repeated here, since the Credentials log has them; the token is
// only used to scrub a failure message, because the agent and the API can echo what they were sent.

const agentLine = (agent: string, model: string | undefined): string =>
  `${AGENT_LABELS[agent as AgentName] ?? agent} (${agentModelLabel(agent, model)})`;

/**
 * What the selection agent was asked and gave back. A run that asked about components and got no tool calls says so
 * here, which is what tells a selection that decided nothing apart from one that worked.
 */
function selectionLines(stats: SelectionStats): string[] {
  const outcome =
    stats.asked === 0
      ? 'every component already had a decision, so the agent was not asked'
      : `exit ${stats.exit_code}, ${stats.tool_calls} tool call${stats.tool_calls === 1 ? '' : 's'} read from ${stats.stdout_chars.toLocaleString('en-US')} characters of output${stats.tool_calls === 0 ? ' (no decisions)' : ''}`;
  return [
    `Selection: asked about ${stats.asked} of ${stats.components} components (${stats.cached} already decided); prompt ${stats.prompt_chars.toLocaleString('en-US')} characters; ${outcome}`,
    ...stats.warnings.map((warning) => `  - could not read: ${warning}`),
  ];
}

const ENTITIES_STAGE_LABELS: Record<FetchAndPersistFailure['stage'], string> = {
  client: 'Creating the API client',
  components: 'Fetching components',
  'design tokens': 'Fetching design tokens',
  write: 'Writing .existing-entities.json',
};

function entitiesFailureLines(failure: FetchAndPersistFailure, scrub: (text: string) => string): string[] {
  const answer =
    failure.status !== undefined
      ? `${`${failure.status} ${failure.statusText ?? ''}`.trim()}${failure.errorName ? ` (${failure.errorName})` : ''}${failure.apiMessage ? `: ${scrub(failure.apiMessage)}` : ''}`
      : `${scrub(failure.error)}${failure.code && !failure.error.includes(failure.code) ? ` (${failure.code})` : ''}`;
  const request = [
    [failure.method, failure.path].filter(Boolean).join(' '),
    failure.requestId ? `request id ${failure.requestId}` : '',
  ].filter(Boolean);
  return [
    `  ${ENTITIES_STAGE_LABELS[failure.stage]} failed after ${(failure.durationMs / 1000).toFixed(1)}s: ${answer}`,
    ...(request.length > 0 ? [`  Request: ${request.join(' · ')}`] : []),
  ];
}

function entitiesFailureData(
  failure: FetchAndPersistFailure,
  scrub: (text: string) => string,
): Record<string, unknown> {
  return {
    stage: failure.stage,
    duration_ms: failure.durationMs,
    error: scrub(failure.error),
    ...(failure.status !== undefined ? { status: failure.status } : {}),
    ...(failure.statusText ? { status_text: failure.statusText } : {}),
    ...(failure.errorName ? { error_name: failure.errorName } : {}),
    ...(failure.apiMessage ? { api_message: scrub(failure.apiMessage) } : {}),
    ...(failure.requestId ? { request_id: failure.requestId } : {}),
    ...(failure.method ? { method: failure.method } : {}),
    ...(failure.path ? { path: scrub(failure.path) } : {}),
    ...(failure.code ? { code: failure.code } : {}),
  };
}

/** The log's two sections: `summary` for a person, `data` for AI, both carrying the same facts. */
export function extractionLog({
  input,
  result,
  rows,
}: {
  input: ExtractionInput;
  result: ExtractionResult;
  /** The rows the screen showed, with how long each one took. */
  rows: readonly RunningLine[];
}): { summary: string[]; data: Record<string, unknown>; status: 'success' | 'error' } {
  const lookup = input.credentials !== null;
  const settings = {
    agent: input.agent,
    agent_model: input.agentModel ?? '',
    resolved_model: input.agentModel || resolvedAgentModel(input.agent, undefined),
    files_to_scan: input.filePaths.length,
    has_token_file: input.rawTokensPath !== '',
    existing_components_lookup: lookup,
    cache: !input.noCache,
    prompt_overrides: input.promptOverrides.length,
  };
  const summary = [
    `Agent: ${agentLine(input.agent, input.agentModel)}`,
    `Files to scan: ${settings.files_to_scan}`,
    `Token file: ${settings.has_token_file ? 'yes' : 'none'}`,
    `Existing components lookup: ${lookup ? 'on' : 'off (credentials skipped)'}`,
    `Cache: ${settings.cache ? 'on' : 'off'}`,
    `Prompt overrides: ${settings.prompt_overrides}`,
  ];

  if (!result.ok) {
    const error = scrubError(result.message, [input.credentials?.cmaToken ?? '']);
    summary.push(`Result: failed at ${result.step}: ${error}`, 'What ran:', ...jobLines(rows));
    return {
      summary,
      data: { ...settings, result: 'failed', failed_step: result.step, error, jobs: jobData(rows) },
      status: 'error',
    };
  }

  const { extraction } = result;
  const selection = result.diagnostics?.selection;
  const imported = result.diagnostics?.imported;
  const entitiesFailure = result.diagnostics?.existingEntities;
  const scrub = (text: string): string => scrubError(text, [input.credentials?.cmaToken ?? '']);
  summary.push(
    'Result: done',
    `Session: ${extraction.sessionId}`,
    `Tokens: ${extraction.tokenCount}`,
    `Existing entities: ${extraction.existingEntitiesStatus}`,
    ...(entitiesFailure ? entitiesFailureLines(entitiesFailure, scrub) : []),
    `Composition: ${extraction.compositionPhase}`,
    ...(selection ? selectionLines(selection) : []),
    'What ran:',
    ...jobLines(rows),
  );
  return {
    summary,
    data: {
      ...settings,
      result: 'done',
      session_id: extraction.sessionId,
      token_count: extraction.tokenCount,
      existing_entities_status: extraction.existingEntitiesStatus,
      ...(entitiesFailure ? { existing_entities_failure: entitiesFailureData(entitiesFailure, scrub) } : {}),
      composition_phase: extraction.compositionPhase,
      ...(imported ? { imported } : {}),
      ...(selection ? { selection } : {}),
      jobs: jobData(rows),
    },
    status: 'success',
  };
}

/** The same for an import that only generates tokens, which has one job and no scan. */
export function tokensOnlyLog({ input, result }: { input: TokensOnlyInput; result: TokensOnlyResult }): {
  summary: string[];
  data: Record<string, unknown>;
  status: 'success' | 'error';
} {
  const settings = {
    agent: input.agent,
    agent_model: input.agentModel ?? '',
    cache: !input.noCache,
    prompt_overrides: input.promptOverrides.length,
  };
  const summary = [
    `Agent: ${agentLine(input.agent, input.agentModel)}`,
    `Cache: ${settings.cache ? 'on' : 'off'}`,
    `Prompt overrides: ${settings.prompt_overrides}`,
  ];

  if (!result.ok) {
    summary.push(`Result: failed at ${result.step}: ${result.message}`);
    return {
      summary,
      data: { ...settings, result: 'failed', failed_step: result.step, error: result.message },
      status: 'error',
    };
  }

  summary.push('Result: done', `Tokens: ${result.tokenCount}`);
  return {
    summary,
    data: { ...settings, result: 'done', token_count: result.tokenCount, token_session_id: result.tokenSessionId },
    status: 'success',
  };
}
