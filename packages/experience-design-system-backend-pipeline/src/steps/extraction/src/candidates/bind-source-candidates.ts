import { profileImportSync } from '../../../../profiling/import-profile.js';
import type { SourceClosureCaptureBinding, SourceClosureEvidence } from '../../source-closure/source-evidence.js';
import { mapSourceClosureLocations } from '../../source-closure/source-evidence.js';
import type { RawComponentDefinition } from '../types/component.js';
import { mapSourceObservationLocations } from '../component-facts/map-source-observation-locations.js';
import type { ComponentFacts } from '../types/component-facts.js';
import type {
  ExtractionDiagnostics,
  SourceCandidate,
  SourceCandidateSource,
  SourceFactLocation,
  SourceTypeGraph,
} from './types.js';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

export interface CapturedSourceHash {
  canonicalPath: string;
  textHash: string | null;
}

function bindingFor(location: SourceFactLocation, binding: SourceBinding): SourceFactLocation['binding'] {
  if (!location.canonicalPath || !location.textHash) return 'unavailable';
  const capturedHash = binding.captured.get(binding.canonicalPath(location.canonicalPath));
  if (capturedHash === undefined) return 'unavailable';
  if (capturedHash === null) return 'unverified';
  return capturedHash === location.textHash ? 'verified' : 'changed';
}

function bindLocation(location: SourceFactLocation | null, binding: SourceBinding): SourceFactLocation | null {
  return location ? { ...location, binding: bindingFor(location, binding) } : null;
}

function stampLocation(
  location: SourceFactLocation | null | undefined,
  binding: SourceBinding,
): SourceFactLocation | null {
  if (!location) return null;
  location.binding = bindingFor(location, binding);
  return location;
}

function canonicalPath(path: string): string {
  let existing = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return resolve(path);
    suffix.unshift(basename(existing));
    existing = parent;
  }
  try {
    return resolve(realpathSync.native(existing), ...suffix);
  } catch {
    return resolve(path);
  }
}
export { canonicalPath as canonicalSourceFactPath };

function bindGraph(graph: SourceTypeGraph, binding: SourceBinding): SourceTypeGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => ({
      ...node,
      declarations: node.declarations.map((declaration) => bindLocation(declaration, binding)!),
      ...(node.renderContract
        ? {
            renderContract: {
              ...node.renderContract,
              declaration: bindLocation(node.renderContract.declaration, binding)!,
            },
          }
        : {}),
      ...(node.fields
        ? {
            fields: node.fields.map((field) => ({
              ...field,
              ...(field.declarations
                ? { declarations: field.declarations.map((declaration) => bindLocation(declaration, binding)!) }
                : {}),
            })),
          }
        : {}),
    })),
  };
}

function bindCandidate(candidate: SourceCandidate, binding: SourceBinding): SourceCandidate {
  return {
    ...candidate,
    facts: candidate.facts
      ? {
          ...candidate.facts,
          ...(candidate.facts.sourceGraph
            ? {
                sourceGraph: bindGraph(candidate.facts.sourceGraph, binding),
              }
            : {}),
          declarations: candidate.facts.declarations.map((location) => bindLocation(location, binding)!),
          sourceDefault: candidate.facts.sourceDefault
            ? {
                ...candidate.facts.sourceDefault,
                location: bindLocation(candidate.facts.sourceDefault.location, binding),
                ...(candidate.facts.sourceDefault.dependencies
                  ? {
                      dependencies: candidate.facts.sourceDefault.dependencies.map(
                        (item) => bindLocation(item, binding)!,
                      ),
                    }
                  : {}),
              }
            : null,
        }
      : null,
    observations: candidate.observations.map((observation) => ({
      ...observation,
      location: bindLocation(observation.location, binding),
      ...(observation.syntax
        ? {
            syntax: {
              ...observation.syntax,
              default: {
                ...observation.syntax.default,
                locations: observation.syntax.default.locations.map((location) => bindLocation(location, binding)!),
              },
              typeLocations: observation.syntax.typeLocations.map((location) => bindLocation(location, binding)!),
            },
          }
        : {}),
      ...(observation.fact
        ? {
            fact: {
              ...observation.fact,
              ...(observation.fact.sourceGraph
                ? {
                    sourceGraph: bindGraph(observation.fact.sourceGraph, binding),
                  }
                : {}),
              declarations: observation.fact.declarations.map((location) => bindLocation(location, binding)!),
              sourceDefault: observation.fact.sourceDefault
                ? {
                    ...observation.fact.sourceDefault,
                    location: bindLocation(observation.fact.sourceDefault.location, binding),
                    ...(observation.fact.sourceDefault.dependencies
                      ? {
                          dependencies: observation.fact.sourceDefault.dependencies.map(
                            (item) => bindLocation(item, binding)!,
                          ),
                        }
                      : {}),
                  }
                : null,
            },
          }
        : {}),
    })),
  };
}

function bindSource(candidateSource: SourceCandidateSource, binding: SourceBinding) {
  return {
    ...candidateSource,
    candidates: candidateSource.candidates?.map((candidate) => bindCandidate(candidate, binding)) ?? null,
  };
}

