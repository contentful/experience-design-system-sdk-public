import {
  rejectGeneratedComponents,
  unattachModelProp,
  type SavedCDFComponent,
} from '../../persistence/src/session/repositories/db.js';
import {
  loadHeldComponentIssues,
  releaseHeldComponents,
  type StoredGenerationIssue,
} from '../../persistence/src/session/repositories/held-components.js';
import { withTransaction } from '../../persistence/src/session/repositories/shared/with-transaction.js';
import { deriveComponentId } from '../../persistence/src/session/helpers/components/derive-component-id.js';
import type { DatabaseSync } from 'node:sqlite';
import type { ToolCall } from '../../agents/types/tool-calls.js';
import {
  GenerationPreflightError,
  validateGeneratedCDF,
  validateGenerationCalls,
} from '../run-generate-components-session/helpers/validate-generation-preflight.js';
import { buildComponentGraph } from '../../steps/composition/src/helpers/graph/build-component-graph.js';
import { findSlotCycles } from '../../steps/composition/src/helpers/cycles/find-slot-cycles.js';
import { suggestCycleBreakEdge } from '../../steps/composition/src/helpers/cycles/suggest-cycle-break-edge.js';
import { validateSlotReferences, type CDFComponentEntry } from '@contentful/experience-design-system-types';
import {
  loadUnresolvedSlotChildren,
  withUnresolvedSlotChildren,
} from '../../persistence/src/session/repositories/component-signals.js';
import { sessionSlotTargetNames } from '../../persistence/src/session/repositories/component-links.js';
import {
  assertOwnerModelSlotsKept,
  attachGeneratedModels,
  ModelAttachError,
  modelOwner,
  modelSlotNames,
  saveReviewedModel,
} from '../../persistence/src/session/repositories/model-selections.js';
import {
  loadCDFComponents,
  loadRawComponents,
  loadDTCGTokens,
  loadSlotCycles,
  openPipelineDb,
  storeCDFComponents,
  storeSlotCycles,
  loadComponentReviewMetadata,
  loadComponentRationale,
  type ComponentReviewMetadata,
  type ComponentRationale,
  type StoredSlotCycle,
} from '../../persistence/src/index.js';
import type {
  GeneratedReviewEntry,
  GeneratedReviewSession,
  LoadGeneratedReviewSessionOptions,
  ReviewFinalizeCounts,
  ReviewToken,
} from './types.js';

const UNRESOLVED_SLOT_REFERENCE = 'Unresolved $allowedComponents reference(s)';

export function loadReviewSessionState({
  extractSessionId,
  tokenSessionId,
  generationIssues = [],
}: LoadGeneratedReviewSessionOptions): GeneratedReviewSession {
  const db = openPipelineDb();
  let cdfComponents: SavedCDFComponent[] = [];
  let tokens: ReviewToken[] = [];
  let slotCycles: StoredSlotCycle[] = [];
  let storedIssues: StoredGenerationIssue[] = [];
  const modelIssues: Array<{ componentId: string; error: string }> = [];
  try {
    const unresolved = loadUnresolvedSlotChildren(db, extractSessionId);
    cdfComponents = loadCDFComponents(db, extractSessionId, undefined, {
      includeHeld: true,
      onModelError: (componentId, error) => modelIssues.push({ componentId, error: error.message }),
    }).map(
      (component) =>
        withUnresolvedSlotChildren(
          [component],
          unresolved.filter((child) => child.componentId === component.componentId),
        )[0]!,
    );
    tokens = loadDTCGTokens(db, tokenSessionId ?? extractSessionId).tokens.map((token) => ({
      path: token.path,
      kind: token.$type,
    }));
    slotCycles = loadSlotCycles(db, extractSessionId);
    storedIssues = loadHeldComponentIssues(db, extractSessionId);
  } finally {
    db.close();
  }

  if (cdfComponents.length === 0 && generationIssues.length === 0 && storedIssues.length === 0) {
    return {
      entries: [],
      tokens: [],
      error: 'No generated definitions found for this session. Try re-running generate.',
      slotCycles,
    };
  }

  const entries = withModelRows(cdfComponents);
  for (const issue of [...storedIssues, ...modelIssues]) {
    const existing = entries.find((component) => component.componentId === issue.componentId);
    if (existing) existing.generationError = issue.error;
  }
  for (const issue of generationIssues) {
    const matches = entries.filter((component) => component.key === issue.componentName);
    if (matches.some((component) => component.generationError)) continue;
    for (const existing of matches) existing.generationError = issue.error;
    if (matches.length === 0) {
      entries.push({
        componentId: deriveComponentId(issue.componentName, 'generated'),
        key: issue.componentName,
        entry: { $type: 'component', $properties: {} },
        status: 'needs-review',
        generationError: issue.error,
      });
    }
  }

  return {
    entries: refreshGeneratedReviewWarnings(extractSessionId, entries),
    tokens,
    error: null,
    slotCycles,
  };
}

