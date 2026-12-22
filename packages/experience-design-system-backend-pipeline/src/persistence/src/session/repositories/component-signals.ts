import type { DatabaseSync } from 'node:sqlite';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import type { EvidenceValue } from '../../../../source-evidence/indexed-evidence/types.js';
import type { SealedCapturedSource } from './source-evidence-store/reader.js';
import { recordId } from './source-evidence-store/exact-codec.js';
import { requiredField } from './source-evidence-store/source-lookup.js';
import { signalId } from './shared/signal-id.js';
import { exportKeySql } from './remote-bindings.js';
import type {
  SourceCallerCoverage,
  SourceCallSiteRejection,
} from '../../../../steps/composition/src/helpers/edges/source-call-site-evidence.js';
import {
  storedReferenceIndex,
  type SourceReferenceIndex,
  type StoredSourceReferenceIndex,
} from '../../../../steps/extraction/src/types/source-references.js';

export const CAPTURED_SIGNAL_CATEGORIES = [
  'rejected-call',
  'caller-unknown',
  'composition-conflict',
  'observation',
  'omission',
] as const;
export const COMPONENT_SIGNAL_CATEGORIES = [...CAPTURED_SIGNAL_CATEGORIES, 'reference', 'binding'] as const;
export type ComponentSignalCategory = (typeof COMPONENT_SIGNAL_CATEGORIES)[number];
export type ComponentSignalCertainty = 'ambiguous' | 'unknown';

export const componentSignalsTableSql = (table: string): string => `
CREATE TABLE IF NOT EXISTS ${table} (
  session_id    TEXT NOT NULL,
  component_id  TEXT NOT NULL,
  signal_id     TEXT NOT NULL,
  category      TEXT NOT NULL,
  reason        TEXT NOT NULL,
  certainty     TEXT NOT NULL,
  subject_id    TEXT,
  subject_name  TEXT,
  slot_name     TEXT,
  pointer       TEXT,
  resolved_by   TEXT,
  PRIMARY KEY (session_id, component_id, signal_id),
  FOREIGN KEY (session_id, component_id) REFERENCES components(session_id, component_id) ON DELETE CASCADE
) WITHOUT ROWID;
`;

export interface ComponentSignalBody {
  category: (typeof CAPTURED_SIGNAL_CATEGORIES)[number];
  pointer: string | null;
  owner: { name: string; sourcePaths: readonly string[] };
  subject?: string;
  reason: string;
  certainty: ComponentSignalCertainty;
}

export type CapturedSignalStatus = Omit<ComponentSignalBody, 'pointer'> & {
  path: ReadonlyArray<string | number> | null;
};

export interface CapturedObservationStatus {
  referenceIndexes: StoredSourceReferenceIndex[];
  statuses: CapturedSignalStatus[];
}

export function splitCapturedObservationStatus(input: {
  rejected: readonly SourceCallSiteRejection[];
  callerCoverage?: SourceCallerCoverage;
  referenceIndexes: readonly SourceReferenceIndex[];
  owners: ReadonlyMap<string, { componentId: string; name: string; source: string }>;
}): CapturedObservationStatus {
  const statuses: CapturedSignalStatus[] = [];
  const indexPositions = new Map<string, number>();
  const referencePaths = new Map<string, ReadonlyArray<string | number>>();
  input.referenceIndexes.forEach((index, position) => {
    indexPositions.set(index.componentDeclarationId, position);
    index.references.forEach((reference, ordinal) =>
      referencePaths.set(reference.id, ['referenceIndexes', position, 'references', ordinal]),
    );
  });
  for (const { reason, referenceId, parent, candidate, sourcePath } of input.rejected) {
    const path = referenceId === null ? undefined : referencePaths.get(referenceId);
    if (!path) throw new Error('Rejected call has no stored reference');
    statuses.push({
      category: 'rejected-call',
      path,
      owner: { name: parent, sourcePaths: [sourcePath] },
      subject: candidate,
      reason,
      certainty: reason === 'ambiguous-component' ? 'ambiguous' : 'unknown',
    });
  }
  for (const component of input.callerCoverage?.components ?? []) {
    if (component.outcome !== 'unknown') continue;
    const position =
      component.componentDeclarationId === null ? null : indexPositions.get(component.componentDeclarationId);
    if (position === undefined) throw new Error('Caller coverage names a reference index that is not stored');
    statuses.push({
      category: 'caller-unknown',
      path: position === null ? null : ['referenceIndexes', position],
      owner: { name: component.name, sourcePaths: [component.sourcePath] },
      reason: component.reason,
      certainty: 'unknown',
    });
  }
  const referenceIndexes = input.referenceIndexes.map((index, position) => {
    const owner = input.owners.get(index.componentDeclarationId);
    if (!owner) throw new Error('Reference index has no owning component');
    const stored = storedReferenceIndex(index, owner.componentId);
    for (const reason of stored.omissions)
      statuses.push({
        category: 'omission',
        path: ['referenceIndexes', position],
        owner: { name: owner.name, sourcePaths: [owner.source] },
        reason,
        certainty: 'unknown',
      });
    for (const item of stored.reasons)
      for (const reason of item.reasons)
        statuses.push({
          category: 'observation',
          path: ['referenceIndexes', position, ...item.path],
          owner: { name: owner.name, sourcePaths: [owner.source] },
          reason,
          certainty: 'unknown',
        });
    return stored.index;
  });
  return { referenceIndexes, statuses };
}

