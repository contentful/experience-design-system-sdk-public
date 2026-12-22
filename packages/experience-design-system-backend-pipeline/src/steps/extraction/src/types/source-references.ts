import type { CompilerCoverage, SourceFactLocation } from '../candidates/types.js';
import type { SourceObservationContext } from './component-source-observations.js';

type SourceReferenceCondition = Omit<SourceObservationContext['conditions'][number], 'branch'> & {
  branch: SourceObservationContext['conditions'][number]['branch'] | 'non-nullish';
};

export interface SourceCallerValue {
  name: string;
  parameterIndex: number | null;
  state: 'provided' | 'omitted' | 'unknown';
  origin: 'fixed' | 'forwarded' | 'unknown';
  representation: 'literal' | 'jsx' | 'callback' | 'expression';
  expression: string | null;
  value?: string | number | boolean | null;
  location: SourceFactLocation;
  valueLocation: SourceFactLocation | null;
  components: Array<{ declarationId: string; location: SourceFactLocation }>;
  reasons: string[];
  parts: SourceCallerValue[];
}
export interface SourceCompilerReference {
  id: string;
  kind: 'import' | 'reexport' | 'type' | 'value' | 'assignment' | 'call' | 'jsx';
  location: SourceFactLocation;
  expression: string;
  owner: SourceFactLocation | null;
  ancestors: SourceFactLocation[];
  conditions: SourceReferenceCondition[];
  targets: Array<{ declarationId: string; location: SourceFactLocation; conditions: SourceReferenceCondition[] }>;
  inputs: SourceCallerValue[];
  history: SourceCallerValue[];
  arguments: SourceCallerValue[];
  reasons: string[];
}
export interface SourceCallerSummary {
  inputName: string;
  inputDeclaration: SourceFactLocation | null;
  constraint: {
    kind: 'finite' | 'open' | 'unknown';
    alternatives: Array<string | number | boolean | null>;
    typeText: string;
  };
  counts: { provided: number; omitted: number; unknown: number; fixed: number; forwarded: number };
  samples: Array<{
    value: string | number | boolean | null;
    location: SourceFactLocation;
    referenceId: string;
    violation: boolean;
  }>;
  components: Array<{ declarationId: string; location: SourceFactLocation; count: number }>;
  reasons: string[];
}
export interface SourceReferenceIndex {
  schemaVersion: 1;
  semantics: 'lexical-reference-observations';
  componentDeclarationId: string;
  declaration: SourceFactLocation;
  files: Array<{ location: SourceFactLocation; selected: boolean; roles: string[] }>;
  references: SourceCompilerReference[];
  summaries: SourceCallerSummary[];
  coverage: CompilerCoverage;
  limits: { maxNodes: number; maxReferences: number; maxDepth: number };
  used: { nodes: number; references: number; files: number; depth: number };
  omissions: Array<{ reason: string; location: SourceFactLocation | null; count: number }>;
}

export function mapReferenceIndexLocations(
  index: SourceReferenceIndex,
  map: (location: SourceFactLocation) => SourceFactLocation,
): SourceReferenceIndex {
  const nullable = (location: SourceFactLocation | null) => (location ? map(location) : null);
  const conditions = (items: SourceReferenceCondition[]) =>
    items.map((item) => ({ ...item, location: map(item.location) }));
  const value = (item: SourceCallerValue): SourceCallerValue => ({
    ...item,
    location: map(item.location),
    valueLocation: nullable(item.valueLocation),
    components: item.components.map((component) => ({ ...component, location: map(component.location) })),
    parts: item.parts.map(value),
  });
  return {
    ...index,
    declaration: map(index.declaration),
    files: index.files.map((file) => ({ ...file, location: map(file.location) })),
    references: index.references.map((item) => ({
      ...item,
      location: map(item.location),
      owner: nullable(item.owner),
      ancestors: item.ancestors.map(map),
      conditions: conditions(item.conditions),
      targets: item.targets.map((target) => ({
        ...target,
        location: map(target.location),
        conditions: conditions(target.conditions),
      })),
      inputs: item.inputs.map(value),
      history: item.history.map(value),
      arguments: item.arguments.map(value),
    })),
    summaries: index.summaries.map((item) => ({
      ...item,
      inputDeclaration: nullable(item.inputDeclaration),
      samples: item.samples.map((sample) => ({ ...sample, location: map(sample.location) })),
      components: item.components.map((component) => ({ ...component, location: map(component.location) })),
    })),
    omissions: index.omissions.map((item) => ({ ...item, location: nullable(item.location) })),
  };
}

