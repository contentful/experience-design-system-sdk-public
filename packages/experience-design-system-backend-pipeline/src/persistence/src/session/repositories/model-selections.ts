import type { DatabaseSync } from 'node:sqlite';
import {
  attachComponentModelPlan,
  cloneJson,
  deriveEditableRepresentationPlans,
  jsonEqual,
  jsonValueIssue,
  modelPlanSelection,
  type CDFComponentEntry,
  type ModelBinding,
  type PropertyModel,
  type RepresentationPlan,
} from '@contentful/experience-design-system-types';
import {
  loadStoredPropSource,
  offersModel,
  storedPropertyModel,
  type StoredPropSource,
  type StoredRepresentationCandidates,
} from './representation-candidates.js';
import { exportKeySql } from './remote-bindings.js';
import { boundGraphFiles, type SourceTypeGraphFiles } from './source-type-graphs.js';
import { openCapturedSource } from './source-evidence-store/reader.js';
import { withTransaction } from './shared/with-transaction.js';

export const MODEL_SELECTIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS model_selections (
  session_id   TEXT NOT NULL,
  component_id TEXT NOT NULL,
  prop_name    TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  edits_json   TEXT,
  renames_json TEXT,
  PRIMARY KEY (session_id, component_id, prop_name),
  FOREIGN KEY (session_id, component_id, prop_name) REFERENCES raw_props(session_id, component_id, name) ON DELETE CASCADE
) WITHOUT ROWID;
`;

export interface ModelSelection {
  candidateId: string;
  edits?: Record<string, CDFComponentEntry>;
  renames?: Record<string, string>;
}

export type ModelDecision = Pick<PropertyModel, 'category' | 'description'>;

export interface DerivedModelPlan {
  candidateId: string;
  selected: boolean;
  plan: RepresentationPlan;
}

function modelCandidateId(source: StoredPropSource): string {
  const strategies = source.stored.candidates.map((candidate) => candidate.strategy);
  if (strategies.includes('native') && strategies.includes('component-model'))
    throw new Error('Stored candidates offer native beside a model; re-run extraction');
  const candidate = source.stored.candidates.find((stored) => stored.strategy === 'component-model');
  if (!candidate)
    throw new Error(
      strategies.length
        ? 'No model for this input: its stored candidates offer native only'
        : 'No model for this input: it has no stored representation candidate',
    );
  return candidate.id;
}

function derive(
  source: StoredPropSource,
  componentId: string,
  name: string,
  selection: ModelSelection | undefined,
  decision: ModelDecision = {},
): RepresentationPlan {
  const plan = deriveEditableRepresentationPlans(
    { ...storedPropertyModel(source, componentId, name), ...decision },
    {
      ...(selection?.edits ? { modelEdits: selection.edits } : {}),
      ...(selection?.renames ? { modelRenames: selection.renames } : {}),
    },
  ).find((candidate) => candidate.kind === 'component-model');
  if (!plan) throw new Error('Model plan unavailable for this input');
  return plan;
}

function loadModelSelection(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
  name: string,
): ModelSelection | undefined {
  const row = db
    .prepare(
      'SELECT candidate_id, edits_json, renames_json FROM model_selections WHERE session_id = ? AND component_id = ? AND prop_name = ?',
    )
    .get(sessionId, componentId, name) as
    | { candidate_id: string; edits_json: string | null; renames_json: string | null }
    | undefined;
  if (!row) return undefined;
  return {
    candidateId: row.candidate_id,
    ...(row.edits_json === null ? {} : { edits: JSON.parse(row.edits_json) as ModelSelection['edits'] }),
    ...(row.renames_json === null ? {} : { renames: JSON.parse(row.renames_json) as ModelSelection['renames'] }),
  };
}

export function deriveModelPlan(
  db: DatabaseSync,
  sessionId: string,
  files: SourceTypeGraphFiles,
  componentId: string,
  name: string,
  decision?: ModelDecision,
): DerivedModelPlan {
  const source = loadStoredPropSource(db, sessionId, files, componentId, name);
  const candidateId = modelCandidateId(source);
  const selection = loadModelSelection(db, sessionId, componentId, name);
  if (selection && selection.candidateId !== candidateId)
    throw new Error('Saved model selection names a candidate this input no longer offers; select again');
  return { candidateId, selected: !!selection, plan: derive(source, componentId, name, selection, decision) };
}

export function saveModelSelection(
  db: DatabaseSync,
  sessionId: string,
  files: SourceTypeGraphFiles,
  componentId: string,
  name: string,
  selection: ModelSelection,
): void {
  const source = loadStoredPropSource(db, sessionId, files, componentId, name);
  if (selection.candidateId !== modelCandidateId(source))
    throw new Error('Selection does not name the stored model candidate of this input');
  const unsafe = jsonValueIssue({ edits: selection.edits ?? null, renames: selection.renames ?? null });
  if (unsafe) throw new Error(`Model selection is not plain JSON: ${unsafe.message}`);
  derive(source, componentId, name, selection);
  db.prepare(
    `INSERT INTO model_selections (session_id, component_id, prop_name, candidate_id, edits_json, renames_json)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (session_id, component_id, prop_name) DO UPDATE SET
       candidate_id = excluded.candidate_id, edits_json = excluded.edits_json, renames_json = excluded.renames_json`,
  ).run(
    sessionId,
    componentId,
    name,
    selection.candidateId,
    selection.edits ? JSON.stringify(selection.edits) : null,
    selection.renames ? JSON.stringify(selection.renames) : null,
  );
}

export interface ModelInput {
  componentId: string;
  name: string;
  stale: boolean;
}

export function loadModelInputs(db: DatabaseSync, sessionId: string): ModelInput[] {
  return (
    db
      .prepare(
        `SELECT component_id, name, representation_candidates_json FROM raw_props
         WHERE session_id = ? AND representation_candidates_json LIKE '%"component-model"%' ORDER BY component_id, position`,
      )
      .all(sessionId) as Array<{ component_id: string; name: string; representation_candidates_json: string }>
  ).flatMap((row): ModelInput[] => {
    const stored = JSON.parse(row.representation_candidates_json) as StoredRepresentationCandidates;
    if (offersModel(stored)) return [{ componentId: row.component_id, name: row.name, stale: false }];
    return stored.candidates.some((candidate) => candidate.strategy === 'component-model')
      ? [{ componentId: row.component_id, name: row.name, stale: true }]
      : [];
  });
}

const inputKey = (componentId: string, name: string): string => `${componentId}\u0000${name}`;

function savedModelInputs(db: DatabaseSync, sessionId: string): Set<string> {
  return new Set(
    (
      db.prepare('SELECT component_id, prop_name FROM model_selections WHERE session_id = ?').all(sessionId) as Array<{
        component_id: string;
        prop_name: string;
      }>
    ).map((row) => inputKey(row.component_id, row.prop_name)),
  );
}

export function countSavedModelInputs(db: DatabaseSync, sessionId: string, inputs: readonly ModelInput[]): number {
  const saved = savedModelInputs(db, sessionId);
  return inputs.filter((input) => saved.has(inputKey(input.componentId, input.name))).length;
}

export interface ComponentModels {
  plans: Map<string, DerivedModelPlan>;
  warnings: string[];
}

export function deriveGenerationModels(
  db: DatabaseSync,
  sessionId: string,
  files: SourceTypeGraphFiles | { unavailable: string },
  inputs: readonly ModelInput[],
): Map<string, ComponentModels> {
  const saved = savedModelInputs(db, sessionId);
  const byComponent = new Map<string, ComponentModels>();
  for (const input of inputs) {
    let models = byComponent.get(input.componentId);
    if (!models) byComponent.set(input.componentId, (models = { plans: new Map(), warnings: [] }));
    const held = (reason: string) => models.warnings.push(`model for '${input.name}' not used: ${reason}`);
    if (input.stale) held('Stored candidates offer native beside a model; re-run extraction');
    else if (!saved.has(inputKey(input.componentId, input.name))) held('it was not named');
    else if ('unavailable' in files) held(`captured source unavailable (${files.unavailable})`);
    else
      try {
        const derived = deriveModelPlan(db, sessionId, files, input.componentId, input.name);
        if (derived.plan.sdkValid) models.plans.set(input.name, derived);
        else held(derived.plan.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; '));
      } catch (error) {
        held(error instanceof Error ? error.message : String(error));
      }
  }
  return byComponent;
}

export function loadTakenComponentNames(db: DatabaseSync, sessionId: string): Set<string> {
  const keys = db
    .prepare(`SELECT ${exportKeySql('r')} AS key FROM raw_components r WHERE r.session_id = ?`)
    .all(sessionId) as Array<{ key: string }>;
  const renames = db
    .prepare('SELECT renames_json FROM model_selections WHERE session_id = ? AND renames_json IS NOT NULL')
    .all(sessionId) as Array<{ renames_json: string }>;
  return new Set([
    ...keys.map((row) => row.key),
    ...renames.flatMap((row) => Object.values(JSON.parse(row.renames_json) as Record<string, string>)),
  ]);
}

export function modelSlotNames(entry: CDFComponentEntry): Set<string> {
  return new Set(Object.values(entry.$representationPlans ?? {}).flatMap((plan) => plan.attachment?.slot ?? []));
}

export class ModelAttachError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelAttachError';
  }
}

export function attachGeneratedModels<T extends { componentId: string; entry: CDFComponentEntry }>(
  db: DatabaseSync,
  sessionId: string,
  components: readonly T[],
  files?: SourceTypeGraphFiles,
): void {
  if (!components.length) return;
  const owners = new Map(components.map((component) => [component.componentId, component]));
  const rows = db
    .prepare(
      `SELECT DISTINCT l.parent_id, l.slot_name, p.cdf_category, p.description, p.position
       FROM component_links l
       JOIN raw_props p ON p.session_id = l.session_id AND p.component_id = l.parent_id AND p.name = l.slot_name
       WHERE l.session_id = ? AND l.kind = 'model' AND l.parent_id IN (SELECT value FROM json_each(?))
       ORDER BY l.parent_id, p.position`,
    )
    .all(sessionId, JSON.stringify([...owners.keys()])) as Array<{
    parent_id: string;
    slot_name: string;
    cdf_category: ModelDecision['category'] | null;
    description: string | null;
  }>;
  if (!rows.length) return;
  const opened = files ? undefined : openCapturedSource(db, sessionId);
  if (opened && opened.readiness !== 'ready')
    throw new Error(`Generated models need the captured source, which is unavailable (${opened.reason})`);
  const graphFiles = files ?? boundGraphFiles(opened!.authority);
  try {
    for (const row of rows) {
      const owner = owners.get(row.parent_id)!;
      try {
        const { plan } = deriveModelPlan(db, sessionId, graphFiles, row.parent_id, row.slot_name, {
          ...(row.cdf_category === null ? {} : { category: row.cdf_category }),
          ...(row.description === null ? {} : { description: row.description }),
        });
        owner.entry = attachComponentModelPlan(owner.entry, plan);
      } catch (error) {
        throw new ModelAttachError(
          `Model for '${row.slot_name}' cannot be attached: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } finally {
    if (opened?.readiness === 'ready') opened.authority.close();
  }
}