export interface ComponentSignalRow {
  componentId: string;
  signalId: string;
  category: ComponentSignalCategory;
  reason: string;
  certainty: ComponentSignalCertainty;
  subjectId: string | null;
  subjectName: string | null;
  pointer: string | null;
}

export interface SignalComponent {
  componentId: string;
  name: string;
  sourcePath: string;
}

export function componentSignalRows(
  bodies: Iterable<ComponentSignalBody>,
  components: readonly SignalComponent[],
): ComponentSignalRow[] {
  const byName = new Map<string, SignalComponent[]>();
  for (const component of components) byName.set(component.name, [...(byName.get(component.name) ?? []), component]);
  const rows = new Map<string, ComponentSignalRow>();
  for (const body of bodies) {
    const named = byName.get(body.owner.name) ?? [];
    const located = named.filter((component) => body.owner.sourcePaths.includes(component.sourcePath));
    const owners = located.length ? located : named;
    const subjects: Array<{ id: string | null; name: string | null }> =
      body.subject === undefined
        ? [{ id: null, name: null }]
        : (byName.get(body.subject)?.map((component) => ({ id: component.componentId, name: null })) ?? [
            { id: null, name: body.subject },
          ]);
    for (const owner of owners)
      for (const subject of subjects) {
        const id = signalId(body.category, subject.id ?? subject.name, `${body.pointer}:${body.reason}`);
        rows.set(JSON.stringify([owner.componentId, id]), {
          componentId: owner.componentId,
          signalId: id,
          category: body.category,
          reason: body.reason,
          certainty: body.certainty,
          subjectId: subject.id,
          subjectName: subject.name,
          pointer: body.pointer,
        });
      }
  }
  return [...rows.values()];
}

function capturedBodyAt(reader: SealedCapturedSource): (path: ReadonlyArray<string | number>) => EvidenceValue {
  const { codec } = reader;
  const children = new Map<string, Map<string, EvidenceValue>>();
  const child = (value: EvidenceValue, key: string | number): EvidenceValue => {
    const id = recordId(value);
    let entries = children.get(id);
    if (!entries) {
      entries = new Map([...codec.entries(value)].map((entry) => [entry.key, entry.value]));
      children.set(id, entries);
    }
    const found = entries.get(String(key));
    if (found === undefined) throw new Error('Missing captured source entry');
    return found;
  };
  return (path) => path.reduce<EvidenceValue>(child, reader.observations);
}

export function* capturedComponentSignalBodies(
  reader: SealedCapturedSource,
  statuses: readonly CapturedSignalStatus[],
): Generator<ComponentSignalBody> {
  const { codec } = reader;
  const text = (value: EvidenceValue, key: string): string | undefined => {
    const field = codec.field(value, key);
    const read = field === undefined ? undefined : codec.materialize(field);
    return typeof read === 'string' ? read : undefined;
  };
  const bodyAt = capturedBodyAt(reader);
  for (const { path, ...status } of statuses) yield { ...status, pointer: path && recordId(bodyAt(path)) };
  const composition = codec.field(reader.observations, 'composition');
  if (composition !== undefined)
    for (const { value } of codec.entries(requiredField(codec, composition, 'conflicts'))) {
      const sourcePaths: string[] = [];
      for (const claim of codec.entries(requiredField(codec, value, 'claims'))) {
        const source = codec.field(claim.value, 'source');
        const path = source === undefined ? undefined : text(source, 'path');
        if (path !== undefined) sourcePaths.push(path);
      }
      yield {
        category: 'composition-conflict',
        pointer: recordId(value),
        owner: { name: text(value, 'parent')!, sourcePaths },
        subject: text(value, 'child')!,
        reason: 'multiple-slot-claims',
        certainty: 'ambiguous',
      };
    }
}

