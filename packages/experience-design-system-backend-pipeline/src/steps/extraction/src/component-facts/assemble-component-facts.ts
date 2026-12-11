import { profileImportSync } from '../../../../profiling/import-profile.js';
import { collectSourceClosure } from '../../source-closure/source-adapter.js';
import { sourceTextLocation } from '../candidates/source-location.js';
import { COMPONENT_FACT_SCHEMA_VERSION } from '../types/component-facts.js';
import type {
  ComponentFactCollectors,
  ComponentFactContext,
  ComponentFactInput,
  ComponentFacts,
} from '../types/component-facts.js';

export function assembleComponentFacts(
  input: ComponentFactInput,
  collectors: ComponentFactCollectors = {},
  options: { maxIterations?: number; signal?: AbortSignal } = {},
): ComponentFacts | undefined {
  const context: ComponentFactContext = {
    name: input.name,
    sourcePath: input.sourcePath,
    framework: input.framework,
    sourceText: input.sourceText,
    declaredTypeText: input.declaredTypeText,
    declaration: input.sourceRange ? sourceTextLocation(input.sourcePath, input.sourceText, input.sourceRange) : null,
  };
  const facts: ComponentFacts = { schemaVersion: COMPONENT_FACT_SCHEMA_VERSION };
  function collect<Field extends keyof ComponentFactCollectors>(field: Field): void {
    const value = collectors[field]
      ? profileImportSync(`compiler.facts.${field}`, () => collectors[field]!(context), { component: input.name })
      : undefined;
    if (value !== undefined && (!Array.isArray(value) || value.length > 0)) facts[field] = value;
  }
  collect('sourceObservations');
  if (facts.sourceObservations)
    facts.sourceClosure = profileImportSync(
      'compiler.facts.closure',
      () => collectSourceClosure(facts.sourceObservations!, options),
      { component: input.name },
    );
  collect('sourceClosure');
  collect('renderables');
  collect('members');
  collect('childFilters');
  collect('requiresParent');
  collect('nonStatic');
  collect('origin');
  collect('referencedOrigins');
  return Object.keys(facts).length > 1 ? facts : undefined;
}
