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
  saveModelSelection,
  type ModelInput,
} from '../../../../persistence/src/session/repositories/model-selections.js';
import type { SourceTypeGraphFiles } from '../../../../persistence/src/session/repositories/source-type-graphs.js';
import { exportKeySql } from '../../../../persistence/src/session/repositories/remote-bindings.js';
import { runGenerationPool } from '../../../../orchestrators/run-generate-components-session/helpers/run-generation-pool.js';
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
  | { kind: 'done'; explored: number; held: number; saved: number; warnings: string[] };

export interface ModelExplorationRequest {
  db: DatabaseSync;
  dbPath: string;
  sessionId: string;
  work: readonly ComponentWork[];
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
  saved: number;
  warnings: string[];
  promptChars: number[];
}

export interface ComponentWork {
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
  const byComponent = new Map<string, ModelInput[]>();
  for (const input of loadModelInputs(db, sessionId))
    if (accepted.has(input.componentId))
      byComponent.set(input.componentId, [...(byComponent.get(input.componentId) ?? []), input]);
  if (byComponent.size === 0) return [];
  const ids = [...byComponent.keys()];
  const keys = new Map(
    (
      db
        .prepare(
          `SELECT r.component_id, ${exportKeySql('r')} AS key FROM raw_components r
           WHERE r.session_id = ? AND r.component_id IN (${ids.map(() => '?').join(',')})`,
        )
        .all(sessionId, ...ids) as Array<{ component_id: string; key: string }>
    ).map((row) => [row.component_id, row.key]),
  );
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

type ExpectedInput = ExpectedModelInput & { candidateId: string };

function pendingInputs(request: ModelExplorationRequest, component: ComponentWork, result: ModelExplorationResult) {
  const pending: ExpectedInput[] = [];
  for (const input of component.inputs) {
    try {
      const derived = deriveModelPlan(request.db, request.sessionId, request.files, component.componentId, input.name);
      if (derived.selected) result.saved++;
      else pending.push({ name: input.name, candidateId: derived.candidateId, plan: derived.plan });
    } catch (error) {
      result.held++;
      result.warnings.push(`${component.key}.${input.name}: model skipped: ${message(error)}`);
    }
  }
  return pending;
}

export async function runModelExploration(request: ModelExplorationRequest): Promise<ModelExplorationResult> {
  const { db, sessionId } = request;
  const result: ModelExplorationResult = { explored: 0, held: 0, saved: 0, warnings: [], promptChars: [] };
  const calls = request.work.flatMap((component) => {
    const expected = pendingInputs(request, component, result);
    return expected.length ? [{ component, expected }] : [];
  });
  if (calls.length === 0) return result;
  request.onProgress?.({ kind: 'started', total: calls.length });
  const scope: AgentCallScope = { sessionId, agent: 'model-component', runtime: request.agent, model: request.model };
  const taken = loadTakenComponentNames(db, sessionId);
  let done = 0;

  const groups = calls.map((_, index) => ({ members: [index], children: [] }));
  const concurrency = Math.max(1, Math.min(MODEL_CONCURRENCY, calls.length));
  await runGenerationPool(calls, groups, { concurrency, warmUp: false }, async ({ component, expected }) => {
    await exploreComponent(request, scope, component, expected, taken, result);
    request.onProgress?.({
      kind: 'component',
      done: ++done,
      total: calls.length,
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
  expected: ExpectedInput[],
  taken: Set<string>,
  result: ModelExplorationResult,
): Promise<void> {
  const { db, sessionId, files } = request;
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
    readToolUsageInline: sessionReadUsage('READ', MODEL_READS, false),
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
      const check = validateModelComponentOutput(parsed, expected, taken);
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
      saveModelSelection(db, sessionId, files, component.componentId, input.name, {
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