function bindComponentFacts(facts: ComponentFacts, binding: SourceBinding): ComponentFacts {
  const bindObservation = <T extends { location: SourceFactLocation | null }>(observation: T): T => ({
    ...observation,
    location: bindLocation(observation.location, binding),
  });
  return {
    ...facts,
    ...(facts.sourceObservations
      ? {
          sourceObservations: mapSourceObservationLocations(
            facts.sourceObservations,
            (location) => bindLocation(location, binding)!,
          ),
        }
      : {}),
    ...(facts.renderables ? { renderables: facts.renderables.map(bindObservation) } : {}),
    ...(facts.members ? { members: facts.members.map(bindObservation) } : {}),
    ...(facts.childFilters ? { childFilters: facts.childFilters.map(bindObservation) } : {}),
    ...(facts.requiresParent ? { requiresParent: facts.requiresParent.map(bindObservation) } : {}),
    ...(facts.nonStatic ? { nonStatic: facts.nonStatic.map(bindObservation) } : {}),
    ...(facts.origin ? { origin: bindObservation(facts.origin) } : {}),
    ...(facts.referencedOrigins
      ? {
          referencedOrigins: facts.referencedOrigins.map((reference) => ({
            ...bindObservation(reference),
            origin: bindObservation(reference.origin),
          })),
        }
      : {}),
  };
}

function stampGraph(graph: SourceTypeGraph, binding: SourceBinding): void {
  for (const node of graph.nodes) {
    for (const declaration of node.declarations) stampLocation(declaration, binding);
    if (node.renderContract) node.renderContract.declaration = stampLocation(node.renderContract.declaration, binding)!;
    for (const field of node.fields ?? [])
      for (const declaration of field.declarations ?? []) stampLocation(declaration, binding);
  }
}

function stampFacts(facts: NonNullable<SourceCandidate['facts']> | undefined, binding: SourceBinding): void {
  if (!facts) return;
  if (facts.sourceGraph) stampGraph(facts.sourceGraph, binding);
  for (const location of facts.declarations) stampLocation(location, binding);
  if (!facts.sourceDefault) facts.sourceDefault = null;
  else {
    facts.sourceDefault.location = stampLocation(facts.sourceDefault.location, binding);
    for (const location of facts.sourceDefault.dependencies ?? []) stampLocation(location, binding);
  }
}

function stampCandidate(candidate: SourceCandidate, binding: SourceBinding): SourceCandidate {
  if (!candidate.facts) candidate.facts = null;
  stampFacts(candidate.facts ?? undefined, binding);
  for (const observation of candidate.observations) {
    observation.location = stampLocation(observation.location, binding);
    if (observation.syntax) {
      for (const location of observation.syntax.default.locations) stampLocation(location, binding);
      for (const location of observation.syntax.typeLocations) stampLocation(location, binding);
    }
    stampFacts(observation.fact, binding);
  }
  return candidate;
}

function stampComponentFacts(facts: ComponentFacts, binding: SourceBinding): ComponentFacts {
  const stamp = (observation: { location: SourceFactLocation | null }) => {
    observation.location = stampLocation(observation.location, binding);
  };
  if (facts.sourceObservations)
    facts.sourceObservations = mapSourceObservationLocations(
      facts.sourceObservations,
      (location) => stampLocation(location, binding)!,
    );
  for (const list of [facts.renderables, facts.members, facts.childFilters, facts.requiresParent, facts.nonStatic])
    list?.forEach(stamp);
  if (facts.origin) stamp(facts.origin);
  for (const reference of facts.referencedOrigins ?? []) {
    stamp(reference);
    stamp(reference.origin);
  }
  return facts;
}

export interface CapturedSourceHashBinding {
  captured: Pick<ReadonlyMap<string, string | null>, 'get'>;
  canonicalPath: (path: string) => string;
}

type SourceBinding = CapturedSourceHashBinding;
type MutableSourceBinding = SourceBinding & { captured: Map<string, string | null> };

function createSourceBinding(capturedFiles: readonly CapturedSourceHash[]): MutableSourceBinding {
  const paths = new Map<string, string>();
  const canonical = (path: string): string => {
    const normalized = resolve(path);
    const existing = paths.get(normalized);
    if (existing !== undefined) return existing;
    const result = canonicalPath(normalized);
    paths.set(normalized, result);
    return result;
  };
  return {
    captured: new Map(capturedFiles.map((file) => [canonical(file.canonicalPath), file.textHash])),
    canonicalPath: canonical,
  };
}

function bindClosure(
  evidence: SourceClosureEvidence,
  binding: SourceBinding,
  identity: SourceClosureCaptureBinding | null,
): SourceClosureEvidence {
  return {
    ...mapSourceClosureLocations(evidence, (location) => bindLocation(location, binding)!),
    captureBinding: identity,
  };
}

