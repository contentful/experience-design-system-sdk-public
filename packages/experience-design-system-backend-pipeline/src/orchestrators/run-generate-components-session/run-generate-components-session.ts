import { alignComponentIds, bindRemoteComponents } from '../../persistence/src/session/services/component-identity.js';
import { createLocalCliAgentInvoker } from '../../agents/invoker/create-local-cli-agent-invoker.js';
import type { AgentName } from '../../agents/types/agent-name.js';
import { CACHE_SHARING_AGENTS } from '../../agents/constants/cache-sharing-agents.js';
import { loadRawComponents, openPipelineDb } from '../../persistence/src/session/repositories/db.js';
import { getPipelineDbPath } from '../../persistence/src/session/helpers/pipeline-db-path.js';
import { sessionReadCommand, sessionReadUsage } from '../../source-evidence/indexed-evidence/read-command.js';
import type { SessionReadOperation } from '../../source-evidence/indexed-evidence/types.js';
import { openAgentReplyStore, type AgentReplyStore } from '../../persistence/src/agent-replies/agent-reply-store.js';
import {
  componentLinkPairs,
  sessionComponentReferences,
} from '../../persistence/src/session/repositories/component-links.js';
import { loadRemoteEntities } from '../../persistence/src/session/repositories/remote-entities.js';
import {
  countSavedModelInputs,
  deriveGenerationModels,
  loadModelInputs,
} from '../../persistence/src/session/repositories/model-selections.js';
import { openCapturedSource } from '../../persistence/src/session/repositories/source-evidence-store/reader.js';
import { boundGraphFiles } from '../../persistence/src/session/repositories/source-type-graphs.js';
import { buildEmptySessionResponse } from './helpers/build-empty-session-response.js';
import { collectDuplicateNames } from './helpers/collect-duplicate-names.js';
import { filterDroppedAllowedComponents } from './helpers/filter-dropped-allowed-components.js';
import { openSourceRevisions, type SourceRevisions } from './helpers/component-source-revision.js';
import { resolveGeneratePrompt } from './helpers/resolve-generate-prompt.js';
import { runOneGenerateComponent, type GenerationFollowUp } from './helpers/run-one-generate-component.js';
import { linkGroups, runGenerationPool, type WaitTurn } from './helpers/run-generation-pool.js';
import { checkPropForwards } from './helpers/check-prop-forwards.js';
import { bindAnalyticsSessionId } from '../../analytics/index.js';
import { buildPrompt } from '../../agents/prompts/build-prompt.js';
import type { GeneratePrompt } from './helpers/measure-generate-prompt.js';
import type {
  GenerateComponentsProgress,
  RunGenerateComponentsSessionRequest,
  RunGenerateComponentsSessionResponse,
} from './types.js';

export type {
  ComponentDiagnostics,
  GenerateComponentsProgress,
  GeneratedComponentResult,
  RunGenerateComponentsSessionRequest,
  RunGenerateComponentsSessionResponse,
} from './types.js';

const GENERATION_READS: ReadonlyArray<SessionReadOperation['op']> = [
  'component',
  'source',
  'omissions',
  'candidates',
  'model',
  'component_usages',
  'imports',
  'importers',
  'tree',
  'findings',
  'signals',
  'validate',
  'find_symbol',
  'read_location',
  'read',
  'list',
];
const SPACE_READS: ReadonlyArray<SessionReadOperation['op']> = ['remote_similar', 'remote', 'remote_diff', 'tokens'];

const DEFAULT_COMPONENT_CONCURRENCY = Number(process.env['EDS_GENERATE_CONCURRENCY'] ?? 10);

