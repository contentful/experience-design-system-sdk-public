import { agentCallRecorder, type AgentCallScope } from '../../../persistence/src/session/repositories/agent-calls.js';
import type { AgentReplyStore } from '../../../persistence/src/agent-replies/agent-reply-store.js';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentName } from '../../../agents/types/agent-name.js';
import type { AgentInvoker, InvokeAgentOptions } from '../../../agents/types/invoker.js';
import type { AgentConversation } from '../../../agents/types/agent-run.js';
import { buildPrompt } from '../../../agents/prompts/build-prompt.js';
import { ISOLATED_AGENT_ENV } from '../../../agents/constants/isolated-agent-env.js';
import { describeAgentFailure } from '../../../agents/helpers/metadata/describe-agent-failure.js';
import { invokeAgentWithOutput } from '../../../agents/services/invoke-agent-with-output.js';
import { agentCallId, runAgentCall, type AgentCallReply } from '../../../agents/services/run-agent-call.js';
import {
  renameEmptySlots,
  type ComponentKey,
  type RawComponentWithId,
} from '../../../persistence/src/session/repositories/db.js';
import type {
  AgentAttemptSummary,
  ComponentDiagnostics,
  ContextProbe,
  GeneratedComponentResult,
  GenerateComponentsProgress,
} from '../types.js';
import { compactAndContinue, isContextOverflow, probeAgentContext } from './probe-agent-context.js';
import type { ComponentReferences } from '../../../persistence/src/session/repositories/component-links.js';
import { measureGeneratePrompt, summarizeAttempt } from './measure-generate-prompt.js';
import { buildFailedComponentResult } from './build-failed-component-result.js';
import {
  applyGenerationReply,
  holdGenerationReply,
  parseGenerationReply,
  parseGenerationWait,
} from './apply-generation-reply.js';
import type { WaitTurn } from './run-generation-pool.js';
import { componentFindings } from '../../../source-evidence/indexed-evidence/session-reader.js';

const DEFAULT_TIMEOUT_MS = Number(process.env['EDS_AGENT_TIMEOUT_MS'] ?? 5 * 60 * 1000);
const RETRY_BACKOFF_MS = Number(process.env['EDS_RETRY_BACKOFF_MS'] ?? 5_000);
const MAX_SUSPENSIONS = 2;
const RESUMABLE_AGENTS: ReadonlySet<AgentName> = new Set(['claude']);

export const resumeMessage = (answer: unknown): string =>
  `${JSON.stringify(answer)}\nContinue and reply with the complete tool calls.`;

export interface GenerationFollowUp {
  message: string;
  conversation: AgentConversation | undefined;
}

export interface RunOneGenerateComponentOptions {
  db: DatabaseSync;
  sessionId: string;
  invoker: AgentInvoker;
  agent: AgentName;
  model: string | undefined;
  tokensInline: string | undefined;
  tokenMapInline: string | undefined;
  verbose: boolean;
  skillPathOverride: string | undefined;
  skillContentOverride: string | undefined;
  space: { components: number; tokens: number } | null;
  readCommand: string;
  readUsage: string;
  dbPath: string;
  startedAt: string;
  componentKey: ComponentKey;
  componentReferences: ComponentReferences;
  replies: AgentReplyStore | undefined;
  onProgress: ((event: GenerateComponentsProgress) => void) | undefined;
  waitFor: (childId: string) => WaitTurn;
  followUp?: GenerationFollowUp;
}

