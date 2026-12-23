import { storeGenerationReviewDraft } from '../../../persistence/src/session/repositories/generation-review-drafts.js';
import { agentCallRecorder, type AgentCallScope } from '../../../persistence/src/session/repositories/agent-calls.js';
import type { AgentReplyStore } from '../../../persistence/src/agent-replies/agent-reply-store.js';
import { buildGenerationReviewDraft } from './build-generation-review-draft.js';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentName } from '../../../agents/types/agent-name.js';
import type { AgentInvoker, InvokeAgentOptions } from '../../../agents/types/invoker.js';
import { buildPrompt } from '../../../agents/prompts/build-prompt.js';
import { ISOLATED_AGENT_ENV } from '../../../agents/constants/isolated-agent-env.js';
import { describeAgentFailure } from '../../../agents/helpers/metadata/describe-agent-failure.js';
import { invokeAgentWithOutput } from '../../../agents/services/invoke-agent-with-output.js';
import { runAgentCall } from '../../../agents/services/run-agent-call.js';
import { parseToolCalls } from '../../../agents/parsers/parse-tool-calls.js';
import {
  applyToolCalls,
  loadCDFComponents,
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
import {
  ModelAttachError,
  type ComponentModels,
} from '../../../persistence/src/session/repositories/model-selections.js';
import type { SourceTypeGraphFiles } from '../../../persistence/src/session/repositories/source-type-graphs.js';
import { measureGeneratePrompt, summarizeAttempt } from './measure-generate-prompt.js';
import { buildFailedComponentResult } from './build-failed-component-result.js';
import {
  GenerationPreflightError,
  validateGeneratedCDF,
  validateGenerationCalls,
} from './validate-generation-preflight.js';

const DEFAULT_TIMEOUT_MS = Number(process.env['EDS_AGENT_TIMEOUT_MS'] ?? 5 * 60 * 1000);
const RETRY_BACKOFF_MS = Number(process.env['EDS_RETRY_BACKOFF_MS'] ?? 5_000);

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
  models?: ComponentModels;
  files?: SourceTypeGraphFiles;
  replies: AgentReplyStore | undefined;
  onProgress: ((event: GenerateComponentsProgress) => void) | undefined;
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
    models,
    files,
    replies,
    onProgress,
  } = options;
  const modelPlans = new Map([...(models?.plans ?? [])].map(([name, derived]) => [name, derived.plan]));
  const modelWarnings = (models?.warnings ?? []).map((warning) => `${component.name}: ${warning}`);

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
  const scope: AgentCallScope = { sessionId, agent: 'components', runtime: agent, model };
  const call = async (options: Omit<InvokeAgentOptions, 'onOutput'>) =>
    (await invokeAgentWithOutput(invoker, options, verbose)).result;
  const outcome = await runAgentCall({
    subjectId: component.component_id,
    prompt,
    maxAttempts,
    retryBackoffMs: RETRY_BACKOFF_MS,
    record: agentCallRecorder(db, scope),
    reuse: replies?.reuse(scope),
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
        env: { ...ISOLATED_AGENT_ENV, ...callEnv, EDS_GENERATION_STARTED_AT: startedAt },
      };
      let result = await call({ ...callOptions, prompt: attemptPrompt });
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
      return result;
    },
    parse: (stdout) => {
      const invalidCalls: string[] = [];
      const { calls, warnings } = parseToolCalls(stdout, (message) => invalidCalls.push(message));
      return { calls, warnings, invalidCalls };
    },
    validate: ({ calls, warnings, invalidCalls }) => {
      try {
        validateGenerationCalls(
          { props: component.props, slots: effectiveSlots },
          calls,
          componentReferences,
          invalidCalls,
          models?.plans,
        );
        if (calls.length === 0) throw new GenerationPreflightError(['No valid generation tool calls were produced.']);
        const applied = applyToolCalls(
          db,
          sessionId,
          component.component_id,
          component.name,
          calls,
          [...modelWarnings, ...warnings],
          {
            componentReferences,
            modelPlans,
            validateBeforeCommit: () => {
              let generated;
              try {
                [generated] = loadCDFComponents(db, sessionId, [component.component_id], files);
              } catch (error) {
                if (error instanceof ModelAttachError) throw new GenerationPreflightError([error.message]);
                throw error;
              }
              if (!generated) throw new Error(`Generated component "${component.name}" was not found.`);
              validateGeneratedCDF(generated);
            },
          },
        );
        return { ok: true, value: applied };
      } catch (error) {
        if (!(error instanceof GenerationPreflightError)) throw error;
        return { ok: false, feedback: error.message };
      }
    },
    retryPrompt: (feedback) =>
      `${prompt}\n\n${feedback}\nRegenerate the complete component tool calls, correcting these errors. Use only the properties and slots the component read returns and component names from the allowlist.`,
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

  if (outcome.status === 'timed-out') {
    const error = `timed out after ${DEFAULT_TIMEOUT_MS / 60000} minutes`;
    onProgress?.({ kind: 'component:failed', index, total, name: component.name, error });
    return { ...buildFailedComponentResult(component.name, error, renames.length), diagnostics: diagnostics() };
  }

  if (outcome.status === 'accepted') {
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
    };
  }

  if (outcome.status === 'rejected') {
    const base = loadCDFComponents(db, sessionId, [component.component_id], files)[0]?.entry ?? {
      $type: 'component' as const,
      $properties: {},
    };
    storeGenerationReviewDraft(db, sessionId, component.component_id, {
      entry: buildGenerationReviewDraft(outcome.last.result.stdout, base, component.props),
      error: outcome.feedback,
      agentOutput: outcome.last.result.stdout,
      allowedComponentNames: [...componentReferences.keys()],
    });
    onProgress?.({ kind: 'component:review-required', index, total, name: component.name, error: outcome.feedback });
    return {
      ...buildFailedComponentResult(component.name, outcome.feedback, renames.length),
      failureKind: 'preflight',
      reviewRequired: true,
      diagnostics: diagnostics(),
    };
  }

  const lastError = `${describeAgentFailure(outcome.last.result)} (initial task: ${outcome.last.prompt.length} characters)`;
  onProgress?.({ kind: 'component:failed', index, total, name: component.name, error: lastError });
  return { ...buildFailedComponentResult(component.name, lastError, renames.length), diagnostics: diagnostics() };
}