interface ModelOwner {
  componentId: string;
  prop: string;
}

function modelOwner(binding: ModelBinding): ModelOwner {
  const parsed = JSON.parse(binding.propertyId) as unknown;
  if (!Array.isArray(parsed) || parsed[0] !== binding.componentId || typeof parsed[1] !== 'string')
    throw new Error('Model binding names no owner property');
  return { componentId: binding.componentId, prop: parsed[1] };
}

function setDescription(target: { $description?: string }, description: string | undefined): void {
  if (description) target.$description = description;
  else delete target.$description;
}

const sameNames = (left: object = {}, right: object = {}): boolean =>
  jsonEqual(Object.keys(left).sort(), Object.keys(right).sort());

function reviewedModelEntry(base: CDFComponentEntry, draft: CDFComponentEntry): CDFComponentEntry {
  if (!sameNames(base.$properties, draft.$properties) || !sameNames(base.$slots, draft.$slots))
    throw new Error(
      'A model keeps the fields and slots of its source type; only its name, descriptions and field categories can change',
    );
  const entry = cloneJson(base);
  setDescription(entry, draft.$description);
  for (const [name, field] of Object.entries(draft.$properties)) {
    const target = entry.$properties[name]!;
    if (field.$type !== target.$type || !!field.$required !== !!target.$required)
      throw new Error(`Model field '${name}' keeps its source type and requiredness`);
    target.$category = field.$category;
    setDescription(target, field.$description);
  }
  for (const [name, slot] of Object.entries(draft.$slots ?? {}))
    setDescription(entry.$slots![name]!, slot.$description);
  return entry;
}

