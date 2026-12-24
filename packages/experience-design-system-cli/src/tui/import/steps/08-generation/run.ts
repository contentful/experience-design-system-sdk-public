import {
  runImportGeneration,
  type GenerateComponentsProgress,
} from '@contentful/experience-design-system-backend-pipeline';
import { findSkillPath } from '../06-extraction/find-skill-path.js';
import { agentAuthMessage } from '../06-extraction/logic.js';
import type { GenerationInput, GenerationProgress, GenerationResult } from './types.js';

const COMPONENTS_SKILL_PATH = findSkillPath('generate-components.md');
const MAP_TOKENS_SKILL_PATH = findSkillPath('map-tokens.md');

export async function runGeneration(
  input: GenerationInput,
  onProgress: (progress: GenerationProgress) => void,
): Promise<GenerationResult> {
  let progress: GenerationProgress = { components: null, mapTokens: 'idle', mapTokensEligible: null };
  const { hasTokens: _hasTokens, ...request } = input;
  const result = await runImportGeneration(
    {
      ...request,
      componentsSkillPath: COMPONENTS_SKILL_PATH,
      mapTokensSkillPath: MAP_TOKENS_SKILL_PATH,
    },
    (event) => {
      progress =
        event.kind === 'models'
          ? { ...progress, models: applyModelsEvent(event.event, progress.models) }
          : event.kind === 'components'
            ? {
                ...progress,
                components: applyProgressEvent(event.event, progress.components, input.decisions.accepted.length),
              }
            : { ...progress, mapTokens: event.state, mapTokensEligible: event.eligible };
      onProgress(progress);
    },
  );
  if (!result.ok && result.authStatus) {
    return { ok: false, step: result.step, message: agentAuthMessage(input.agent, result.authStatus) };
  }
  return result;
}

type ModelsEvent = Extract<Parameters<Parameters<typeof runImportGeneration>[1]>[0], { kind: 'models' }>['event'];

function applyModelsEvent(event: ModelsEvent, previous: GenerationProgress['models']): GenerationProgress['models'] {
  if (event.kind === 'started')
    return { done: 0, total: event.total, current: '', explored: 0, held: 0, saved: 0, warnings: [], finished: false };
  if (event.kind === 'component')
    return {
      done: event.done,
      total: event.total,
      current: event.name,
      explored: event.explored,
      held: event.held,
      saved: 0,
      warnings: [],
      finished: false,
    };
  return {
    done: previous?.total ?? 0,
    total: previous?.total ?? 0,
    current: previous?.current ?? '',
    explored: event.explored,
    held: event.held,
    saved: event.saved,
    warnings: event.warnings,
    finished: true,
  };
}

function applyProgressEvent(
  event: GenerateComponentsProgress,
  previous: GenerationProgress['components'],
  total: number,
): GenerationProgress['components'] {
  const failed = previous?.failed ?? 0;
  if (event.kind === 'component:review-required') {
    return {
      ...previous,
      done: (previous?.done ?? 0) + 1,
      total: event.total || total,
      current: event.name,
      failed,
      needsReview: (previous?.needsReview ?? 0) + 1,
    };
  }

  if (event.kind === 'component:preflight-failed') {
    return {
      ...previous,
      done: previous?.done ?? 0,
      total: event.total || total,
      current: `${event.name}: generation preflight failed${event.attempt < event.maxAttempts ? ', regenerating' : ''}`,
      failed,
    };
  }
  if (event.kind === 'component:waiting') {
    if (event.state !== 'suspended') return previous;
    return {
      ...previous,
      done: previous?.done ?? 0,
      total: event.total || total,
      current: `${event.name}: waiting for a child`,
      failed,
      waits: (previous?.waits ?? 0) + 1,
    };
  }
  if (event.kind === 'component:review-cleared') {
    if (!previous) return previous;
    return { ...previous, needsReview: Math.max(0, (previous.needsReview ?? 0) - 1) };
  }
  if (event.kind === 'component:forward-mismatch') {
    const counter = event.state === 'rerun' ? 'forwardReruns' : 'forwardWarnings';
    return {
      ...previous,
      done: previous?.done ?? 0,
      total: previous?.total ?? total,
      current: previous?.current ?? event.name,
      failed,
      [counter]: (previous?.[counter] ?? 0) + 1,
    };
  }
  if (event.kind === 'component:started') {
    return { ...previous, done: previous?.done ?? 0, total: event.total || total, current: event.name, failed };
  }
  if (event.kind === 'component:completed' || event.kind === 'component:failed') {
    const reused = event.kind === 'component:completed' && event.reused;
    return {
      ...previous,
      done: (previous?.done ?? 0) + 1,
      total: event.total || total,
      current: event.name,
      failed: failed + (event.kind === 'component:failed' ? 1 : 0),
      ...(reused ? { reused: (previous?.reused ?? 0) + 1 } : {}),
    };
  }
  return previous;
}