function withModelRows(components: SavedCDFComponent[]): GeneratedReviewEntry[] {
  return components.flatMap(({ componentId, key, entry }): GeneratedReviewEntry[] => {
    const { $representationPlans: plans, ...owner } = entry;
    return [
      { componentId, key, entry: owner, status: 'needs-review' },
      ...Object.values(plans ?? {}).flatMap((plan) =>
        plan.models.map((model) => ({
          componentId: model.originalKey,
          key: model.key,
          entry: model.entry,
          status: 'needs-review' as const,
        })),
      ),
    ];
  });
}

export function loadGeneratedReviewFamily(sessionId: string, ownerId: string): GeneratedReviewEntry[] {
  const db = openPipelineDb();
  try {
    return withModelRows(loadCDFComponents(db, sessionId, [ownerId], { includeHeld: true }));
  } finally {
    db.close();
  }
}

/** Recheck retained proposals against the current edits, including restored history. */
export function refreshGeneratedReviewWarnings(
  sessionId: string,
  components: GeneratedReviewEntry[],
): GeneratedReviewEntry[] {
  const db = openPipelineDb();
  try {
    return revalidateReviewWarnings(db, sessionId, components);
  } finally {
    db.close();
  }
}

function revalidateReviewWarnings(
  db: DatabaseSync,
  sessionId: string,
  components: GeneratedReviewEntry[],
): GeneratedReviewEntry[] {
  const raw = new Map(loadRawComponents(db, sessionId).map((item) => [item.component_id, item]));
  const held = new Set(
    (
      db
        .prepare("SELECT component_id FROM raw_components WHERE session_id = ? AND status = 'held'")
        .all(sessionId) as Array<{ component_id: string }>
    ).map((row) => row.component_id),
  );
  const knownNames = sessionSlotTargetNames(db, sessionId);
  for (const component of components) if (component.entry.$model) knownNames.add(component.key);
  return components.map((component) => {
    const source = raw.get(component.componentId);
    if (!held.has(component.componentId)) {
      if (component.generationError && !component.generationError.startsWith(UNRESOLVED_SLOT_REFERENCE))
        return component;
      const errors = validateSlotReferences([component], knownNames);
      const { generationError: _previous, ...rest } = component;
      return errors.length > 0 ? { ...rest, generationError: errors.map((e) => e.message).join('\n') } : rest;
    }
    if (!source) return component;
    let generationError: string | undefined;
    try {
      const checked = { ...component };
      try {
        attachGeneratedModels(db, sessionId, [checked], undefined, held);
      } catch (error) {
        if (error instanceof ModelAttachError) throw new GenerationPreflightError([error.message]);
        throw error;
      }
      validateGeneratedCDF(checked);
      const calls: ToolCall[] = Object.entries(component.entry.$properties)
        .filter(([, property]) => property.$category !== 'unattached')
        .map(([prop, property]) => ({
          tool: 'classify_prop',
          prop,
          cdf_type: property.$type,
          cdf_category: property.$category as 'content' | 'design' | 'state',
          values: property.$values?.filter((value): value is string => typeof value === 'string'),
          token_kind: property['$token.kind'],
        }));
      const modelSlots = modelSlotNames(checked.entry);
      for (const [slot, definition] of Object.entries(component.entry.$slots ?? {})) {
        if (modelSlots.has(slot)) continue;
        calls.push({ tool: 'classify_slot', slot, allowed_components: definition.$allowedComponents });
      }
      validateGenerationCalls(source, calls, knownNames, []);
    } catch (error) {
      if (!(error instanceof GenerationPreflightError)) throw error;
      generationError = error.message;
    }
    return { ...component, generationError };
  });
}

function rejectedModelProps(rows: readonly GeneratedReviewEntry[]) {
  const props = new Map<string, ReturnType<typeof modelOwner>>();
  for (const row of rows)
    if (row.status === 'rejected' && row.entry.$model)
      props.set(row.entry.$model.propertyId, modelOwner(row.entry.$model));
  return props.values();
}

