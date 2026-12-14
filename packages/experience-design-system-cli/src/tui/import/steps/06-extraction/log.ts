import type { AgentName } from '@contentful/experience-design-system-backend-pipeline';
import { AGENT_LABELS } from '@tui/settings/configuration/agents/agent-store.js';
import { scrubError } from '@tui/shared/debug-trail.js';
import { agentModelLabel, resolvedAgentModel } from '../../shared/agent-model-label.js';
import { jobData, jobLines } from '../../shared/job-log.js';
import type { RunningLine } from '../../shared/running-step/logic.js';
import type { TokensOnlyInput, TokensOnlyResult } from './run-tokens-only.js';
import type { ImportBreakdown } from './import-breakdown.js';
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

const n = (value: number): string => value.toLocaleString('en-US');
const plural = (count: number, word: string): string => `${n(count)} ${word}${count === 1 ? '' : 's'}`;
const MAX_BUCKETS = 10;

function buckets(counts: Record<string, number>): string {
  const sorted = Object.entries(counts).sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  const shown = sorted.slice(0, MAX_BUCKETS).map(([key, count]) => `${key} ${n(count)}`);
  const rest = sorted.length - MAX_BUCKETS;
  return [...shown, ...(rest > 0 ? [`${rest} more`] : [])].join(', ') || 'none';
}

/** How much went in and how it splits: files by extension, components and props by bucket, and the target space. */
function importedLines({ files, components, space }: ImportBreakdown): string[] {
  const extensions = Object.entries(files.by_extension)
    .sort(([a, x], [b, y]) => y.bytes - x.bytes || a.localeCompare(b))
    .map(([ext, bucket]) => `${ext} ${plural(bucket.files, 'file')}, ${n(bucket.bytes)} bytes`)
    .join('; ');
  return [
    `Imported: ${plural(components.count, 'component')} from ${plural(files.count, 'file')}, ${n(files.bytes)} bytes${files.unreadable ? ` (${n(files.unreadable)} unreadable)` : ''}`,
    `  - files by extension: ${extensions || 'none'}`,
    `  - components by framework: ${buckets(components.by_framework)}; source ${n(components.source_chars)} characters`,
    `  - ${plural(components.props, 'prop')} (at most ${n(components.max_props)} on one component), ${plural(components.slots, 'slot')}`,
    `  - props by category: ${buckets(components.props_by_category)}`,
    `  - props by type: ${buckets(components.props_by_type)}`,
    space
      ? `Target space: ${plural(space.components, 'component')}, ${plural(space.tokens, 'token')} (existing entities file ${n(space.file_bytes)} bytes); tokens by type: ${buckets(space.tokens_by_type)}`
      : 'Target space: not read',
  ];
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
  summary.push(
    'Result: done',
    `Session: ${extraction.sessionId}`,
    `Tokens: ${extraction.tokenCount}`,
    `Existing entities: ${extraction.existingEntitiesStatus}`,
    `Composition: ${extraction.compositionPhase}`,
    ...(imported ? importedLines(imported) : []),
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
