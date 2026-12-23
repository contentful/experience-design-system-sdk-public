import type { DatabaseSync } from 'node:sqlite';
import {
  deriveEditableRepresentationPlans,
  jsonValueIssue,
  type CDFComponentEntry,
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
import type { SourceTypeGraphFiles } from './source-type-graphs.js';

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
): RepresentationPlan {
  const plan = deriveEditableRepresentationPlans(storedPropertyModel(source, componentId, name), {
    ...(selection?.edits ? { modelEdits: selection.edits } : {}),
    ...(selection?.renames ? { modelRenames: selection.renames } : {}),
  }).find((candidate) => candidate.kind === 'component-model');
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
): DerivedModelPlan {
  const source = loadStoredPropSource(db, sessionId, files, componentId, name);
  const candidateId = modelCandidateId(source);
  const selection = loadModelSelection(db, sessionId, componentId, name);
  if (selection && selection.candidateId !== candidateId)
    throw new Error('Saved model selection names a candidate this input no longer offers; select again');
  return { candidateId, selected: !!selection, plan: derive(source, componentId, name, selection) };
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

export function loadTakenComponentNames(db: DatabaseSync, sessionId: string, exceptComponentId: string): Set<string> {
  const keys = db
    .prepare(`SELECT ${exportKeySql('r')} AS key FROM raw_components r WHERE r.session_id = ?`)
    .all(sessionId) as Array<{ key: string }>;
  const renames = db
    .prepare(
      'SELECT renames_json FROM model_selections WHERE session_id = ? AND component_id != ? AND renames_json IS NOT NULL',
    )
    .all(sessionId, exceptComponentId) as Array<{ renames_json: string }>;
  return new Set([
    ...keys.map((row) => row.key),
    ...renames.flatMap((row) => Object.values(JSON.parse(row.renames_json) as Record<string, string>)),
  ]);
}

export function mergeModelSelection(
  db: DatabaseSync,
  sessionId: string,
  files: SourceTypeGraphFiles,
  componentId: string,
  name: string,
  proposed: ModelSelection,
): void {
  const saved = loadModelSelection(db, sessionId, componentId, name);
  const kept = saved?.candidateId === proposed.candidateId ? saved : undefined;
  saveModelSelection(db, sessionId, files, componentId, name, {
    candidateId: proposed.candidateId,
    edits: { ...proposed.edits, ...kept?.edits },
    renames: { ...proposed.renames, ...kept?.renames },
  });
}
