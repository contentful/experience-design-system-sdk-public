import type { DatabaseSync } from 'node:sqlite';
import { attachComponentModelPlan, type RepresentationPlan } from '@contentful/experience-design-system-types';
import { parseToolCalls } from '../../../agents/parsers/parse-tool-calls.js';
import type { AgentReplyCheck } from '../../../agents/services/run-agent-call.js';
import type { ToolCall } from '../../../agents/types/tool-calls.js';
import {
  replaceModelLinks,
  sessionComponentReferences,
  type ComponentReferences,
} from '../../../persistence/src/session/repositories/component-links.js';
import {
  applyToolCalls,
  loadCDFComponents,
  type ApplyToolCallsResult,
} from '../../../persistence/src/session/repositories/db.js';
import { holdComponent } from '../../../persistence/src/session/repositories/held-components.js';
import {
  deriveGenerationModels,
  loadModelInputs,
  ModelAttachError,
  type ComponentModels,
} from '../../../persistence/src/session/repositories/model-selections.js';
import { openCapturedSource } from '../../../persistence/src/session/repositories/source-evidence-store/reader.js';
import {
  boundGraphFiles,
  type SourceTypeGraphFiles,
} from '../../../persistence/src/session/repositories/source-type-graphs.js';
import { withTransaction } from '../../../persistence/src/session/repositories/shared/with-transaction.js';
import type { RawPropDefinition } from '../../../steps/extraction/src/types/component.js';
import { buildGenerationReviewDraft } from './build-generation-review-draft.js';
import {
  GenerationPreflightError,
  validateGeneratedCDF,
  validateGenerationCalls,
} from './validate-generation-preflight.js';

export interface GenerationReply {
  calls: ToolCall[];
  warnings: string[];
  invalidCalls: string[];
}

export interface GenerationTarget {
  componentId: string;
  name: string;
  props: ReadonlyArray<{ name: string }>;
  slots: ReadonlyArray<{ name: string }>;
}

export function parseGenerationReply(stdout: string): GenerationReply {
  const invalidCalls: string[] = [];
  const { calls, warnings } = parseToolCalls(stdout, (message) => invalidCalls.push(message));
  return { calls, warnings, invalidCalls };
}

export function parseGenerationWait(stdout: string): string | undefined {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'));
  if (lines.length !== 1) return undefined;
  try {
    const value: unknown = JSON.parse(lines[0]!);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const keys = Object.keys(value);
    const wait = (value as { wait?: unknown }).wait;
    return keys.length === 1 && typeof wait === 'string' && wait ? wait : undefined;
  } catch {
    return undefined;
  }
}

export function applyGenerationReply(
  db: DatabaseSync,
  sessionId: string,
  target: GenerationTarget,
  reply: GenerationReply,
  componentReferences: ComponentReferences,
  { dryRun = false, models, files }: { dryRun?: boolean; models?: ComponentModels; files?: SourceTypeGraphFiles } = {},
): AgentReplyCheck<ApplyToolCallsResult> {
  const modelPlans = new Map([...(models?.plans ?? [])].map(([name, derived]) => [name, derived.plan]));
  const modelWarnings = (models?.warnings ?? []).map((warning) => `${target.name}: ${warning}`);
  try {
    validateGenerationCalls(target, reply.calls, componentReferences, reply.invalidCalls, models?.plans);
    if (reply.calls.length === 0) throw new GenerationPreflightError(['No valid generation tool calls were produced.']);
    const applied = applyToolCalls(
      db,
      sessionId,
      target.componentId,
      target.name,
      reply.calls,
      [...modelWarnings, ...reply.warnings],
      {
        componentReferences,
        modelPlans,
        dryRun,
        beforeCommit: () => {
          let generated;
          try {
            [generated] = loadCDFComponents(db, sessionId, [target.componentId], { files });
          } catch (error) {
            if (error instanceof ModelAttachError) throw new GenerationPreflightError([error.message]);
            throw error;
          }
          if (!generated) throw new Error(`Generated component "${target.name}" was not found.`);
          validateGeneratedCDF(generated);
        },
      },
    );
    return { ok: true, value: applied };
  } catch (error) {
    if (!(error instanceof GenerationPreflightError)) throw error;
    return { ok: false, feedback: error.message };
  }
}