export async function runOneGenerateComponent(
  options: RunOneGenerateComponentOptions,
  component: RawComponentWithId,
  index: number,
  total: number,
): Promise<GeneratedComponentResult> {
  const {
    db,
    sessionId,
    invoker,
    agent,
    model,
    tokensInline,
    tokenMapInline,
    verbose,
    skillPathOverride,
    skillContentOverride,
    space,
    readCommand,
    readUsage,
    dbPath,
    startedAt,
    componentKey,
    componentReferences,
    replies,
    onProgress,
    waitFor,
    followUp,
  } = options;

  const { renames } = renameEmptySlots(db, sessionId, component.component_id, component.name, component.slots.length);
  let effectiveSlots = component.slots;
  if (renames.length > 0) {
    const renameMap = new Map(renames.map((r) => [r.oldName, r.newName]));
    effectiveSlots = component.slots.map((s) => (renameMap.has(s.name) ? { ...s, name: renameMap.get(s.name)! } : s));
    for (const rename of renames) {
      onProgress?.({
        kind: 'component:slot-renamed',
        componentName: component.name,
        oldName: rename.oldName,
        newName: rename.newName,
      });
    }
  }

  const componentKeysInline = JSON.stringify([componentKey]);
  const componentAllowlistInline = JSON.stringify([...componentReferences.keys()].sort());
  const prompt = await buildPrompt({
    skill: 'components',
    mode: 'autonomous',
    tokensInline,
    tokenMapInline,
    outDir: process.cwd(),
    componentName: componentKey.key,
    skillPathOverride,
    skillContentOverride,
    componentKeysInline,
    readToolCommand: readCommand,
    readToolUsageInline: readUsage,
    componentAllowlistInline,
    ...(space ? { space } : {}),
  });
  const promptSizes = measureGeneratePrompt({
    prompt,
    componentKeysInline,
    readToolUsageInline: readUsage,
    props: component.props,
    slotCount: effectiveSlots.length,
    componentAllowlistInline,
    tokensInline,
    tokenMapInline,
    space,
  });
  const attempts: AgentAttemptSummary[] = [];
  let contextProbe: ContextProbe | undefined;
  const diagnostics = (): ComponentDiagnostics => ({
    prompt: promptSizes,
    attempts: [...attempts],
    ...(contextProbe ? { context_probe: contextProbe } : {}),
  });
  const maxAttempts = 2;
  const target = {
    componentId: component.component_id,
    name: component.name,
    props: component.props,
    slots: effectiveSlots,
  };
  const scope: AgentCallScope = { sessionId, agent: 'components', runtime: agent, model };
  const call = async (options: Omit<InvokeAgentOptions, 'onOutput'>) =>
    (await invokeAgentWithOutput(invoker, options, verbose)).result;
  const waits = RESUMABLE_AGENTS.has(agent);
  let suspensions = 0;
  const waitEnv = (): Record<string, string> =>
    waits && suspensions < MAX_SUSPENSIONS ? { EDS_GENERATION_WAIT: '1' } : {};
  const answerWait = async (childId: string): Promise<unknown> => {
    const turn: WaitTurn = suspensions < MAX_SUSPENSIONS ? waitFor(childId) : { state: 'settled' };
    const waiting = { kind: 'component:waiting' as const, index, total, name: component.name, childId };
    if (turn.state === 'cycle') {
      onProgress?.({ ...waiting, state: 'cycle' });
      return { id: childId, pending: false, reason: 'cycle' };
    }
    if (turn.state === 'suspended') {
      suspensions++;
      onProgress?.({ ...waiting, state: 'suspended' });
      await turn.resumed;
      onProgress?.({ ...waiting, state: 'resumed' });
    } else if (suspensions >= MAX_SUSPENSIONS) onProgress?.({ ...waiting, state: 'limit' });
    try {
      return (
        componentFindings(db, sessionId, childId, { since: startedAt, waits: false }) ?? {
          id: childId,
          findings: false,
        }
      );
    } catch (error) {
      return { id: childId, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const recordCall = agentCallRecorder(db, scope);
  const followUpCalls: AgentCallReply[] = [];
  const callPrompt = followUp ? `${prompt}\n\n${followUp.message}` : prompt;
  const outcome = await runAgentCall({
    subjectId: component.component_id,
    prompt: callPrompt,
    maxAttempts,
    retryBackoffMs: RETRY_BACKOFF_MS,
    record: followUp ? (reply) => void followUpCalls.push(reply) : recordCall,
    reuse: followUp ? undefined : replies?.reuse(scope),
    callEnv: { sessionId, agent: 'components', dbPath },
    invoke: async (attemptPrompt, attempt, callEnv) => {
      onProgress?.({ kind: 'component:started', index, total, name: component.name, attempt, maxAttempts });
      const purpose = attempt > 1 ? `generate ${component.name} (attempt ${attempt})` : `generate ${component.name}`;
      const callOptions = {
        agent,
        model,
        purpose,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        readCommand,
        strictMcpConfig: true,
        env: {
          ...ISOLATED_AGENT_ENV,
          ...callEnv,
          EDS_GENERATION_STARTED_AT: startedAt,
          EDS_GENERATION_REFERENCE_IDS: JSON.stringify([...new Set([...componentReferences.values()].flat())]),
        },
      };
      const withWaits = () => ({ ...callOptions, env: { ...callOptions.env, ...waitEnv() } });
      let result =
        followUp?.conversation && attempt === 1
          ? await call({
              ...withWaits(),
              conversation: followUp.conversation,
              prompt: followUp.message,
              purpose: `recheck ${component.name}`,
            })
          : await call({ ...withWaits(), prompt: attemptPrompt });
      attempts.push(summarizeAttempt(attempt, result));

      if (result.exitCode !== 0 && isContextOverflow(agent, result)) {
        contextProbe ??= await probeAgentContext(invoker, {
          agent,
          model,
          purpose: `context probe for ${component.name}`,
          readCommand,
          strictMcpConfig: true,
          env: { ...ISOLATED_AGENT_ENV, ...callEnv },
        });
        if (result.conversation) {
          const continued = await compactAndContinue(call, {
            ...callOptions,
            conversation: result.conversation,
            subject: component.name,
          });
          attempts.push(summarizeAttempt(attempt, continued));
          const { trace: _continuationOnly, ...untraced } = continued;
          result = untraced;
        }
      }
      for (let answered = 0; waits && answered <= MAX_SUSPENSIONS; answered++) {
        const childId = result.exitCode === 0 && result.conversation ? parseGenerationWait(result.stdout) : undefined;
        if (!childId) break;
        const answer = await answerWait(childId);
        const resumed = await call({
          ...withWaits(),
          conversation: result.conversation!,
          prompt: resumeMessage(answer),
          purpose: attempt > 1 ? `resume ${component.name} (attempt ${attempt})` : `resume ${component.name}`,
        });
        attempts.push(summarizeAttempt(attempt, resumed));
        const { trace: _resumeOnly, ...untraced } = resumed;
        result = untraced;
      }
      return result;
    },
    parse: parseGenerationReply,
    validate: (reply) => applyGenerationReply(db, sessionId, target, reply, componentReferences),
    retryPrompt: (feedback) =>
      `${callPrompt}\n\n${feedback}\nRegenerate the complete component tool calls, correcting these errors. Use only the properties and slots the component read returns and component names from the allowlist.`,
    onRejected: (feedback, attempt) =>
      onProgress?.({
        kind: 'component:preflight-failed',
        index,
        total,
        name: component.name,
        attempt,
        maxAttempts,
        error: feedback,
      }),
  });

  if (outcome.status === 'accepted') {
    followUpCalls.forEach(recordCall);
    const applied = outcome.value;
    onProgress?.({
      kind: 'component:completed',
      index,
      total,
      name: component.name,
      classified: applied.classified,
      excluded: applied.excluded,
      slots: applied.slots,
      warnings: applied.warnings,
      reused: outcome.reused,
    });
    return {
      componentName: component.name,
      classified: applied.classified,
      excluded: applied.excluded,
      slots: applied.slots,
      warnings: applied.warnings,
      failed: false,
      renamedSlotsCount: renames.length,
      diagnostics: diagnostics(),
      ...(outcome.last.result.conversation ? { conversation: outcome.last.result.conversation } : {}),
    };
  }

  const reason =
    outcome.status === 'rejected'
      ? outcome.feedback
      : outcome.status === 'timed-out'
        ? `timed out after ${DEFAULT_TIMEOUT_MS / 60000} minutes`
        : `${describeAgentFailure(outcome.last.result)} (initial task: ${outcome.last.prompt.length} characters)`;
  if (followUp)
    return { ...buildFailedComponentResult(component.name, reason, renames.length), diagnostics: diagnostics() };
  holdGenerationReply(db, sessionId, target, outcome.status === 'rejected' ? outcome.last.result.stdout : undefined, {
    reason,
    callId: agentCallId(scope.agent, component.component_id, outcome.last.attempt),
  });
  onProgress?.({ kind: 'component:review-required', index, total, name: component.name, error: reason });
  return {
    ...buildFailedComponentResult(component.name, reason, renames.length),
    ...(outcome.status === 'rejected' ? { failureKind: 'preflight' as const } : {}),
    reviewRequired: true,
    diagnostics: diagnostics(),
  };
}