export async function runGenerateComponentsSession(
  request: RunGenerateComponentsSessionRequest,
): Promise<RunGenerateComponentsSessionResponse> {
  const skill = await resolveGeneratePrompt(request.promptOverrides);
  const effectiveSkillPath = skill.path ?? request.skillPath;
  const agent = request.agent as AgentName;

  await bindAnalyticsSessionId(request.sessionId);

  const db = openPipelineDb();
  let replies: AgentReplyStore | undefined;
  let captured: ReturnType<typeof openCapturedSource> | undefined;
  let revisions: SourceRevisions | undefined;
  try {
    replies = request.agentReplies && openAgentReplyStore(request.agentReplies);
    const acceptedIds = new Set(request.acceptedIds);
    let components = loadRawComponents(db, request.sessionId, undefined, acceptedIds);
    if (components.length === 0) return buildEmptySessionResponse(request.sessionId);

    const existingEntities = loadRemoteEntities(db, request.sessionId);
    const { exportKeys } = bindRemoteComponents(db, request.sessionId, components, existingEntities?.components ?? []);
    const references = sessionComponentReferences(
      db,
      request.sessionId,
      components.map((c) => c.component_id),
    );
    const { components: filtered, dropped } = filterDroppedAllowedComponents(
      db,
      request.sessionId,
      components,
      references,
      acceptedIds,
    );
    components = filtered;

    const duplicateNames = collectDuplicateNames(components);
    const space = existingEntities
      ? { components: existingEntities.components.length, tokens: existingEntities.tokens.length }
      : null;
    const readCommand = sessionReadCommand();
    const inputs = {
      readToolUsageInline: sessionReadUsage(
        'READ',
        space ? [...GENERATION_READS, ...SPACE_READS] : GENERATION_READS,
        'components',
      ),
      componentAllowlistInline: JSON.stringify([...references.keys()].sort()),
      tokensInline: request.tokensInline,
      tokenMapInline: request.tokenMapInline,
      space,
    };
    const prompt: GeneratePrompt = {
      text: await buildPrompt({
        skill: 'components',
        mode: 'autonomous',
        outDir: process.cwd(),
        skillPathOverride: effectiveSkillPath,
        skillContentOverride: skill.text,
        readToolCommand: readCommand,
        readToolUsageInline: inputs.readToolUsageInline,
        componentAllowlistInline: inputs.componentAllowlistInline,
        tokensInline: inputs.tokensInline,
        tokenMapInline: inputs.tokenMapInline,
        ...(space ? { space } : {}),
      }),
      inputs,
    };
    const invoker = createLocalCliAgentInvoker({});
    const concurrency = Math.max(1, Math.min(DEFAULT_COMPONENT_CONCURRENCY, components.length));
    const startedAt = new Date().toISOString();
    const modelInputs = loadModelInputs(db, request.sessionId).filter((input) => acceptedIds.has(input.componentId));
    captured =
      modelInputs.length && countSavedModelInputs(db, request.sessionId, modelInputs)
        ? openCapturedSource(db, request.sessionId)
        : undefined;
    const files = captured?.readiness === 'ready' ? boundGraphFiles(captured.authority) : undefined;
    const models = deriveGenerationModels(
      db,
      request.sessionId,
      files ?? { unavailable: captured?.readiness === 'unavailable' ? captured.reason : 'not opened' },
      modelInputs,
    );
    const ids = components.map((component) => component.component_id);
    const positions = new Map(ids.map((id, index) => [id, index]));
    const groups = linkGroups(ids, componentLinkPairs(db, request.sessionId));
    if (replies) revisions = openSourceRevisions(db, request.sessionId);
    const generate = (
      component: (typeof components)[number],
      index: number,
      waitFor: (childId: string) => WaitTurn,
      followUp?: GenerationFollowUp,
    ) =>
      runOneGenerateComponent(
        {
          db,
          sessionId: request.sessionId,
          invoker,
          agent,
          model: request.agentModel,
          verbose: request.verbose ?? false,
          prompt,
          readCommand,
          dbPath: getPipelineDbPath(),
          startedAt,
          componentReferences: references,
          models: models.get(component.component_id),
          files,
          replies,
          sourceRevision: revisions?.revision(component.component_id),
          onProgress: followUp ? rerunProgress : request.onProgress,
          waitFor,
          ...(followUp ? { followUp } : {}),
        },
        component,
        index,
        components.length,
      );
    const rerunProgress = (event: GenerateComponentsProgress) => {
      if (event.kind !== 'component:started' && event.kind !== 'component:completed') request.onProgress?.(event);
    };
    const pool = { concurrency, warmUp: CACHE_SHARING_AGENTS.has(agent) };
    const results = await runGenerationPool(components, groups, pool, (component, index, wait) =>
      generate(component, index, (childId) => {
        const child = positions.get(childId);
        return child === undefined ? { state: 'settled' } : wait(child);
      }),
    );
    await checkPropForwards({
      db,
      sessionId: request.sessionId,
      startedAt,
      components,
      results,
      concurrency,
      rerun: (index, followUp) => generate(components[index]!, index, () => ({ state: 'settled' }), followUp),
      onProgress: request.onProgress,
    });

    alignComponentIds(
      db,
      request.sessionId,
      (existingEntities?.components ?? []).map((c) => c.sys.id),
    );
    results.forEach((result, index) => {
      result.componentName = exportKeys.get(components[index]!.component_id) ?? result.componentName;
    });
    const allOk = results.every((r) => !r.failed);
    const renamedSlotsCount = results.reduce((sum, r) => sum + r.renamedSlotsCount, 0);
    return {
      sessionId: request.sessionId,
      results,
      allOk,
      renamedSlotsCount,
      duplicateNames,
      droppedAllowedComponents: dropped,
      emptySession: false,
    };
  } finally {
    if (captured?.readiness === 'ready') captured.authority.close();
    revisions?.close();
    replies?.close();
    db.close();
  }
}
