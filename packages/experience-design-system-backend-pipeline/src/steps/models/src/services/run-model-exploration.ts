import type { DatabaseSync } from 'node:sqlite';
import { modelPlanSelection, type CDFComponentEntry } from '@contentful/experience-design-system-types';
import { buildPrompt } from '../../../../agents/prompts/build-prompt.js';
import { ISOLATED_AGENT_ENV } from '../../../../agents/constants/isolated-agent-env.js';
import { invokeAgentWithOutput } from '../../../../agents/services/invoke-agent-with-output.js';
import { runAgentCall } from '../../../../agents/services/run-agent-call.js';
import type { AgentInvoker } from '../../../../agents/types/invoker.js';
import type { AgentName } from '../../../../agents/types/agent-name.js';
import type { AgentReplyStore } from '../../../../persistence/src/agent-replies/agent-reply-store.js';
import {
  agentCallRecorder,
  type AgentCallScope,
} from '../../../../persistence/src/session/repositories/agent-calls.js';
import {
  deriveModelPlan,
  loadModelInputs,
  loadTakenComponentNames,
  mergeModelSelection,
  type ModelInput,
} from '../../../../persistence/src/session/repositories/model-selections.js';
import type { SourceTypeGraphFiles } from '../../../../persistence/src/session/repositories/source-type-graphs.js';
import { exportKeySql } from '../../../../persistence/src/session/repositories/remote-bindings.js';
import { runWithPool } from '../../../../orchestrators/run-generate-components-session/helpers/run-with-pool.js';
import { sessionReadUsage } from '../../../../source-evidence/indexed-evidence/read-command.js';
import {
  parseModelComponentOutput,
  validateModelComponentOutput,
  type ExpectedModelInput,
  type ExploredModels,
} from '../parsers/parse-model-component-output.js';

const MODEL_READS = [
  'model',
  'candidates',
  'component',
  'source',
  'read_location',
  'find_symbol',
  'component_usages',
  'component_stories',
  'prop_evidence',
] as const;

const MODEL_CONCURRENCY = Number(process.env['EDS_MODEL_CONCURRENCY'] ?? 4);
const DEFAULT_TIMEOUT_MS = Number(process.env['EDS_AGENT_TIMEOUT_MS'] ?? 5 * 60 * 1000);
const MAX_ATTEMPTS = 2;

export type ModelExplorationProgress =
  | { kind: 'started'; total: number }
  | { kind: 'component'; done: number; total: number; name: string; explored: number; held: number }
  | { kind: 'done'; explored: number; held: number; warnings: string[] };

export interface ModelExplorationRequest {
  db: DatabaseSync;
  dbPath: string;
  sessionId: string;
  acceptedIds: readonly string[];
  files: SourceTypeGraphFiles;
  invoker: AgentInvoker;
  agent: AgentName;
  model?: string;
  readCommand: string;
  replies?: AgentReplyStore;
  onProgress?: (event: ModelExplorationProgress) => void;
}

export interface ModelExplorationResult {
  explored: number;
  held: number;
  warnings: string[];
  promptChars: number[];
}

interface ComponentWork {
  componentId: string;
  key: string;
  inputs: ModelInput[];
}

export function acceptedModelWork(
  db: DatabaseSync,
  sessionId: string,
  acceptedIds: readonly string[],
): ComponentWork[] {
  const accepted = new Set(acceptedIds);
  const keys = new Map(
    (
      db
        .prepare(`SELECT r.component_id, ${exportKeySql('r')} AS key FROM raw_components r WHERE r.session_id = ?`)
        .all(sessionId) as Array<{ component_id: string; key: string }>
    ).map((row) => [row.component_id, row.key]),
  );
  const byComponent = new Map<string, ModelInput[]>();
  for (const input of loadModelInputs(db, sessionId))
    if (accepted.has(input.componentId))
      byComponent.set(input.componentId, [...(byComponent.get(input.componentId) ?? []), input]);
  return [...byComponent].map(([componentId, inputs]) => ({
    componentId,
    key: keys.get(componentId) ?? componentId,
    inputs,
  }));
}

