import type { DatabaseSync } from 'node:sqlite';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import type { GenerationIssue } from '@contentful/experience-design-system-types/handoff';
import { signalId } from './shared/signal-id.js';
import { exportKeySql } from './remote-bindings.js';
import { withTransaction } from './shared/with-transaction.js';

const HOLD_SIGNAL = "category = 'hold'";

function prepareSignalWrite(
  db: DatabaseSync,
  category: 'review' | 'hold' | 'forward',
): (sessionId: string, componentId: string, reason: string, pointer: string | null) => void {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO component_signals (session_id, component_id, signal_id, category, reason, certainty, pointer)
     VALUES (?, ?, ?, ?, ?, 'unknown', ?)`,
  );
  return (sessionId, componentId, reason, pointer) =>
    insert.run(sessionId, componentId, signalId(category, null, `${pointer}:${reason}`), category, reason, pointer);
}

export function prepareReviewSignalWrite(
  db: DatabaseSync,
): (sessionId: string, componentId: string, reason: string) => void {
  const write = prepareSignalWrite(db, 'review');
  return (sessionId, componentId, reason) => write(sessionId, componentId, reason, null);
}

export function replaceForwardWarnings(
  db: DatabaseSync,
  sessionId: string,
  componentIds: readonly string[],
  warnings: ReadonlyArray<{ componentId: string; reason: string }>,
): void {
  const write = prepareSignalWrite(db, 'forward');
  withTransaction(db, () => {
    db.prepare(
      `DELETE FROM component_signals WHERE session_id = ? AND category = 'forward'
       AND component_id IN (SELECT value FROM json_each(?))`,
    ).run(sessionId, JSON.stringify(componentIds));
    for (const warning of warnings) write(sessionId, warning.componentId, warning.reason, null);
  });
}

export function clearHoldSignal(db: DatabaseSync, sessionId: string, componentId: string): void {
  db.prepare(`DELETE FROM component_signals WHERE session_id = ? AND component_id = ? AND ${HOLD_SIGNAL}`).run(
    sessionId,
    componentId,
  );
}

export function readHeldDraft(serialized: string): CDFComponentEntry {
  return JSON.parse(serialized) as CDFComponentEntry;
}

export function withHeldModelPlans(
  entry: CDFComponentEntry,
  stored: CDFComponentEntry['$representationPlans'],
): CDFComponentEntry {
  if (entry.$representationPlans) return entry;
  const plans = Object.entries(stored ?? {}).filter(
    ([, plan]) => plan.attachment && entry.$slots?.[plan.attachment.slot],
  );
  return plans.length ? { ...entry, $representationPlans: Object.fromEntries(plans) } : entry;
}

export function holdComponent(
  db: DatabaseSync,
  sessionId: string,
  componentId: string,
  hold: { draft: CDFComponentEntry; reason: string; callId: string | null },
): void {
  db.prepare("UPDATE raw_components SET status = 'held', cdf_schema = ? WHERE session_id = ? AND component_id = ?").run(
    JSON.stringify(hold.draft),
    sessionId,
    componentId,
  );
  clearHoldSignal(db, sessionId, componentId);
  prepareSignalWrite(db, 'hold')(sessionId, componentId, hold.reason, hold.callId);
}

export interface ReleasedComponent {
  componentId: string;
  key: string;
  entry: CDFComponentEntry;
}

export function releaseHeldComponents(
  db: DatabaseSync,
  sessionId: string,
  componentIds: readonly string[],
): ReleasedComponent[] {
  const ids = JSON.stringify(componentIds);
  const held = db
    .prepare(
      `SELECT c.component_id, ${exportKeySql('c')} AS key, c.cdf_schema FROM raw_components c
       WHERE c.session_id = ? AND c.status = 'held' AND c.component_id IN (SELECT value FROM json_each(?))`,
    )
    .all(sessionId, ids) as Array<{ component_id: string; key: string; cdf_schema: string }>;
  db.prepare(
    `UPDATE raw_components SET status = 'generated', cdf_schema = NULL
     WHERE session_id = ? AND status = 'held' AND component_id IN (SELECT value FROM json_each(?))`,
  ).run(sessionId, ids);
  db.prepare(
    `UPDATE component_signals SET resolved_by = 'review'
     WHERE session_id = ? AND ${HOLD_SIGNAL} AND component_id IN (SELECT value FROM json_each(?))`,
  ).run(sessionId, ids);
  return held.map((row) => ({ componentId: row.component_id, key: row.key, entry: readHeldDraft(row.cdf_schema) }));
}

export type StoredGenerationIssue = GenerationIssue & { componentId: string };

export function loadHeldComponentIssues(db: DatabaseSync, sessionId: string): StoredGenerationIssue[] {
  return db
    .prepare(
      `SELECT c.component_id AS componentId, c.name AS componentName, s.reason AS error
       FROM raw_components c
       JOIN component_signals s ON s.session_id = c.session_id AND s.component_id = c.component_id
         AND s.${HOLD_SIGNAL}
       WHERE c.session_id = ? AND c.status = 'held'
       ORDER BY c.rowid`,
    )
    .all(sessionId) as unknown as StoredGenerationIssue[];
}
