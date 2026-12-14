import { dirname, resolve } from 'node:path';
import { alignComponentIds, resolveComponentIds } from '../../persistence/src/session/services/component-identity.js';
import { createLocalCliAgentInvoker } from '../../agents/invoker/create-local-cli-agent-invoker.js';
import type { AgentName } from '../../agents/types/agent-name.js';
import { loadRawComponents, openPipelineDb } from '../../persistence/src/session/repositories/db.js';
import { hashContent, hashPromptForSkill } from '../../persistence/src/session/helpers/cache-keys.js';
import { summarizeForMapTokens } from '../../steps/generation/src/controller/existing-entities/summarize-for-map-tokens.js';
import { buildEmptySessionResponse } from './helpers/build-empty-session-response.js';
import { collectDuplicateNames } from './helpers/collect-duplicate-names.js';
import { filterDroppedAllowedComponents } from './helpers/filter-dropped-allowed-components.js';
import { readExistingEntities } from './helpers/read-existing-entities.js';
import { resolveGeneratePrompt } from './helpers/resolve-generate-prompt.js';
import { runOneGenerateComponent } from './helpers/run-one-generate-component.js';
import { runWithPool } from './helpers/run-with-pool.js';
import { writeSpaceInventory } from './helpers/write-space-inventory.js';
import { bindAnalyticsSessionId } from '../../analytics/index.js';
import type { RunGenerateComponentsSessionRequest, RunGenerateComponentsSessionResponse } from './types.js';

export type {
  ComponentDiagnostics,
  GenerateComponentsProgress,
  GeneratedComponentResult,
  RunGenerateComponentsSessionRequest,
  RunGenerateComponentsSessionResponse,
} from './types.js';
export {
  checkGenerateComponentsCache,
  type CheckGenerateComponentsCacheRequest,
  type CheckGenerateComponentsCacheResponse,
} from './check-generate-components-cache.js';

const DEFAULT_COMPONENT_CONCURRENCY = Number(process.env['EDS_GENERATE_CONCURRENCY'] ?? 10);

export async function runGenerateComponentsSession(
  request: RunGenerateComponentsSessionRequest,
): Promise<RunGenerateComponentsSessionResponse> {
  const prompt = await resolveGeneratePrompt(request.promptOverrides);
  const effectiveSkillPath = prompt.path ?? request.skillPath;
  const existingEntities = await readExistingEntities(request);
  const existingTokensInline = existingEntities
    ? JSON.stringify(summarizeForMapTokens({ entities: existingEntities }))
    : undefined;
  const existingTokensHash = existingTokensInline ? [hashContent(existingTokensInline)] : [];

  const agent = request.agent as AgentName;
  const promptHash = await hashPromptForSkill(
    'components',
    agent,
    request.agentModel,
    effectiveSkillPath,
    existingTokensHash,
    prompt.text,
  );

  await bindAnalyticsSessionId(request.sessionId);

  const db = openPipelineDb();
  try {
    const acceptedSet = new Set(
      resolveComponentIds(
        request.acceptedNames,
        loadRawComponents(db, request.sessionId).map((c) => c.name),
      ).values(),
    );
    let components = loadRawComponents(db, request.sessionId, acceptedSet);
    if (components.length === 0) return buildEmptySessionResponse(request.sessionId);

    const allowedComponentNames = new Set([
      ...components.map((c) => c.name),
      ...(existingEntities?.components ?? []).flatMap((c) => [c.name, c.sys.id]),
    ]);
    const { components: filtered, dropped } = filterDroppedAllowedComponents(
      db,
      request.sessionId,
      components,
      allowedComponentNames,
      acceptedSet,
    );
    components = filtered;

    const duplicateNames = collectDuplicateNames(components);
    const spaceInventory =
      existingEntities && request.existingEntitiesPath
        ? await writeSpaceInventory(resolve(dirname(request.existingEntitiesPath)), existingEntities)
        : undefined;
    const invoker = createLocalCliAgentInvoker({});
    const concurrency = Math.max(1, Math.min(DEFAULT_COMPONENT_CONCURRENCY, components.length));
    const results = await runWithPool(components, concurrency, (component, index) =>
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
          noCache: request.noCache,
          skillPathOverride: effectiveSkillPath,
          skillContentOverride: prompt.text,
          promptHash,
          existingContentfulEntities: existingEntities,
          spaceInventory,
          precomputedCachedNames: request.precomputedCachedNames ?? new Set(),
          allowedComponentNames,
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
    const persistedNames = new Map(
      (
        db
          .prepare('SELECT component_id, name FROM raw_components WHERE session_id = ?')
          .all(request.sessionId) as Array<{ component_id: string; name: string }>
      ).map((component) => [component.component_id, component.name]),
    );
    for (let index = 0; index < results.length; index++) {
      if (results[index]!.failureKind === 'preflight') {
        results[index]!.componentName =
          persistedNames.get(components[index]!.component_id) ?? results[index]!.componentName;
      }
    }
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
    db.close();
  }
}
