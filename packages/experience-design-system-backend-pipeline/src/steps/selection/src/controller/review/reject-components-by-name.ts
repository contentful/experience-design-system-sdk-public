import { readFile } from 'node:fs/promises';
import { openPipelineDb, rejectGeneratedComponents } from '../../../../../persistence/src/session/repositories/db.js';
import { exportKeySql } from '../../../../../persistence/src/session/repositories/remote-bindings.js';
import { getRefineArtifactsRoot } from '../../../../../persistence/src/review-session/repositories/review-artifacts-root.js';
import { getRefineSessionPaths } from '../../../../../persistence/src/review-session/repositories/review-session-paths.js';
import { saveReviewState } from '../../../../../persistence/src/review-session/repositories/save-review-state.js';
import type { ReviewSessionSnapshot } from '../../../../../persistence/src/review-session/types/review-session.js';

export function localNamesByExportKey(sessionId: string, keys: readonly string[]): Map<string, string[]> {
  const names = new Map<string, string[]>();
  if (keys.length === 0) return names;
  const db = openPipelineDb();
  try {
    const rows = db
      .prepare(
        `SELECT key, name FROM (
           SELECT ${exportKeySql('c')} AS key, c.name, c.rowid AS position FROM raw_components c
           WHERE c.session_id = ? AND c.status = 'generated'
         ) WHERE key IN (${keys.map(() => '?').join(',')}) ORDER BY position`,
      )
      .all(sessionId, ...keys) as Array<{ key: string; name: string }>;
    for (const { key, name } of rows) names.set(key, [...(names.get(key) ?? []), name]);
  } finally {
    db.close();
  }
  return names;
}

/**
 * Exclude components whose names appear in `names` from the next preview/push.
 * Used by the wizard's "skip and retry" path after a 422.
 */
export async function rejectComponentsByName(
  sessionId: string,
  names: string[],
  opts: { artifactsRoot?: string } = {},
): Promise<void> {
  if (names.length === 0) return;

  const db = openPipelineDb();
  let rejected: Array<{ component_id: string; name: string }>;
  try {
    const placeholders = names.map(() => '?').join(',');
    rejected = db
      .prepare(
        `SELECT c.component_id, c.name FROM raw_components c WHERE c.session_id = ? AND c.status = 'generated' AND ${exportKeySql('c')} IN (${placeholders})`,
      )
      .all(sessionId, ...names) as Array<{ component_id: string; name: string }>;
    rejectGeneratedComponents(
      db,
      sessionId,
      rejected.map((row) => row.component_id),
    );
  } finally {
    db.close();
  }

  const artifactsRoot = opts.artifactsRoot ?? getRefineArtifactsRoot();
  const paths = await getRefineSessionPaths(sessionId, artifactsRoot);
  const nameSet = new Set(rejected.map((row) => row.name));

  let snapshot: ReviewSessionSnapshot;
  try {
    snapshot = JSON.parse(await readFile(paths.statePath, 'utf8')) as ReviewSessionSnapshot;
  } catch {
    return;
  }

  const components = snapshot.components.map((c) => (nameSet.has(c.name) ? { ...c, status: 'rejected' as const } : c));
  await saveReviewState(paths.statePath, { ...snapshot, components });
}