export function holdGenerationReply(
  db: DatabaseSync,
  sessionId: string,
  target: GenerationTarget & { props: readonly RawPropDefinition[] },
  stdout: string | undefined,
  hold: { reason: string; callId: string },
  files?: SourceTypeGraphFiles,
  models?: ComponentModels,
): void {
  const base = loadCDFComponents(db, sessionId, [target.componentId], {
    includeHeld: true,
    files,
    onModelError: () => {},
  })[0]?.entry ?? {
    $type: 'component' as const,
    $properties: {},
  };
  let draft = stdout === undefined ? base : buildGenerationReviewDraft(stdout, base, target.props);
  const added = (stdout === undefined ? [] : selectedModelPlans(stdout, models)).filter(
    (plan) =>
      !!plan.attachment && !draft.$representationPlans?.[plan.identity.key] && !draft.$slots?.[plan.attachment.slot],
  );
  for (const plan of added) draft = attachComponentModelPlan(draft, plan);
  withTransaction(db, () => {
    holdComponent(db, sessionId, target.componentId, { draft, ...hold });
    if (added.length) replaceModelLinks(db, sessionId, target.componentId, Object.values(draft.$representationPlans!));
  });
}

function selectedModelPlans(stdout: string, models: ComponentModels | undefined): RepresentationPlan[] {
  return parseGenerationReply(stdout).calls.flatMap((call) => {
    if (call.tool !== 'classify_prop' || !call.representation_selection) return [];
    const derived = models?.plans.get(call.prop);
    return derived?.candidateId === call.representation_selection.candidateId ? [derived.plan] : [];
  });
}

export type GenerationDraftCheck = { valid: true; warnings: string[] } | { valid: false; errors: string };

export function checkGenerationDraft(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
  draft: string,
  referenceIds?: readonly string[],
): GenerationDraftCheck {
  const component = db
    .prepare('SELECT name FROM raw_components WHERE session_id = ? AND component_id = ?')
    .get(sessionId, componentId) as { name: string } | undefined;
  if (!component) throw new Error(`Unknown local component id: ${componentId}`);
  const names = (table: 'raw_props' | 'raw_slots') =>
    db
      .prepare(`SELECT name FROM ${table} WHERE session_id = ? AND component_id = ? ORDER BY position`)
      .all(sessionId, componentId) as Array<{ name: string }>;
  const references =
    referenceIds ??
    (
      db
        .prepare("SELECT component_id FROM raw_components WHERE session_id = ? AND status IN ('generated', 'held')")
        .all(sessionId) as Array<{ component_id: string }>
    ).map((row) => row.component_id);
  const inputs = loadModelInputs(db, sessionId).filter((input) => input.componentId === componentId);
  const captured = inputs.length ? openCapturedSource(db, sessionId) : undefined;
  try {
    const files = captured?.readiness === 'ready' ? boundGraphFiles(captured.authority) : undefined;
    const models = deriveGenerationModels(
      db,
      sessionId,
      files ?? { unavailable: captured?.readiness === 'unavailable' ? captured.reason : 'not opened' },
      inputs,
    ).get(componentId);
    const check = applyGenerationReply(
      db,
      sessionId,
      { componentId, name: component.name, props: names('raw_props'), slots: names('raw_slots') },
      parseGenerationReply(draft),
      sessionComponentReferences(db, sessionId, references),
      { dryRun: true, models, files },
    );
    return check.ok ? { valid: true, warnings: check.value.warnings } : { valid: false, errors: check.feedback };
  } finally {
    if (captured?.readiness === 'ready') captured.authority.close();
  }
}