export function saveReviewedModel(
  db: DatabaseSync,
  sessionId: string,
  model: { originalKey: string; key: string; binding: ModelBinding },
  draft: CDFComponentEntry,
): void {
  const owner = modelOwner(model.binding);
  const opened = openCapturedSource(db, sessionId);
  if (opened.readiness !== 'ready')
    throw new Error(`Editing a model needs the captured source, which is unavailable (${opened.reason})`);
  try {
    const files = boundGraphFiles(opened.authority);
    const { candidateId, plan } = deriveModelPlan(db, sessionId, files, owner.componentId, owner.prop);
    const { edits, renames } = modelPlanSelection(plan);
    const base = edits[model.originalKey];
    if (!base) throw new Error(`Model ${model.key} is no longer part of its owner's plan; reload review`);
    edits[model.originalKey] = reviewedModelEntry(base, draft);
    if (model.key !== renames[model.originalKey]) {
      const own = new Set(Object.values(renames));
      if (loadTakenComponentNames(db, sessionId).has(model.key) && !own.has(model.key))
        throw new Error(`Component name '${model.key}' is already taken`);
      renames[model.originalKey] = model.key;
    }
    withTransaction(db, () => {
      saveModelSelection(db, sessionId, files, owner.componentId, owner.prop, { candidateId, edits, renames });
      db.prepare(
        `UPDATE component_links SET decided_by = 'user'
         WHERE session_id = ? AND parent_id = ? AND kind = 'model' AND slot_name = ?`,
      ).run(sessionId, owner.componentId, plan.attachment!.slot);
    });
  } finally {
    opened.authority.close();
  }
}

