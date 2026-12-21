import { storeGenerationReviewDraft } from '../../../persistence/src/session/repositories/generation-review-drafts.js';
import { agentCallRecorder, type AgentCallScope } from '../../../persistence/src/session/repositories/agent-calls.js';
import type { AgentReplyStore } from '../../../persistence/src/agent-replies/agent-reply-store.js';
import { buildGenerationReviewDraft } from './build-generation-review-draft.js';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentName } from '../../../agents/types/agent-name.js';
import type { AgentInvoker, InvokeAgentOptions } from '../../../agents/types/invoker.js';
import { buildPrompt } from '../../../agents/prompts/build-prompt.js';
import { describeAgentFailure } from '../../../agents/helpers/metadata/describe-agent-failure.js';
import { invokeAgentWithOutput } from '../../../agents/services/invoke-agent-with-output.js';
import { runAgentCall } from '../../../agents/services/run-agent-call.js';
import { parseToolCalls } from '../../../agents/parsers/parse-tool-calls.js';
import {
  applyToolCalls,
  loadCDFComponents,
  loadComponentSourceRef,
  renameEmptySlots,
  type RawComponentWithId,
} from '../../../persistence/src/session/repositories/db.js';
import { summarizeForGenerateAgent } from '../../../steps/generation/src/controller/existing-entities/summarize-for-generate.js';
import type { ExistingContentfulEntities } from '../../../steps/generation/src/types/existing-entities.js';
import type {
  AgentAttemptSummary,
  ComponentDiagnostics,
  ContextProbe,
  GeneratedComponentResult,
  GenerateComponentsProgress,
} from '../types.js';
import type { SpaceInventory } from './write-space-inventory.js';
import { compactAndContinue, isContextOverflow, probeAgentContext } from './probe-agent-context.js';
import type { ComponentReferences } from '../../../persistence/src/session/repositories/component-links.js';
import { measureGeneratePrompt, summarizeAttempt } from './measure-generate-prompt.js';
import { recommendSpaceCandidates } from './recommend-space-candidates.js';
import { buildFailedComponentResult } from './build-failed-component-result.js';
import {
  GenerationPreflightError,
  validateGeneratedCDF,
  validateGenerationCalls,
} from './validate-generation-preflight.js';

const GENERATION_TOOLS = ['Read', 'Grep', 'Glob'] as const;
const GENERATION_ENV = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
  CLAUDE_CODE_DISABLE_POLICY_SKILLS: '1',
};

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
  existingContentfulEntities: ExistingContentfulEntities | null | undefined;
  spaceInventory: SpaceInventory | undefined;
  componentReferences: ComponentReferences;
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
    existingContentfulEntities,
    spaceInventory,
    componentReferences,
    replies,
    onProgress,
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
  effectiveSlots = effectiveSlots.map((slot) =>
    slot.allowedComponents
      ? { ...slot, allowedComponents: slot.allowedComponents.filter((name) => componentReferences.has(name)) }
      : slot,
  );

  const rawComponentsInline = JSON.stringify([
    {
      name: component.name,
      source: component.source,
      framework: component.framework,
      props: component.props,
      slots: effectiveSlots,
    },
  ]);
  const sourceRef = await loadComponentSourceRef(
    component.name,
    component.source,
    component.props.map((p) => p.name),
    component.props.map((p) => p.type),
  );
  const likelyMatch = existingContentfulEntities
    ? summarizeForGenerateAgent(existingContentfulEntities, component.name).likelyMatch
    : undefined;
  const existingComponentsInline = likelyMatch ? JSON.stringify({ likelyMatch }) : undefined;
  const componentAllowlistInline = JSON.stringify([...componentReferences.keys()].sort());
  const spaceCandidatesInline = existingContentfulEntities
    ? JSON.stringify(
        recommendSpaceCandidates({
          entities: existingContentfulEntities,
          componentName: component.name,
          props: component.props,
          sources: [sourceRef.content ?? '', ...(sourceRef.siblingFiles ?? []).map((file) => file.content)],
        }),
      )
    : undefined;
  const prompt = await buildPrompt({
    skill: 'components',
    mode: 'autonomous',
    rawComponentsInline,
    tokensInline,
    tokenMapInline,
    outDir: process.cwd(),
    componentName: component.name,
    componentSourceRefs: [sourceRef],
    skillPathOverride,
    skillContentOverride,
    existingComponentsInline,
    spaceInventoryIndexInline: spaceInventory?.indexInline,
    spaceCandidatesInline,
    componentAllowlistInline,
  });
  const promptSizes = measureGeneratePrompt({
    prompt,
    rawComponentsInline,
    props: component.props,
    slotCount: effectiveSlots.length,
    sourceRef,
    existingComponentsInline,
    spaceInventoryIndexInline: spaceInventory?.indexInline,
    spaceCandidatesInline,
    componentAllowlistInline,
    tokensInline,
    tokenMapInline,
    space: existingContentfulEntities
      ? { components: existingContentfulEntities.components.length, tokens: existingContentfulEntities.tokens.length }
      : null,
  });
  const attempts: AgentAttemptSummary[] = [];
  let contextProbe: ContextProbe | undefined;
  const diagnostics = (): ComponentDiagnostics => ({
    prompt: promptSizes,
    attempts: [...attempts],
    ...(contextProbe ? { context_probe: contextProbe } : {}),
  });
  const readableDirectories = spaceInventory ? [spaceInventory.directory] : undefined;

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
    invoke: async (attemptPrompt, attempt) => {
      onProgress?.({ kind: 'component:started', index, total, name: component.name, attempt, maxAttempts });
      const purpose = attempt > 1 ? `generate ${component.name} (attempt ${attempt})` : `generate ${component.name}`;
      const callOptions = {
        agent,
        model,
        purpose,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        tools: GENERATION_TOOLS,
        strictMcpConfig: true,
        env: GENERATION_ENV,
        ...(readableDirectories ? { readableDirectories } : {}),
      };
      let result = await call({ ...callOptions, prompt: attemptPrompt });
      attempts.push(summarizeAttempt(attempt, result));

      if (result.exitCode !== 0 && isContextOverflow(agent, result)) {
        contextProbe ??= await probeAgentContext(invoker, {
          agent,
          model,
          purpose: `context probe for ${component.name}`,
          tools: GENERATION_TOOLS,
          strictMcpConfig: true,
          env: GENERATION_ENV,
          ...(readableDirectories ? { readableDirectories } : {}),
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
        );
        if (calls.length === 0) throw new GenerationPreflightError(['No valid generation tool calls were produced.']);
        const applied = applyToolCalls(db, sessionId, component.component_id, component.name, calls, warnings, {
          componentReferences,
          validateBeforeCommit: () => {
            const [generated] = loadCDFComponents(db, sessionId, [component.component_id]);
            if (!generated) throw new Error(`Generated component "${component.name}" was not found.`);
            validateGeneratedCDF(generated);
          },
        });
        return { ok: true, value: applied };
      } catch (error) {
        if (!(error instanceof GenerationPreflightError)) throw error;
        return { ok: false, feedback: error.message };
      }
    },
    retryPrompt: (feedback) =>
      `${prompt}\n\n${feedback}\nRegenerate the complete component tool calls, correcting these errors. Use only properties and slots from the supplied extracted component and component names from the allowlist.`,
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
    const base = loadCDFComponents(db, sessionId, [component.component_id])[0]?.entry ?? {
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