export function bindSourceClosureToCapture(
  evidence: SourceClosureEvidence,
  capturedFiles: readonly CapturedSourceHash[],
  identity: SourceClosureCaptureBinding | null = null,
  admittedBinding?: CapturedSourceHashBinding,
): SourceClosureEvidence {
  if (admittedBinding) return bindClosure(evidence, admittedBinding, identity);
  const binding = createSourceBinding(capturedFiles);
  for (const file of capturedFiles)
    if (!binding.captured.has(resolve(file.canonicalPath)))
      binding.captured.set(resolve(file.canonicalPath), file.textHash);
  return bindClosure(evidence, binding, identity);
}
export function bindSourceCandidatesToCapture<T extends RawComponentDefinition>(
  components: readonly T[],
  capturedFiles: readonly CapturedSourceHash[],
  identity: SourceClosureCaptureBinding | null = null,
): T[] {
  const binding = createSourceBinding(capturedFiles);
  const closureBinding = { ...binding, captured: new Map(binding.captured) };
  for (const file of capturedFiles)
    if (!closureBinding.captured.has(resolve(file.canonicalPath)))
      closureBinding.captured.set(resolve(file.canonicalPath), file.textHash);
  const normalizedCaptured = new Map(capturedFiles.map((file) => [resolve(file.canonicalPath), file.textHash]));
  for (const [path, hash] of normalizedCaptured) {
    if (!binding.captured.has(path)) binding.captured.set(path, hash);
  }
  return bindSourceCandidatesWithBindings(components, { candidate: binding, closure: closureBinding }, identity);
}

export function bindSourceCandidatesWithBindings<T extends RawComponentDefinition>(
  components: readonly T[],
  bindings: { candidate: CapturedSourceHashBinding; closure: CapturedSourceHashBinding },
  identity: SourceClosureCaptureBinding | null = null,
): T[] {
  const binding = bindings.candidate;
  const closureBinding = bindings.closure;
  return components.map((component) => ({
    ...component,
    ...(component.componentFacts
      ? {
          componentFacts: {
            ...profileImportSync(
              'extraction.bind.component-facts',
              () => bindComponentFacts(component.componentFacts!, binding),
              { component: component.name },
            ),
            ...(component.componentFacts.sourceClosure
              ? {
                  sourceClosure: profileImportSync(
                    'extraction.bind.closure',
                    () => bindClosure(component.componentFacts!.sourceClosure!, closureBinding, identity),
                    { component: component.name },
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(component.sourceCandidates !== undefined
      ? {
          sourceCandidates: profileImportSync(
            'extraction.bind.own-candidates',
            () => component.sourceCandidates!.map((candidate) => bindCandidate(candidate, binding)),
            { component: component.name },
          ),
        }
      : {}),
    ...(component.sourceCandidateSources !== undefined
      ? {
          sourceCandidateSources: profileImportSync(
            'extraction.bind.alternate-candidates',
            () => component.sourceCandidateSources!.map((item) => bindSource(item, binding)),
            { component: component.name },
          ),
        }
      : {}),
  }));
}

export function bindCompilerReadsToCapture(
  diagnostics: ExtractionDiagnostics | undefined,
  capturedFiles: readonly CapturedSourceHash[],
  admittedBinding?: CapturedSourceHashBinding,
): ExtractionDiagnostics | undefined {
  if (!diagnostics) return undefined;
  const binding = admittedBinding ?? createSourceBinding(capturedFiles);
  return {
    ...diagnostics,
    ...(diagnostics.reads
      ? {
          reads: diagnostics.reads.map((read) => {
            const saved = binding.captured.get(binding.canonicalPath(read.path));
            const status =
              read.outcome !== 'read' || !read.textHash
                ? 'unavailable'
                : saved === undefined
                  ? 'unavailable'
                  : saved === null
                    ? 'unverified'
                    : saved === read.textHash
                      ? 'verified'
                      : 'changed';
            return { ...read, binding: status };
          }),
        }
      : {}),
  };
}

export function stampSourceCandidatesWithBindings<T extends RawComponentDefinition>(
  components: readonly T[],
  bindings: { candidate: CapturedSourceHashBinding; closure: CapturedSourceHashBinding },
): T[] {
  return components.map((component) => {
    if (component.componentFacts) {
      profileImportSync(
        'extraction.bind.component-facts',
        () => stampComponentFacts(component.componentFacts!, bindings.candidate),
        { component: component.name },
      );
      if (component.componentFacts.sourceClosure)
        component.componentFacts.sourceClosure = profileImportSync(
          'extraction.bind.closure',
          () => bindClosure(component.componentFacts!.sourceClosure!, bindings.closure, null),
          { component: component.name },
        );
    }
    profileImportSync(
      'extraction.bind.own-candidates',
      () => component.sourceCandidates?.forEach((candidate) => stampCandidate(candidate, bindings.candidate)),
      { component: component.name },
    );
    profileImportSync(
      'extraction.bind.alternate-candidates',
      () =>
        component.sourceCandidateSources?.forEach((item) => {
          item.candidates ??= null;
          item.candidates?.forEach((candidate) => stampCandidate(candidate, bindings.candidate));
        }),
      { component: component.name },
    );
    return component;
  });
}
