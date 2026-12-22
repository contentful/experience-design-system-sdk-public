import { resolve } from 'node:path';
import { alignComponentIds, bindRemoteComponents } from '../../persistence/src/session/services/component-identity.js';
import { createLocalCliAgentInvoker } from '../../agents/invoker/create-local-cli-agent-invoker.js';
import type { AgentName } from '../../agents/types/agent-name.js';
import { loadRawComponents, openPipelineDb } from '../../persistence/src/session/repositories/db.js';
import { openAgentReplyStore, type AgentReplyStore } from '../../persistence/src/agent-replies/agent-reply-store.js';
import {
  componentReferences,
  remoteComponentReferences,
} from '../../persistence/src/session/repositories/component-links.js';
import { remoteSysId } from '../../persistence/src/session/repositories/components.js';
import { loadRemoteEntities } from '../../persistence/src/session/repositories/remote-entities.js';
import { buildEmptySessionResponse } from './helpers/build-empty-session-response.js';
import { collectDuplicateNames } from './helpers/collect-duplicate-names.js';
import { filterDroppedAllowedComponents } from './helpers/filter-dropped-allowed-components.js';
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
  try {
    replies = request.agentReplies && openAgentReplyStore(request.agentReplies);
    const acceptedIds = new Set(request.acceptedIds);
    let components = loadRawComponents(db, request.sessionId, undefined, acceptedIds);
    if (components.length === 0) return buildEmptySessionResponse(request.sessionId);

    const existingEntities = loadRemoteEntities(db, request.sessionId);
    const { bindings } = bindRemoteComponents(db, request.sessionId, components, existingEntities?.components ?? []);
    const references = componentReferences(
      [
        ...components.map((c) => [c.name, c.component_id] as const),
        ...bindings.map((b) => [remoteSysId(b.remoteComponentId), b.componentId] as const),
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
    const spaceInventory =
      existingEntities && request.spaceInventoryRoot
        ? await writeSpaceInventory(resolve(request.spaceInventoryRoot), existingEntities)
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
          skillPathOverride: effectiveSkillPath,
          skillContentOverride: prompt.text,
          existingContentfulEntities: existingEntities,
          spaceInventory,
          componentReferences: references,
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
    const boundKeys = new Map(bindings.map((b) => [b.componentId, remoteSysId(b.remoteComponentId)]));
    results.forEach((result, index) => {
      const key = boundKeys.get(components[index]!.component_id);
      if (result.failureKind === 'preflight' && key) result.componentName = key;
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
    replies?.close();
    db.close();
  }
}
