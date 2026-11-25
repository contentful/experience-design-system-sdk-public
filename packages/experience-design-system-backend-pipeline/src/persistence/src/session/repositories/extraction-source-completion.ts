import { createHash } from 'node:crypto';
import type { RawComponentDefinition } from '../../../../steps/extraction/src/types/component.js';

export function candidateEvidenceDigest(
  component: Pick<RawComponentDefinition, 'factSchemaVersion' | 'sourceCandidates' | 'sourceCandidateSources'>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        component.factSchemaVersion ?? null,
        component.sourceCandidates ?? null,
        component.sourceCandidateSources ?? [],
      ]),
    )
    .digest('hex');
}
