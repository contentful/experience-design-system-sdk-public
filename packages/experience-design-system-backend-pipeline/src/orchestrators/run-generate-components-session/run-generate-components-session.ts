import { alignComponentIds, bindRemoteComponents } from '../../persistence/src/session/services/component-identity.js';
import { createLocalCliAgentInvoker } from '../../agents/invoker/create-local-cli-agent-invoker.js';
import type { AgentName } from '../../agents/types/agent-name.js';
import { loadComponentKeys, loadRawComponents, openPipelineDb } from '../../persistence/src/session/repositories/db.js';
import { getPipelineDbPath } from '../../persistence/src/session/helpers/pipeline-db-path.js';
import { sessionReadCommand, sessionReadUsage } from '../../source-evidence/indexed-evidence/read-command.js';
import type { SessionReadOperation } from '../../source-evidence/indexed-evidence/types.js';
import { openAgentReplyStore, type AgentReplyStore } from '../../persistence/src/agent-replies/agent-reply-store.js';
import {
  componentLinkPairs,
  componentReferences,
  remoteComponentReferences,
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
import { resolveGeneratePrompt } from './helpers/resolve-generate-prompt.js';
import { runOneGenerateComponent } from './helpers/run-one-generate-component.js';
import { childrenFirstGroups, runChildrenFirst } from './helpers/run-children-first.js';
import { bindAnalyticsSessionId } from '../../analytics/index.js';
import type { RunGenerateComponentsSessionRequest, RunGenerateComponentsSessionResponse } from './types.js';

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
  const prompt = await resolveGeneratePrompt(request.promptOverrides);
  const effectiveSkillPath = prompt.path ?? request.skillPath;
  const agent = request.agent as AgentName;

  await bindAnalyticsSessionId(request.sessionId);

  const db = openPipelineDb();
  let replies: AgentReplyStore | undefined;
  let captured: ReturnType<typeof openCapturedSource> | undefined;
  try {
    replies = request.agentReplies && openAgentReplyStore(request.agentReplies);
    const acceptedIds = new Set(request.acceptedIds);
    let components = loadRawComponents(db, request.sessionId, undefined, acceptedIds);
    if (components.length === 0) return buildEmptySessionResponse(request.sessionId);

    const existingEntities = loadRemoteEntities(db, request.sessionId);
    const { exportKeys } = bindRemoteComponents(db, request.sessionId, components, existingEntities?.components ?? []);
    const references = componentReferences(
      [
        ...components.map((c) => [c.name, c.component_id] as const),
        ...components.flatMap((c) => {
          const key = exportKeys.get(c.component_id);
          return key && key !== c.name ? [[key, c.component_id] as const] : [];
        }),
      ],
      remoteComponentReferences(db, request.sessionId),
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
    const keys = new Map(loadComponentKeys(db, request.sessionId).map((key) => [key.id, key]));
    const space = existingEntities
      ? { components: existingEntities.components.length, tokens: existingEntities.tokens.length }
      : null;
    const readCommand = sessionReadCommand();
    const readUsage = sessionReadUsage('READ', space ? [...GENERATION_READS, ...SPACE_READS] : GENERATION_READS);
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
    const order = childrenFirstGroups(
      components.map((component) => component.component_id),
      componentLinkPairs(db, request.sessionId),
    );
    const results = await runChildrenFirst(components, order, concurrency, (component, index) =>
      runOneGenerateComponent(
        {
          db,
          sessionId: request.sessionId,
          invoker,
          agent,
          model: request.agentModel,
          tokensInline: request.tokensInline,
          tokenMapInline: request.tokenMapInline,
          verbose: request.verbose ?? false,
          skillPathOverride: effectiveSkillPath,
          skillContentOverride: prompt.text,
          space,
          readCommand,
          readUsage,
          dbPath: getPipelineDbPath(),
          startedAt,
          componentKey: keys.get(component.component_id)!,
          componentReferences: references,
          models: models.get(component.component_id),
          files,
          replies,
          onProgress: request.onProgress,
        },
        component,
        index,
        components.length,
      ),
    );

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
    replies?.close();
    db.close();
  }
}
