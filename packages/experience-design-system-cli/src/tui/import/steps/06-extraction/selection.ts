import {
  acceptReply,
  agentCallRecorder,
  type AgentName,
  type AgentReplyStoreLocation,
  buildPrompt,
  createLocalCliAgentInvoker,
  invokeAgentWithOutput,
  getPipelineDbPath,
  ISOLATED_AGENT_ENV,
  loadComponentKeys,
  openAgentReplyStore,
  openPipelineDb,
  parseSelectToolCalls,
  runAgentCall,
  sessionReadCommand,
  sessionReadUsage,
} from '@contentful/experience-design-system-backend-pipeline';
import { findSkillPath } from './find-skill-path.js';
import type { SelectionStats } from './types.js';

const SELECT_SKILL_PATH = findSkillPath('select-components.md');

const SELECTION_READS = [
  'component',
  'signals',
  'tree',
  'files',
  'file',
  'read',
  'list',
  'source',
  'component_stories',
  'prop_evidence',
  'read_location',
  'find_symbol',
  'imports',
  'importers',
  'component_usages',
] as const;

const DEFAULT_TIMEOUT_MS = Number(process.env.EDS_AGENT_TIMEOUT_MS ?? 5 * 60 * 1000);

export interface SelectionOptions {
  sessionId: string;
  agent: AgentName;
  model?: string;
  promptText?: string;
  promptPath?: string;
  agentReplies?: AgentReplyStoreLocation;
}

/**
 * The selection agent run, as the legacy wizard ran it.
 *
 * Reads the extracted components from the session database, asks the agent about them, then writes accepted or rejected
 * to raw_components in one transaction. Throws on a timeout, a non-zero exit, or a database error.
 */
export async function runSelection(options: SelectionOptions): Promise<SelectionStats> {
  const db = openPipelineDb();
  try {
    return await selectAndStore(db, options);
  } finally {
    db.close();
  }
}

async function selectAndStore(
  db: ReturnType<typeof openPipelineDb>,
  options: SelectionOptions,
): Promise<SelectionStats> {
  const components = loadComponentKeys(db, options.sessionId);

  const stats: SelectionStats = {
    components: components.length,
    asked: 0,
    prompt_chars: 0,
    exit_code: null,
    stdout_chars: 0,
    stderr_chars: 0,
    tool_calls: 0,
    warnings: [],
  };
  if (components.length === 0) return stats;

  const invoker = createLocalCliAgentInvoker({});
  const readCommand = sessionReadCommand();
  const prompt = await buildPrompt({
    skill: 'select',
    mode: 'autonomous',
    componentKeysInline: JSON.stringify(components),
    readToolCommand: readCommand,
    readToolUsageInline: sessionReadUsage('READ', SELECTION_READS, false),
    outDir: process.cwd(),
    ...(options.promptText !== undefined
      ? { skillContentOverride: options.promptText }
      : { skillPathOverride: options.promptPath ?? SELECT_SKILL_PATH }),
  });
  const scope = {
    sessionId: options.sessionId,
    agent: 'select' as const,
    runtime: options.agent,
    model: options.model,
  };
  const replies = options.agentReplies && openAgentReplyStore(options.agentReplies);
  const outcome = await runAgentCall({
    subjectId: 'selection',
    prompt,
    maxAttempts: 1,
    record: agentCallRecorder(db, scope),
    reuse: replies?.reuse(scope),
    callEnv: { sessionId: options.sessionId, agent: scope.agent, dbPath: getPipelineDbPath() },
    invoke: async (attemptPrompt, _attempt, callEnv) =>
      (
        await invokeAgentWithOutput(
          invoker,
          {
            agent: options.agent,
            model: options.model,
            prompt: attemptPrompt,
            timeoutMs: DEFAULT_TIMEOUT_MS,
            env: { ...ISOLATED_AGENT_ENV, ...callEnv },
            readCommand,
            purpose: 'selection',
          },
          false,
        )
      ).result,
    parse: parseSelectToolCalls,
    validate: acceptReply,
  }).finally(() => replies?.close());
  const { result } = outcome.last;
  if (outcome.status === 'timed-out') throw new Error('selection agent timed out');
  if (outcome.status !== 'accepted') throw new Error(`selection agent exited with code ${result.exitCode}`);

  const parsed = outcome.value;
  for (const warning of parsed.warnings) process.stderr.write(`Warning: selection agent: ${warning}\n`);
  stats.asked = components.length;
  stats.prompt_chars = prompt.length;
  stats.exit_code = result.exitCode;
  stats.stdout_chars = result.stdout.length;
  stats.stderr_chars = result.stderr.length;
  stats.tool_calls = parsed.calls.length;
  stats.warnings = parsed.warnings.slice(0, 3).map((warning) => warning.slice(0, 160));
  const listed = new Set(components.map((component) => component.id));
  const unlisted = parsed.calls.filter((call) => !call.id || !listed.has(call.id)).length;
  if (unlisted) {
    const warning = `skipped ${unlisted} decision(s) without a listed component id`;
    process.stderr.write(`Warning: selection agent: ${warning}\n`);
    stats.warnings.push(warning);
  }
  const byId = new Map(parsed.calls.map((call) => [call.id, call]));

  try {
    db.exec('BEGIN');
    const update = db.prepare(
      `UPDATE raw_components SET status = ?, reject_reason = ? WHERE session_id = ? AND component_id = ?`,
    );
    for (const component of components) {
      const call = byId.get(component.id);
      if (!call) continue;
      const rejected = call.tool === 'reject_component';
      update.run(
        rejected ? 'rejected' : 'accepted',
        rejected ? (call.reason ?? null) : null,
        options.sessionId,
        component.id,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return stats;
}
