import type { CompilerModuleDiagnostic } from '../../../../steps/extraction/src/candidates/types.js';
import type { SealedCapturedSource } from './source-evidence-store/reader.js';
import { recordId } from './source-evidence-store/exact-codec.js';

export interface CapturedModuleOutcome {
  module: CompilerModuleDiagnostic;
  pointer: string;
}

export function capturedModuleOutcomes(reader: SealedCapturedSource): CapturedModuleOutcome[] {
  const { codec, observations } = reader;
  const modules = codec.field(observations, 'modules');
  if (modules === undefined) return [];
  return [...codec.entries(modules)].map(({ value }) => ({
    module: codec.materialize(value) as CompilerModuleDiagnostic,
    pointer: recordId(value),
  }));
}