function explorerSelection(plan: ExpectedModelInput['plan'], explored: ExploredModels) {
  const { edits, renames } = modelPlanSelection(plan);
  for (const call of explored.calls) {
    renames[call.modelKey] = call.name;
    const entry: CDFComponentEntry = edits[call.modelKey]!;
    entry.$description = call.description;
    for (const [field, judged] of Object.entries(call.fields)) {
      entry.$properties[field]!.$category = judged.category;
      entry.$properties[field]!.$description = judged.description;
    }
    for (const [slot, description] of Object.entries(call.slots)) entry.$slots![slot]!.$description = description;
  }
  return { edits, renames };
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function runModelExploration(request: ModelExplorationRequest): Promise<ModelExplorationResult> {
  const { db, sessionId, files } = request;
  const work = acceptedModelWork(db, sessionId, request.acceptedIds);
  const result: ModelExplorationResult = { explored: 0, held: 0, warnings: [], promptChars: [] };
  if (work.length === 0) return result;
  request.onProgress?.({ kind: 'started', total: work.length });
  const scope: AgentCallScope = { sessionId, agent: 'model-component', runtime: request.agent, model: request.model };
  const taken = new Set<string>();
  let done = 0;

  await runWithPool(work, Math.max(1, Math.min(MODEL_CONCURRENCY, work.length)), async (component) => {
    const expected: Array<ExpectedModelInput & { candidateId: string }> = [];
    for (const input of component.inputs) {
      try {
        const { candidateId, plan } = deriveModelPlan(db, sessionId, files, component.componentId, input.name);
        expected.push({ name: input.name, candidateId, plan });
      } catch (error) {
        result.held++;
        result.warnings.push(`${component.key}.${input.name}: model skipped: ${message(error)}`);
      }
    }
    if (expected.length) await exploreComponent(request, scope, component, expected, taken, result);
    request.onProgress?.({
      kind: 'component',
      done: ++done,
      total: work.length,
      name: component.key,
      explored: result.explored,
      held: result.held,
    });
  });
  return result;
}

async function exploreComponent(
  request: ModelExplorationRequest,
  scope: AgentCallScope,
  component: ComponentWork,
  expected: Array<ExpectedModelInput & { candidateId: string }>,
  taken: Set<string>,
  result: ModelExplorationResult,
): Promise<void> {
  const { db, sessionId, files } = request;
  const reserved = loadTakenComponentNames(db, sessionId, component.componentId);
  const prompt = await buildPrompt({
    skill: 'model-component',
    mode: 'autonomous',
    outDir: process.cwd(),
    stageAssignmentInline: JSON.stringify({
      componentId: component.componentId,
      component: component.key,
      inputs: expected.map((input) => ({
        name: input.name,
        modelKeys: input.plan.models.map((model) => model.originalKey),
      })),
    }),
    readToolCommand: request.readCommand,
    readToolUsageInline: sessionReadUsage('READ', MODEL_READS),
  });
  result.promptChars.push(prompt.length);
  const outcome = await runAgentCall({
    subjectId: component.componentId,
    prompt,
    maxAttempts: MAX_ATTEMPTS,
    record: agentCallRecorder(db, scope),
    reuse: request.replies?.reuse(scope),
    callEnv: { sessionId, agent: scope.agent, dbPath: request.dbPath },
    invoke: async (attemptPrompt, attempt, callEnv) =>
      (
        await invokeAgentWithOutput(
          request.invoker,
          {
            agent: request.agent,
            model: request.model,
            prompt: attemptPrompt,
            timeoutMs: DEFAULT_TIMEOUT_MS,
            env: { ...ISOLATED_AGENT_ENV, ...callEnv },
            readCommand: request.readCommand,
            purpose:
              attempt > 1 ? `name models of ${component.key} (attempt ${attempt})` : `name models of ${component.key}`,
          },
          false,
        )
      ).result,
    parse: parseModelComponentOutput,
    validate: (parsed) => {
      const check = validateModelComponentOutput(parsed, expected, new Set([...reserved, ...taken]));
      if (check.ok) for (const explored of check.value) for (const call of explored.calls) taken.add(call.name);
      return check;
    },
    retryPrompt: (feedback) =>
      `${prompt}\n\nYour previous reply was rejected:\n${feedback}\nEmit the complete set of name_model calls again, correcting these errors.`,
  });
  if (outcome.status !== 'accepted') {
    result.held += expected.length;
    const reason = outcome.status === 'rejected' ? outcome.feedback.split('\n')[0] : outcome.status;
    result.warnings.push(`${component.key}: models held without names: ${reason}`);
    return;
  }
  for (const explored of outcome.value) {
    const input = expected.find((item) => item.name === explored.input)!;
    try {
      mergeModelSelection(db, sessionId, files, component.componentId, input.name, {
        candidateId: input.candidateId,
        ...explorerSelection(input.plan, explored),
      });
      result.explored++;
    } catch (error) {
      result.held++;
      result.warnings.push(`${component.key}.${input.name}: model selection not saved: ${message(error)}`);
    }
  }
}
