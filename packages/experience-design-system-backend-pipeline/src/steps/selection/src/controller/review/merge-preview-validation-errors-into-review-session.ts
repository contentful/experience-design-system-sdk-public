import { access, readFile } from 'node:fs/promises';
import type { ExtractionValidationIssue } from '../../../../../steps/extraction/src/types/component.js';
import type { PreviewValidationError } from '../../../../apply/src/types/contract.js';
import { ensureRefineSession } from '../../../../../persistence/src/review-session/repositories/ensure-review-session.js';
import { getRefineArtifactsRoot } from '../../../../../persistence/src/review-session/repositories/review-artifacts-root.js';
import { getRefineSessionPaths } from '../../../../../persistence/src/review-session/repositories/review-session-paths.js';
import { saveReviewState } from '../../../../../persistence/src/review-session/repositories/save-review-state.js';
import type { ReviewSessionSnapshot } from '../../../../../persistence/src/review-session/types/review-session.js';
import { loadAndValidateForReview } from './load-and-validate-for-review.js';
import { reviewComponentIdentity, reviewIdentitiesByExportKey } from './reject-components-by-name.js';

/**
 * Synthesize SERVER_VALIDATION_FAILED issues onto the review state file's
 * matching components for the wizard's 422 recovery path.
 */
export async function mergePreviewValidationErrorsIntoReviewSession(
  sessionId: string,
  errors: PreviewValidationError[],
  opts: { artifactsRoot?: string } = {},
): Promise<{ patchedNames: string[]; missingNames: string[] }> {
  const artifactsRoot = opts.artifactsRoot ?? getRefineArtifactsRoot();
  const paths = await getRefineSessionPaths(sessionId, artifactsRoot);

  let snapshot: ReviewSessionSnapshot;
  try {
    await access(paths.statePath);
    snapshot = JSON.parse(await readFile(paths.statePath, 'utf8')) as ReviewSessionSnapshot;
  } catch {
    snapshot = await loadAndValidateForReview(sessionId, undefined);
    snapshot = await ensureRefineSession(sessionId, artifactsRoot, snapshot);
  }

  const identities = reviewIdentitiesByExportKey(sessionId, [...new Set(errors.map((err) => err.componentName))]);
  const errorsByIdentity = new Map<string, PreviewValidationError[]>();
  const missingNames = new Set<string>();
  const knownIdentities = new Set(snapshot.components.map(reviewComponentIdentity));
  for (const err of errors) {
    const matches = identities.get(err.componentName)?.filter((identity) => knownIdentities.has(identity)) ?? [];
    if (matches.length === 0) missingNames.add(err.componentName);
    for (const identity of matches) {
      const list = errorsByIdentity.get(identity) ?? [];
      list.push(err);
      errorsByIdentity.set(identity, list);
    }
  }

  const patchedNames: string[] = [];
  const components = snapshot.components.map((c) => {
    const matched = errorsByIdentity.get(reviewComponentIdentity(c));
    if (!matched || matched.length === 0) return c;
    patchedNames.push(c.name);
    const newIssues: ExtractionValidationIssue[] = matched.map((err) => ({
      severity: 'error',
      code: 'SERVER_VALIDATION_FAILED',
      message: err.message,
    }));
    const existing = c.originalProposal.validationIssues ?? [];
    return {
      ...c,
      originalProposal: {
        ...c.originalProposal,
        validationIssues: [...existing, ...newIssues],
      },
    };
  });

  await saveReviewState(paths.statePath, { ...snapshot, components });
  return { patchedNames, missingNames: [...missingNames] };
}
