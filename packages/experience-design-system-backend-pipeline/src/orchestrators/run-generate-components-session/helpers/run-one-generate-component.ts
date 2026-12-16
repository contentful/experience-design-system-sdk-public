import { storeGenerationReviewDraft } from '../../../persistence/src/session/repositories/generation-review-drafts.js';
import { buildGenerationReviewDraft } from './build-generation-review-draft.js';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentName } from '../../../agents/types/agent-name.js';
import type { AgentInvoker, InvokeAgentOptions } from '../../../agents/types/invoker.js';
import { buildPrompt } from '../../../agents/prompts/build-prompt.js';
import { describeAgentFailure } from '../../../agents/helpers/metadata/describe-agent-failure.js';
import { invokeAgentWithOutput } from '../../../agents/services/invoke-agent-with-output.js';
import { parseToolCalls } from '../../../agents/parsers/parse-tool-calls.js';
import {
  applyToolCalls,
  computeComponentInputHash,
  copyComponentFromCache,
  loadCDFComponents,
  loadComponentSourceRef,
  renameEmptySlots,
  storeCache,
  type RawComponentWithId,
} from '../../../persistence/src/session/repositories/db.js';
import { normalizeComponentForCache } from '../../../steps/generation/src/helpers/components/normalize-component-for-cache.js';
import { resolveComponentCache } from '../../../steps/generation/src/helpers/components/resolve-component-cache.js';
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
import { measureGeneratePrompt, summarizeAttempt } from './measure-generate-prompt.js';
import { recommendSpaceCandidates } from './recommend-space-candidates.js';
import { buildCachedComponentResult } from './build-cached-component-result.js';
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
  noCache: boolean;
  skillPathOverride: string | undefined;
  skillContentOverride: string | undefined;
  promptHash: string;
  existingContentfulEntities: ExistingContentfulEntities | null | undefined;
  spaceInventory: SpaceInventory | undefined;
  precomputedCachedNames: ReadonlySet<string>;
  allowedComponentNames: ReadonlySet<string>;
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
    noCache,
    skillPathOverride,
    skillContentOverride,
    promptHash,
    existingContentfulEntities,
    spaceInventory,
    precomputedCachedNames,
    allowedComponentNames,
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
      ? { ...slot, allowedComponents: slot.allowedComponents.filter((name) => allowedComponentNames.has(name)) }
      : slot,
  );
  const cacheComponent = normalizeComponentForCache(component);

  if (!noCache && precomputedCachedNames.has(component.name)) {
    onProgress?.({ kind: 'component:cached', index, total, name: component.name, pinned: false });
    return buildCachedComponentResult(component.name);
  }

  if (!noCache) {
    const resolution = resolveComponentCache(db, component, promptHash, allowedComponentNames);
    if (resolution && !resolution.humanEdited) {
      copyComponentFromCache(db, resolution.entry.sourceSessionId, sessionId, component.component_id, true, {
        allowedComponentNames,
      });
      storeCache(
        db,
        computeComponentInputHash(cacheComponent),
        'component',
        component.component_id,
        resolution.entry.sourceSessionId,
        resolution.entry.humanEdited,
        promptHash,
      );
      onProgress?.({ kind: 'component:cached', index, total, name: component.name, pinned: false });
      return buildCachedComponentResult(component.name);
    }
    if (resolution?.humanEdited) {
      copyComponentFromCache(db, resolution.entry.sourceSessionId, sessionId, component.component_id, true, {
        allowedComponentNames,
      });
      onProgress?.({ kind: 'component:cached', index, total, name: component.name, pinned: true });
      return buildCachedComponentResult(component.name, [
        `${component.name}: source changed but human edits preserved`,
      ]);
    }
  }

  const rawComponentsInline = JSON.stringify(
    [
      {
        name: component.name,
        source: component.source,
        framework: component.framework,
        props: component.props,
        slots: effectiveSlots,
      },
    ],
    null,
    2,
  );
  const sourceRef = await loadComponentSourceRef(
    component.name,
    component.sourcePath ?? component.source,
    component.props.map((p) => p.name),
    component.props.map((p) => p.type),
  );
  const likelyMatch = existingContentfulEntities
    ? summarizeForGenerateAgent(existingContentfulEntities, component.name).likelyMatch
    : undefined;
  const existingComponentsInline = likelyMatch ? JSON.stringify({ likelyMatch }) : undefined;
  const componentAllowlistInline = JSON.stringify([...allowedComponentNames].sort());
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
  let lastError = '';
  let attemptPrompt = prompt;
  let retryBackoffMs = RETRY_BACKOFF_MS;
  let failureKind: 'preflight' | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1 && retryBackoffMs > 0) await new Promise((res) => setTimeout(res, retryBackoffMs));
    retryBackoffMs = RETRY_BACKOFF_MS;
    failureKind = undefined;
    onProgress?.({ kind: 'component:started', index, total, name: component.name, attempt, maxAttempts });
    const call = async (options: Omit<InvokeAgentOptions, 'onOutput'>) =>
      (await invokeAgentWithOutput(invoker, options, verbose)).result;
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
        result = await compactAndContinue(call, {
          ...callOptions,
          conversation: result.conversation,
          subject: component.name,
        });
        attempts.push(summarizeAttempt(attempt, result));
      }
    }

    if (result.timedOut) {
      const error = `timed out after ${DEFAULT_TIMEOUT_MS / 60000} minutes`;
      onProgress?.({ kind: 'component:failed', index, total, name: component.name, error });
      return { ...buildFailedComponentResult(component.name, error, renames.length), diagnostics: diagnostics() };
    }

    if (result.exitCode !== 0) {
      lastError = `${describeAgentFailure(result)} (initial task: ${attemptPrompt.length} characters)`;
      continue;
    }

    const invalidCalls: string[] = [];
    const { calls, warnings } = parseToolCalls(result.stdout, (message) => invalidCalls.push(message));
    let applied: ReturnType<typeof applyToolCalls>;
    try {
      validateGenerationCalls(
        { props: component.props, slots: effectiveSlots },
        calls,
        allowedComponentNames,
        invalidCalls,
      );
      if (calls.length === 0) throw new GenerationPreflightError(['No valid generation tool calls were produced.']);
      applied = applyToolCalls(db, sessionId, component.component_id, component.name, calls, warnings, {
        allowedComponentNames,
        validateBeforeCommit: () => {
          const generated = loadCDFComponents(db, sessionId).find((entry) => entry.key === component.name);
          if (!generated) throw new Error(`Generated component "${component.name}" was not found.`);
          validateGeneratedCDF(generated);
        },
      });
    } catch (error) {
      if (!(error instanceof GenerationPreflightError)) throw error;
      lastError = error.message;
      failureKind = 'preflight';
      retryBackoffMs = 0;
      attemptPrompt = `${prompt}\n\n${lastError}\nRegenerate the complete component tool calls, correcting these errors. Use only properties and slots from the supplied extracted component and component names from the allowlist.`;
      onProgress?.({
        kind: 'component:preflight-failed',
        index,
        total,
        name: component.name,
        attempt,
        maxAttempts,
        error: lastError,
      });
      if (attempt === maxAttempts) {
        const base = loadCDFComponents(db, sessionId).find((entry) => entry.key === component.name)?.entry ?? {
          $type: 'component' as const,
          $properties: {},
        };
        storeGenerationReviewDraft(db, sessionId, component.component_id, {
          entry: buildGenerationReviewDraft(result.stdout, base, component.props),
          error: lastError,
          agentOutput: result.stdout,
          allowedComponentNames: [...allowedComponentNames],
        });
        onProgress?.({ kind: 'component:review-required', index, total, name: component.name, error: lastError });
        return {
          ...buildFailedComponentResult(component.name, lastError, renames.length),
          failureKind: 'preflight',
          reviewRequired: true,
          diagnostics: diagnostics(),
        };
      }
      continue;
    }
    if (!noCache) {
      storeCache(
        db,
        computeComponentInputHash(cacheComponent),
        'component',
        component.component_id,
        sessionId,
        false,
        promptHash,
      );
    }
    onProgress?.({
      kind: 'component:completed',
      index,
      total,
      name: component.name,
      classified: applied.classified,
      excluded: applied.excluded,
      slots: applied.slots,
      warnings: applied.warnings,
    });
    return {
      componentName: component.name,
      classified: applied.classified,
      excluded: applied.excluded,
      slots: applied.slots,
      warnings: applied.warnings,
      failed: false,
      cached: false,
      renamedSlotsCount: renames.length,
      diagnostics: diagnostics(),
    };
  }

  onProgress?.({ kind: 'component:failed', index, total, name: component.name, error: lastError });
  return {
    ...buildFailedComponentResult(component.name, lastError, renames.length),
    ...(failureKind ? { failureKind } : {}),
    diagnostics: diagnostics(),
  };
}