export type StoredCallerValue = Omit<SourceCallerValue, 'reasons' | 'parts'> & { parts: StoredCallerValue[] };
export type StoredCompilerReference = Omit<SourceCompilerReference, 'reasons' | 'inputs' | 'history' | 'arguments'> & {
  inputs: StoredCallerValue[];
  history: StoredCallerValue[];
  arguments: StoredCallerValue[];
};
export type StoredSourceReferenceIndex = Omit<
  SourceReferenceIndex,
  'references' | 'summaries' | 'coverage' | 'omissions'
> & {
  componentId: string;
  references: StoredCompilerReference[];
  summaries: Array<Omit<SourceCallerSummary, 'reasons'>>;
};
export interface StoredReferenceReasons {
  path: Array<string | number>;
  reasons: string[];
}

type StoredReference = StoredCompilerReference & { unknownSpread?: boolean; fillerLocation?: SourceFactLocation };
type CompactedReferenceIndex = StoredSourceReferenceIndex & { declaredInputs?: string[] };

function filler(name: string, location: SourceFactLocation, unknown: boolean): StoredCallerValue {
  return {
    name,
    parameterIndex: null,
    state: unknown ? 'unknown' : 'omitted',
    origin: 'unknown',
    representation: 'expression',
    expression: null,
    location,
    valueLocation: null,
    components: [],
    parts: [],
  };
}

function expandReference(reference: StoredReference, declared: readonly string[]): StoredCompilerReference {
  if (reference.unknownSpread === undefined) return reference;
  const { unknownSpread, fillerLocation, ...rest } = reference;
  const present = new Set(rest.inputs.map((input) => input.name));
  const location = fillerLocation ?? rest.location;
  return {
    ...rest,
    inputs: [
      ...rest.inputs,
      ...declared.filter((name) => !present.has(name)).map((name) => filler(name, location, unknownSpread)),
    ],
  };
}

function fillerStart(reference: SourceCompilerReference): number {
  const last = reference.inputs.at(-1);
  if (!last || (last.state !== 'omitted' && last.state !== 'unknown')) return reference.inputs.length;
  const unknown = last.state === 'unknown';
  const reasons = unknown ? ['unknown-spread-may-provide'] : [];
  let start = reference.inputs.length;
  while (start > 0) {
    const { parts, ...rest } = filler(reference.inputs[start - 1]!.name, last.location, unknown);
    if (JSON.stringify(reference.inputs[start - 1]) !== JSON.stringify({ ...rest, reasons, parts })) break;
    start--;
  }
  return start;
}

function declarationOrder(sequences: readonly string[][]): string[] {
  const after = new Map<string, Set<string>>();
  const blockers = new Map<string, number>();
  const first = new Map<string, number>();
  for (const sequence of sequences)
    sequence.forEach((name, index) => {
      if (!first.has(name)) first.set(name, first.size);
      if (!blockers.has(name)) blockers.set(name, 0);
      const next = sequence[index + 1];
      if (next === undefined) return;
      const edges = after.get(name) ?? new Set<string>();
      if (!edges.has(next)) {
        edges.add(next);
        blockers.set(next, (blockers.get(next) ?? 0) + 1);
      }
      after.set(name, edges);
    });
  const order: string[] = [];
  const ready = [...blockers].flatMap(([name, count]) => (count === 0 ? [name] : []));
  while (ready.length) {
    ready.sort((left, right) => first.get(left)! - first.get(right)!);
    const name = ready.shift()!;
    order.push(name);
    for (const next of after.get(name) ?? []) {
      const count = blockers.get(next)! - 1;
      blockers.set(next, count);
      if (count === 0) ready.push(next);
    }
  }
  return order.length === blockers.size ? order : [];
}

