import type { DatabaseSync } from 'node:sqlite';
import { parseToolCalls } from '../../../agents/parsers/parse-tool-calls.js';
import type { AgentReplyCheck } from '../../../agents/services/run-agent-call.js';
import type { ToolCall } from '../../../agents/types/tool-calls.js';
import {
  sessionComponentReferences,
  type ComponentReferences,
} from '../../../persistence/src/session/repositories/component-links.js';
import {
  applyToolCalls,
  loadCDFComponents,
  type ApplyToolCallsResult,
} from '../../../persistence/src/session/repositories/db.js';
import { holdComponent } from '../../../persistence/src/session/repositories/held-components.js';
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
  { dryRun = false }: { dryRun?: boolean } = {},
): AgentReplyCheck<ApplyToolCallsResult> {
  try {
    validateGenerationCalls(target, reply.calls, componentReferences, reply.invalidCalls);
    if (reply.calls.length === 0) throw new GenerationPreflightError(['No valid generation tool calls were produced.']);
    const applied = applyToolCalls(db, sessionId, target.componentId, target.name, reply.calls, reply.warnings, {
      componentReferences,
      dryRun,
      beforeCommit: () => {
        const [generated] = loadCDFComponents(db, sessionId, [target.componentId]);
        if (!generated) throw new Error(`Generated component "${target.name}" was not found.`);
        validateGeneratedCDF(generated);
      },
    });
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
): void {
  const base = loadCDFComponents(db, sessionId, [target.componentId], { includeHeld: true })[0]?.entry ?? {
    $type: 'component' as const,
    $properties: {},
  };
  const draft = stdout === undefined ? base : buildGenerationReviewDraft(stdout, base, target.props);
  withTransaction(db, () => holdComponent(db, sessionId, target.componentId, { draft, ...hold }));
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
  const check = applyGenerationReply(
    db,
    sessionId,
    { componentId, name: component.name, props: names('raw_props'), slots: names('raw_slots') },
    parseGenerationReply(draft),
    sessionComponentReferences(db, sessionId, references),
    { dryRun: true },
  );
  return check.ok ? { valid: true, warnings: check.value.warnings } : { valid: false, errors: check.feedback };
}
