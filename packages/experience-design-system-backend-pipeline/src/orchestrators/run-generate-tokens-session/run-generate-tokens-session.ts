import { readFile } from 'node:fs/promises';
import { basename, resolve as pathResolve } from 'node:path';
import { buildPrompt } from '../../agents/prompts/build-prompt.js';
import { ISOLATED_AGENT_ENV } from '../../agents/constants/isolated-agent-env.js';
import { createLocalCliAgentInvoker } from '../../agents/invoker/create-local-cli-agent-invoker.js';
import { invokeAgentWithOutput } from '../../agents/services/invoke-agent-with-output.js';
import { runAgentCall } from '../../agents/services/run-agent-call.js';
import { parseTokenToolCalls } from '../../agents/parsers/parse-token-tool-calls.js';
import { agentCallRecorder, type AgentCallScope } from '../../persistence/src/session/repositories/agent-calls.js';
import { openAgentReplyStore, type AgentReplyStore } from '../../persistence/src/agent-replies/agent-reply-store.js';
import {
  applyTokenToolCalls,
  getOrCreateSession,
  openPipelineDb,
} from '../../persistence/src/session/repositories/db.js';
import { parsePromptOverrides } from '../../agents/helpers/prompt-overrides/parse-prompt-overrides.js';
import { resolvePromptOverride } from '../../agents/helpers/prompt-overrides/resolve-prompt-override.js';
import { writeTokensFile } from './helpers/write-tokens-file.js';
import { bindAnalyticsSessionId } from '../../analytics/index.js';
import type { RunGenerateTokensSessionRequest, RunGenerateTokensSessionResponse } from './types.js';

export type {
  GenerateTokensProgress,
  RunGenerateTokensSessionRequest,
  RunGenerateTokensSessionResponse,
} from './types.js';

const DEFAULT_TIMEOUT_MS = Number(process.env.EDS_AGENT_TIMEOUT_MS ?? 5 * 60 * 1000);
// Legacy __generate tokens uses a 5x timeout for the tokens skill vs the components skill.
const TOKENS_TIMEOUT_MS = DEFAULT_TIMEOUT_MS * 5;

/**
 * Generate DTCG tokens in-process against a pipeline session.
 *
 * Mirrors the legacy `__generate tokens` + `print tokens` subprocess pair:
 *   - mint a token session (`command: 'analyze generate-tokens'`)
 *   - read the raw tokens file inline
 *   - build prompt → invoke agent → parse tool calls → applyTokenToolCalls
 *   - rebuild DTCG tree from stored tokens → write `<outDir>/tokens.json`
 *
 * The caller (legacy __generate tokens / print tokens wrapper, or v2 TUI step 06)
 * owns:
 *   - CLI flag parsing + input validation
 *   - Analytics session binding + event emission (via onSessionCreated callback)
 *   - Final summary + exit codes
 */
export async function runGenerateTokensSession(
  request: RunGenerateTokensSessionRequest,
): Promise<RunGenerateTokensSessionResponse> {
  const {
    rawTokensPath,
    outDir,
    agent,
    agentModel,
    promptOverrides,
    skillPath,
    bedrock = false,
    agentReplies,
    onProgress,
    onSessionCreated,
  } = request;

  // Fail-fast on bad prompt-override syntax before DB writes or agent calls.
  const { overrides: overridesMap, errors: promptErrors } = parsePromptOverrides(promptOverrides);
  if (promptErrors.length > 0) throw new Error(`Prompt override error(s): ${promptErrors.join('; ')}`);
  const tokensOverride = overridesMap.get('tokens');
  const skillContentOverride = tokensOverride ? await resolvePromptOverride(tokensOverride) : undefined;

  const rawTokensInline = await readFile(pathResolve(rawTokensPath), 'utf8');

  const db = openPipelineDb();
  let replies: AgentReplyStore | undefined;
  try {
    replies = agentReplies && openAgentReplyStore(agentReplies);
    const { sessionId: tokenSessionId } = getOrCreateSession(db, undefined, undefined, {
      command: 'generate tokens',
      inputPath: pathResolve(rawTokensPath),
      outDir,
    });
    await onSessionCreated?.(tokenSessionId);

    await bindAnalyticsSessionId(tokenSessionId);

    const warnings: string[] = [];

    onProgress?.({ kind: 'resolving' });

    onProgress?.({ kind: `agent:${agent}` });

    const prompt = await buildPrompt({
      skill: 'tokens',
      mode: 'autonomous',
      rawTokensInline,
      rawTokensFilename: basename(pathResolve(rawTokensPath)),
      outDir: process.cwd(),
      ...(skillContentOverride ? { skillContentOverride } : skillPath ? { skillPathOverride: skillPath } : {}),
    });

    const invoker = createLocalCliAgentInvoker({});
    const scope: AgentCallScope = {
      sessionId: tokenSessionId,
      agent: 'tokens',
      runtime: agent,
      model: agentModel,
      bedrock,
    };
    const outcome = await runAgentCall({
      subjectId: 'tokens',
      prompt,
      maxAttempts: 1,
      record: agentCallRecorder(db, scope),
      reuse: replies?.reuse(scope),
      invoke: async (attemptPrompt) =>
        (
          await invokeAgentWithOutput(
            invoker,
            {
              agent,
              model: agentModel,
              prompt: attemptPrompt,
              timeoutMs: TOKENS_TIMEOUT_MS,
              bedrock,
              env: ISOLATED_AGENT_ENV,
              purpose: 'token definitions',
            },
            false,
          )
        ).result,
      parse: parseTokenToolCalls,
      validate: (parsed) =>
        parsed.calls.some((c) => c.tool === 'set_token')
          ? { ok: true, value: parsed }
          : { ok: false, feedback: 'token agent produced no set_token calls.' },
    });
    const { result } = outcome.last;
    if (outcome.status === 'timed-out')
      throw new Error(`token agent did not complete within ${TOKENS_TIMEOUT_MS / 60000} minutes`);
    if (outcome.status === 'failed') {
      if (result.stderr) process.stderr.write(result.stderr);
      throw new Error(`token agent exited with code ${result.exitCode}`);
    }
    if (outcome.status === 'rejected') throw new Error(`${outcome.feedback}\n\nAgent output:\n${result.stdout}`);

    const { calls, warnings: parseWarnings } = outcome.value;
    for (const w of parseWarnings) warnings.push(w);

    applyTokenToolCalls(db, tokenSessionId, calls, []);

    const { tokensPath, tokenCount } = await writeTokensFile(db, tokenSessionId, outDir, onProgress);
    onProgress?.({ kind: 'done' });

    return { tokenSessionId, tokensPath, tokenCount, warnings };
  } finally {
    replies?.close();
    db.close();
  }
}
