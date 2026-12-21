import type { DatabaseSync } from 'node:sqlite';
import type { EvidenceValue } from '../../../../source-evidence/indexed-evidence/types.js';
import type { SealedCapturedSource } from './source-evidence-store/reader.js';
import { recordId } from './source-evidence-store/exact-codec.js';
import { requiredField } from './source-evidence-store/source-lookup.js';
import { signalId } from './shared/signal-id.js';

export const COMPONENT_SIGNAL_CATEGORIES = ['rejected-call', 'caller-unknown', 'composition-conflict'] as const;
export type ComponentSignalCategory = (typeof COMPONENT_SIGNAL_CATEGORIES)[number];
export type ComponentSignalCertainty = 'ambiguous' | 'unknown';

export interface ComponentSignalBody {
  category: ComponentSignalCategory;
  pointer: string;
  owner: { name: string; sourcePaths: readonly string[] };
  subject?: string;
  reason: string;
  certainty: ComponentSignalCertainty;
}

export interface ComponentSignalRow {
  componentId: string;
  signalId: string;
  category: ComponentSignalCategory;
  reason: string;
  certainty: ComponentSignalCertainty;
  subjectId: string | null;
  subjectName: string | null;
  pointer: string;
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
        const id = signalId(body.category, subject.id ?? subject.name, body.pointer);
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

export function* capturedComponentSignalBodies(reader: SealedCapturedSource): Generator<ComponentSignalBody> {
  const { codec } = reader;
  const text = (value: EvidenceValue, key: string): string | undefined => {
    const field = codec.field(value, key);
    const read = field === undefined ? undefined : codec.materialize(field);
    return typeof read === 'string' ? read : undefined;
  };
  for (const { value } of codec.entries(requiredField(codec, reader.observations, 'rejected'))) {
    const reason = text(value, 'reason')!;
    yield {
      category: 'rejected-call',
      pointer: recordId(value),
      owner: { name: text(value, 'parent')!, sourcePaths: [text(value, 'sourcePath')!] },
      subject: text(value, 'candidate')!,
      reason,
      certainty: reason === 'ambiguous-component' ? 'ambiguous' : 'unknown',
    };
  }
  const coverage = codec.field(reader.observations, 'callerCoverage');
  if (coverage !== undefined)
    for (const { value } of codec.entries(requiredField(codec, coverage, 'components'))) {
      if (text(value, 'outcome') !== 'unknown') continue;
      yield {
        category: 'caller-unknown',
        pointer: recordId(value),
        owner: { name: text(value, 'name')!, sourcePaths: [text(value, 'sourcePath')!] },
        reason: text(value, 'reason')!,
        certainty: 'unknown',
      };
    }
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
    `DELETE FROM component_signals WHERE session_id=? AND category IN (${COMPONENT_SIGNAL_CATEGORIES.map(() => '?').join(',')})`,
  ).run(sessionId, ...COMPONENT_SIGNAL_CATEGORIES);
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

export function storeCapturedComponentSignals(db: DatabaseSync, sessionId: string, reader: SealedCapturedSource): void {
  const components = db
    .prepare('SELECT component_id AS componentId, name, source AS sourcePath FROM raw_components WHERE session_id=?')
    .all(sessionId) as unknown as SignalComponent[];
  replaceComponentSignals(
    db,
    sessionId,
    reader.codec.withStableCache(() => componentSignalRows(capturedComponentSignalBodies(reader), components)),
  );
}

export function prepareReferenceSignalWrite(
  db: DatabaseSync,
): (sessionId: string, componentId: string, slotName: string, name: string) => void {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO component_signals
       (session_id, component_id, signal_id, category, reason, certainty, subject_name, pointer)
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
      "DELETE FROM component_signals WHERE session_id = ? AND component_id = ? AND category = 'reference' AND pointer = ?",
    ).run(sessionId, componentId, slotName);
}
