import { describe, expect, it } from 'vitest';
import { stampSourceCandidatesWithBindings } from '../../../../../src/steps/extraction/src/candidates/bind-source-candidates.js';
import type { SourceCandidate, SourceFactLocation } from '../../../../../src/steps/extraction/src/candidates/types.js';
import type { RawComponentDefinition } from '../../../../../src/steps/extraction/src/types/component.js';

const captured = new Map<string, string | null>([
  ['/src/a.tsx', 'hash-a'],
  ['/src/partial.tsx', null],
]);
const binding = { captured, canonicalPath: (path: string) => path };

function location(canonicalPath: string | null, textHash: string | null): SourceFactLocation {
  return {
    fileId: null,
    canonicalPath,
    textHash,
    startLine: 1,
    endLine: 1,
    startOffset: 0,
    endOffset: 1,
    binding: 'unverified',
  };
}

function bind(loc: SourceFactLocation) {
  const candidate = { observations: [{ location: loc }], facts: null } as unknown as SourceCandidate;
  const component = {
    name: 'A',
    source: '/src/a.tsx',
    sourceCandidates: [candidate],
  } as unknown as RawComponentDefinition;
  const [bound] = stampSourceCandidatesWithBindings([component], { candidate: binding, closure: binding });
  return bound!.sourceCandidates![0]!.observations[0]!.location!;
}

describe('source binding states', () => {
  it.each([
    ['verified', location('/src/a.tsx', 'hash-a')],
    ['changed', location('/src/a.tsx', 'hash-b')],
    ['unverified', location('/src/partial.tsx', 'hash-a')],
    ['unavailable', location('/src/not-captured.tsx', 'hash-a')],
    ['unavailable', location('/src/a.tsx', null)],
    ['unavailable', location(null, 'hash-a')],
  ])('stamps %s in place', (expected, loc) => {
    const bound = bind(loc);
    expect(bound.binding).toBe(expected);
    expect(bound).toBe(loc);
  });
});

describe('shared cached type graphs', () => {
  it('stamps each component without mutating or leaking through the shared graph', () => {
    const graph = Object.freeze({
      nodes: Object.freeze([
        Object.freeze({ id: 'root', declarations: Object.freeze([Object.freeze(location('/src/a.tsx', 'hash-a'))]) }),
      ]),
    }) as unknown as NonNullable<SourceCandidate['facts']>['sourceGraph'];
    const component = (name: string) =>
      ({
        name,
        source: '/src/a.tsx',
        sourceCandidates: [{ observations: [], facts: { sourceGraph: graph, declarations: [], sourceDefault: null } }],
      }) as unknown as RawComponentDefinition;
    const declarationOf = (bound: RawComponentDefinition) =>
      bound.sourceCandidates![0]!.facts!.sourceGraph!.nodes[0]!.declarations[0]!;
    const [first] = stampSourceCandidatesWithBindings([component('A')], { candidate: binding, closure: binding });
    const other = { captured: new Map([['/src/a.tsx', 'hash-b']]), canonicalPath: (path: string) => path };
    const [second] = stampSourceCandidatesWithBindings([component('B')], { candidate: other, closure: other });
    expect(declarationOf(first!).binding).toBe('verified');
    expect(declarationOf(second!).binding).toBe('changed');
    expect(graph!.nodes[0]!.declarations[0]!.binding).toBe('unverified');
  });
});