export function replaceComponentSignals(
  db: DatabaseSync,
  sessionId: string,
  rows: readonly ComponentSignalRow[],
): void {
  db.prepare(
    `DELETE FROM component_signals WHERE session_id=? AND category IN (${CAPTURED_SIGNAL_CATEGORIES.map(() => '?').join(',')})`,
  ).run(sessionId, ...CAPTURED_SIGNAL_CATEGORIES);
  const insert = db.prepare(
    `INSERT INTO component_signals
       (session_id, component_id, signal_id, category, reason, certainty, subject_id, subject_name, pointer)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows)
    insert.run(
      sessionId,
      row.componentId,
      row.signalId,
      row.category,
      row.reason,
      row.certainty,
      row.subjectId,
      row.subjectName,
      row.pointer,
    );
}

export function storeCapturedComponentSignals(
  db: DatabaseSync,
  sessionId: string,
  reader: SealedCapturedSource,
  statuses: readonly CapturedSignalStatus[],
): void {
  const components = db
    .prepare('SELECT component_id AS componentId, name, source AS sourcePath FROM raw_components WHERE session_id=?')
    .all(sessionId) as unknown as SignalComponent[];
  replaceComponentSignals(
    db,
    sessionId,
    reader.codec.withStableCache(() =>
      componentSignalRows(capturedComponentSignalBodies(reader, statuses), components),
    ),
  );
}

export function prepareReferenceSignalWrite(
  db: DatabaseSync,
): (sessionId: string, componentId: string, slotName: string, name: string) => void {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO component_signals
       (session_id, component_id, signal_id, category, reason, certainty, subject_name, slot_name)
     VALUES (?, ?, ?, 'reference', 'unknown-slot-child', 'unknown', ?, ?)`,
  );
  return (sessionId, componentId, slotName, name) => {
    insert.run(sessionId, componentId, signalId('reference', name, slotName), name, slotName);
  };
}

export function deleteReferenceSignals(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
  slotName?: string,
): void {
  if (slotName === undefined)
    db.prepare(
      "DELETE FROM component_signals WHERE session_id = ? AND component_id = ? AND category = 'reference'",
    ).run(sessionId, componentId);
  else
    db.prepare(
      "DELETE FROM component_signals WHERE session_id = ? AND component_id = ? AND category = 'reference' AND slot_name = ?",
    ).run(sessionId, componentId, slotName);
}

export interface UnresolvedSlotChild {
  componentId: string;
  key: string;
  slotName: string;
  name: string;
}

export function loadUnresolvedSlotChildren(db: DatabaseSync, sessionId: string): UnresolvedSlotChild[] {
  return db
    .prepare(
      `SELECT s.component_id AS componentId, ${exportKeySql('p')} AS key, s.slot_name AS slotName, s.subject_name AS name
       FROM component_signals s
       JOIN raw_components p ON p.session_id = s.session_id AND p.component_id = s.component_id
       WHERE s.session_id = ? AND s.category = 'reference' AND p.status = 'generated'
       ORDER BY p.name, s.slot_name, s.subject_name`,
    )
    .all(sessionId) as unknown as UnresolvedSlotChild[];
}

export function withUnresolvedSlotChildren<T extends { key: string; entry: CDFComponentEntry }>(
  components: readonly T[],
  unresolved: readonly Pick<UnresolvedSlotChild, 'key' | 'slotName' | 'name'>[],
): T[] {
  if (unresolved.length === 0) return [...components];
  return components.map((component) => {
    const held = unresolved.filter((child) => child.key === component.key);
    if (held.length === 0) return component;
    const $slots = { ...component.entry.$slots };
    for (const { slotName, name } of held) {
      const slot = $slots[slotName] ?? {};
      $slots[slotName] = { ...slot, $allowedComponents: [...(slot.$allowedComponents ?? []), name] };
    }
    return { ...component, entry: { ...component.entry, $slots } };
  });
}