function compactReferenceIndex(
  index: StoredSourceReferenceIndex,
  starts: readonly number[],
): StoredSourceReferenceIndex {
  const declaredInputs = declarationOrder(
    index.references.map((reference, position) => reference.inputs.slice(starts[position]).map((input) => input.name)),
  );
  let compacted = false;
  const references = index.references.map((reference, position): StoredReference => {
    const start = starts[position]!;
    const last = reference.inputs.at(-1);
    if (!last || start === reference.inputs.length) return reference;
    const stored: StoredReference = {
      ...reference,
      inputs: reference.inputs.slice(0, start),
      unknownSpread: last.state === 'unknown',
      ...(JSON.stringify(last.location) === JSON.stringify(reference.location)
        ? {}
        : { fillerLocation: last.location }),
    };
    if (JSON.stringify(expandReference(stored, declaredInputs)) !== JSON.stringify(reference)) return reference;
    compacted = true;
    return stored;
  });
  return compacted ? ({ ...index, declaredInputs, references } as CompactedReferenceIndex) : index;
}

export function storedReferenceIndex(
  { coverage, omissions, ...index }: SourceReferenceIndex,
  componentId: string,
): {
  index: StoredSourceReferenceIndex;
  reasons: StoredReferenceReasons[];
  omissions: string[];
} {
  const found: StoredReferenceReasons[] = [];
  const note = (path: Array<string | number>, reasons: readonly string[]) => {
    if (reasons.length) found.push({ path, reasons: [...new Set(reasons)] });
  };
  const value = (item: SourceCallerValue, path: Array<string | number>): StoredCallerValue => {
    const { reasons, ...rest } = item;
    note(path, reasons);
    return { ...rest, parts: rest.parts.map((part, position) => value(part, [...path, 'parts', position])) };
  };
  const values = (items: SourceCallerValue[], path: Array<string | number>) =>
    items.map((item, position) => value(item, [...path, position]));
  const stored = compactReferenceIndex(
    {
      componentId,
      ...index,
      references: index.references.map(({ reasons, ...rest }, position) => {
        const path = ['references', position];
        note(path, reasons);
        return {
          ...rest,
          inputs: values(rest.inputs, [...path, 'inputs']),
          history: values(rest.history, [...path, 'history']),
          arguments: values(rest.arguments, [...path, 'arguments']),
        };
      }),
      summaries: index.summaries.map(({ reasons, ...rest }, position) => {
        note(['summaries', position], reasons);
        return rest;
      }),
    },
    index.references.map(fillerStart),
  );
  const reasons = new Map<string, StoredReferenceReasons>();
  for (const item of found) {
    const [, position, list, input] = item.path;
    const kept = list !== 'inputs' || (input as number) < stored.references[position as number]!.inputs.length;
    const path = kept ? item.path : item.path.slice(0, 2);
    const key = JSON.stringify(path);
    reasons.set(key, { path, reasons: [...new Set([...(reasons.get(key)?.reasons ?? []), ...item.reasons])] });
  }
  return {
    index: stored,
    reasons: [...reasons.values()],
    omissions: [
      ...new Set([
        ...(coverage === 'complete-within-declared-bound' ? [] : [`coverage-${coverage}`]),
        ...omissions.map((item) => item.reason),
      ]),
    ],
  };
}

export function expandStoredReferenceIndex(index: StoredSourceReferenceIndex): StoredSourceReferenceIndex {
  const { declaredInputs, ...rest } = index as CompactedReferenceIndex;
  if (!declaredInputs) return index;
  return {
    ...rest,
    references: rest.references.map((reference) => expandReference(reference, declaredInputs)),
  };
}
