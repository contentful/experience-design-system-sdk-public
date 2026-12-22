import { readFile } from 'node:fs/promises';
import { openPipelineDb, rejectGeneratedComponents } from '../../../../../persistence/src/session/repositories/db.js';
import { exportKeySql } from '../../../../../persistence/src/session/repositories/remote-bindings.js';
import { getRefineArtifactsRoot } from '../../../../../persistence/src/review-session/repositories/review-artifacts-root.js';
import { getRefineSessionPaths } from '../../../../../persistence/src/review-session/repositories/review-session-paths.js';
import { saveReviewState } from '../../../../../persistence/src/review-session/repositories/save-review-state.js';
import type { ReviewSessionSnapshot } from '../../../../../persistence/src/review-session/types/review-session.js';

const reviewIdentity = (name: string, source: string): string => JSON.stringify([name, source]);

export const reviewComponentIdentity = (component: ReviewSessionSnapshot['components'][number]): string =>
  reviewIdentity(component.name, component.originalProposal.source);

export function reviewIdentitiesByExportKey(sessionId: string, keys: readonly string[]): Map<string, string[]> {
  const identities = new Map<string, string[]>();
  if (keys.length === 0) return identities;
  const db = openPipelineDb();
  try {
    const rows = db
      .prepare(
        `SELECT key, name, source FROM (
           SELECT ${exportKeySql('c')} AS key, c.name, c.source, c.rowid AS position FROM raw_components c
           WHERE c.session_id = ? AND c.status = 'generated'
         ) WHERE key IN (${keys.map(() => '?').join(',')}) ORDER BY position`,
      )
      .all(sessionId, ...keys) as Array<{ key: string; name: string; source: string }>;
    for (const { key, name, source } of rows)
      identities.set(key, [...(identities.get(key) ?? []), reviewIdentity(name, source)]);
  } finally {
    db.close();
  }
  return identities;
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
  let rejected: Array<{ component_id: string; name: string; source: string }>;
  try {
    const placeholders = names.map(() => '?').join(',');
    rejected = db
      .prepare(
        `SELECT c.component_id, c.name, c.source FROM raw_components c WHERE c.session_id = ? AND c.status = 'generated' AND ${exportKeySql('c')} IN (${placeholders})`,
      )
      .all(sessionId, ...names) as Array<{ component_id: string; name: string; source: string }>;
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
  const rejectedIdentities = new Set(rejected.map((row) => reviewIdentity(row.name, row.source)));

  let snapshot: ReviewSessionSnapshot;
  try {
    snapshot = JSON.parse(await readFile(paths.statePath, 'utf8')) as ReviewSessionSnapshot;
  } catch {
    return;
  }

  const components = snapshot.components.map((c) =>
    rejectedIdentities.has(reviewComponentIdentity(c)) ? { ...c, status: 'rejected' as const } : c,
  );
  await saveReviewState(paths.statePath, { ...snapshot, components });
}