export function storeReviewedModelSlots(
  db: DatabaseSync,
  sessionId: string,
  ownerId: string,
  entry: CDFComponentEntry,
): Set<string> {
  const rows = db
    .prepare(
      `SELECT DISTINCT l.slot_name, p.description FROM component_links l
       JOIN raw_props p ON p.session_id = l.session_id AND p.component_id = l.parent_id AND p.name = l.slot_name
       WHERE l.session_id = ? AND l.parent_id = ? AND l.kind = 'model'`,
    )
    .all(sessionId, ownerId) as Array<{ slot_name: string; description: string | null }>;
  for (const { slot_name: slot, description } of rows) {
    const reviewed = entry.$slots?.[slot];
    if (!reviewed) {
      db.prepare(
        `DELETE FROM components WHERE session_id = ? AND component_id IN (
           SELECT child_id FROM component_links WHERE session_id = ? AND parent_id = ? AND kind = 'model' AND slot_name = ?)`,
      ).run(sessionId, sessionId, ownerId, slot);
      db.prepare(
        `UPDATE raw_props SET cdf_type = 'string', cdf_category = 'unattached', cdf_token_kind = NULL, cdf_structure = NULL, required = 0
         WHERE session_id = ? AND component_id = ? AND name = ?`,
      ).run(sessionId, ownerId, slot);
      continue;
    }
    const next = reviewed.$description ?? null;
    if (next === description) continue;
    db.prepare('UPDATE raw_props SET description = ? WHERE session_id = ? AND component_id = ? AND name = ?').run(
      next,
      sessionId,
      ownerId,
      slot,
    );
    db.prepare(
      `UPDATE component_links SET decided_by = 'user'
       WHERE session_id = ? AND parent_id = ? AND kind = 'model' AND slot_name = ?`,
    ).run(sessionId, ownerId, slot);
  }
  return new Set(rows.map((row) => row.slot_name));
}
