import type { ComponentExtractionResult } from '../../../steps/extraction/src/types/component.js';

export function emitPreClassificationExclusions(
  extraction: ComponentExtractionResult,
  onExclusion: ((exclusion: Record<string, unknown>) => void) | undefined,
): void {
  if (!onExclusion) return;
  for (const exclusion of extraction.exclusions ?? []) onExclusion({ ...exclusion });
}