export function finalizeReviewSession(
  extractSessionId: string,
  reviewed: GeneratedReviewEntry[],
): ReviewFinalizeCounts {
  const components = reviewed.filter((component) => !component.entry.$model);
  const accepted = components.filter((component) => component.status === 'accepted').length;
  const rejectedIds = components
    .filter((component) => component.status === 'rejected')
    .map((component) => component.componentId);
  const unresolvedIds = components
    .filter((component) => component.status === 'needs-review')
    .map((component) => component.componentId);
  const toReject = [...rejectedIds, ...unresolvedIds];
  const acceptedIds = components
    .filter((component) => component.status === 'accepted')
    .map((component) => component.componentId);

  const db = openPipelineDb();
  try {
    withTransaction(db, () => {
      rejectGeneratedComponents(db, extractSessionId, toReject);
      storeCDFComponents(db, extractSessionId, releaseHeldComponents(db, extractSessionId, acceptedIds));
      const rejectedOwners = new Set(toReject);
      for (const { componentId, prop } of rejectedModelProps(reviewed))
        if (!rejectedOwners.has(componentId)) unattachModelProp(db, extractSessionId, componentId, prop);
    });
  } finally {
    db.close();
  }

  return {
    accepted,
    rejected: rejectedIds.length,
    unresolved: unresolvedIds.length,
  };
}

function assertNoPropertyOverModelSlot(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
  entry: CDFComponentEntry,
): void {
  const clash = (
    db
      .prepare(
        `SELECT DISTINCT l.slot_name FROM component_links l
         JOIN raw_components c ON c.session_id = l.session_id AND c.component_id = l.parent_id AND c.status <> 'held'
         WHERE l.session_id = ? AND l.parent_id = ? AND l.kind = 'model'`,
      )
      .all(sessionId, componentId) as Array<{ slot_name: string }>
  ).find(({ slot_name: slot }) => entry.$slots?.[slot] && Object.hasOwn(entry.$properties, slot));
  if (clash)
    throw new Error(
      `'${clash.slot_name}' is both a model slot and a property; remove the slot to keep the property, or remove the property`,
    );
}

export function saveGeneratedReviewComponent(
  sessionId: string,
  component: Pick<GeneratedReviewEntry, 'componentId' | 'key'> & { entry?: CDFComponentEntry },
  entry: CDFComponentEntry,
  key = component.key,
): void {
  const db = openPipelineDb();
  try {
    const binding = component.entry?.$model;
    if (binding) saveReviewedModel(db, sessionId, { originalKey: component.componentId, key, binding }, entry);
    else {
      assertNoPropertyOverModelSlot(db, sessionId, component.componentId, entry);
      const [derived] = loadCDFComponents(db, sessionId, [component.componentId], { includeHeld: true });
      if (derived) assertOwnerModelSlotsKept(derived.entry, entry);
      storeCDFComponents(db, sessionId, [{ componentId: component.componentId, key: component.key, entry }]);
    }
  } finally {
    db.close();
  }
}

export function saveGeneratedReviewDraft(
  sessionId: string,
  component: Pick<GeneratedReviewEntry, 'componentId' | 'key'> & { entry?: CDFComponentEntry },
  draft: string,
): CDFComponentEntry {
  const parsed = JSON.parse(draft) as Record<string, unknown>;
  const keys = Object.keys(parsed);
  const wrapped = keys.length === 1 && typeof parsed[keys[0]] === 'object' && parsed[keys[0]] !== null;
  const entry = wrapped ? (parsed[keys[0]] as CDFComponentEntry) : (parsed as unknown as CDFComponentEntry);
  if (entry.$type !== 'component' || typeof entry.$properties !== 'object' || entry.$properties === null) {
    throw new Error('Invalid CDF entry: must have $type: "component" and $properties object');
  }
  saveGeneratedReviewComponent(sessionId, component, entry, wrapped ? keys[0] : component.key);
  return entry;
}

export function loadGeneratedReviewMetadata(
  sessionId: string,
  componentId: string,
): {
  metadata: ComponentReviewMetadata | null;
  rationale: ComponentRationale | null;
} {
  const db = openPipelineDb();
  let metadata: ComponentReviewMetadata | null = null;
  let rationale: ComponentRationale | null = null;
  try {
    try {
      metadata = loadComponentReviewMetadata(db, sessionId, componentId);
    } catch {
      metadata = null;
    }
    try {
      rationale = loadComponentRationale(db, sessionId, componentId);
    } catch {
      rationale = null;
    }
    return { metadata, rationale };
  } finally {
    db.close();
  }
}

export function refreshGeneratedReviewCycles(sessionId: string, components: GeneratedReviewEntry[]): StoredSlotCycle[] {
  const graph = buildComponentGraph(components.filter((component) => component.status !== 'rejected'));
  const cycles = findSlotCycles(graph);
  const next = cycles.map((cycle) => ({
    ...cycle,
    suggestedBreak: cycle.edges.length > 0 ? suggestCycleBreakEdge(cycle, cycles) : null,
  }));
  const db = openPipelineDb();
  try {
    if (JSON.stringify(loadSlotCycles(db, sessionId)) !== JSON.stringify(next)) {
      storeSlotCycles(db, sessionId, next);
    }
  } finally {
    db.close();
  }
  return next;
}
