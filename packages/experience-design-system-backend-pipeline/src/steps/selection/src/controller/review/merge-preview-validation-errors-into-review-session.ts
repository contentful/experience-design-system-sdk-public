import { access, readFile } from 'node:fs/promises';
import type { ExtractionValidationIssue } from '../../../../../steps/extraction/src/types/component.js';
import type { PreviewValidationError } from '../../../../apply/src/types/contract.js';
import { ensureRefineSession } from '../../../../../persistence/src/review-session/repositories/ensure-review-session.js';
import { getRefineArtifactsRoot } from '../../../../../persistence/src/review-session/repositories/review-artifacts-root.js';
import { getRefineSessionPaths } from '../../../../../persistence/src/review-session/repositories/review-session-paths.js';
import { saveReviewState } from '../../../../../persistence/src/review-session/repositories/save-review-state.js';
import type { ReviewSessionSnapshot } from '../../../../../persistence/src/review-session/types/review-session.js';
import { loadAndValidateForReview } from './load-and-validate-for-review.js';
import { localNamesByExportKey } from './reject-components-by-name.js';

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

  const localNames = localNamesByExportKey(sessionId, [...new Set(errors.map((err) => err.componentName))]);
  const errorsByName = new Map<string, PreviewValidationError[]>();
  const missingNames = new Set<string>();
  const knownNames = new Set(snapshot.components.map((c) => c.name));
  for (const err of errors) {
    const names = localNames.get(err.componentName)?.filter((name) => knownNames.has(name)) ?? [];
    if (names.length === 0) missingNames.add(err.componentName);
    for (const name of names) {
      const list = errorsByName.get(name) ?? [];
      list.push(err);
      errorsByName.set(name, list);
    }
  }

  const patchedNames: string[] = [];
  const components = snapshot.components.map((c) => {
    const matched = errorsByName.get(c.name);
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
