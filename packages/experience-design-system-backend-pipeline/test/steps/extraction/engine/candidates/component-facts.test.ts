import { Project } from 'ts-morph';
import { describe, expect, it } from 'vitest';
import { assembleComponentFacts } from '../../../../../src/steps/extraction/src/component-facts/assemble-component-facts.js';
import { collectComponentSourceObservations } from '../../../../../src/steps/extraction/src/component-facts/collect-component-source-observations.js';
import { bindSourceCandidatesToCapture } from '../../../../../src/steps/extraction/src/candidates/bind-source-candidates.js';
import { COMPONENT_FACT_SCHEMA_VERSION } from '../../../../../src/steps/extraction/src/types/component-facts.js';
import type { RawComponentDefinition } from '../../../../../src/steps/extraction/src/types/component.js';

describe('component facts carrier', () => {
  it('exposes a neutral optional field-local assembly seam', () => {
    const context = {
      name: 'Panel',
      sourcePath: '/example/Panel.tsx',
      framework: 'react' as const,
      sourceText: 'export const Panel = () => null;',
      declaredTypeText: null,
    };
    expect(assembleComponentFacts(context)).toBeUndefined();
    expect(assembleComponentFacts(context, { renderables: () => [] })).toBeUndefined();
    const renderable = {
      name: 'content',
      delivery: 'node-prop' as const,
      certainty: 'unknown' as const,
      location: null,
      sourceTypeText: 'string | Element',
      elementTyped: null,
      origin: 'unknown' as const,
    };
    const result = assembleComponentFacts(context, {
      renderables: () => [renderable],
      members: () => [{ name: 'Item', certainty: 'certain', location: null }],
    });
    expect(result?.renderables).toEqual([renderable]);
    expect(result?.members).toHaveLength(1);
    expect(result?.nonStatic).toBeUndefined();
    expect(result?.schemaVersion).toBe(COMPONENT_FACT_SCHEMA_VERSION);
  });

  it('binds every component location without mutating input or upgrading missing and changed source', () => {
    const location = {
      fileId: null,
      canonicalPath: '/example/Panel.tsx',
      textHash: 'exact',
      startLine: 1,
      endLine: 1,
      startOffset: 0,
      endOffset: 4,
      binding: 'unverified' as const,
    };
    const component: RawComponentDefinition = {
      name: 'Panel',
      source: '/example/Panel.tsx',
      framework: 'react',
      props: [],
      slots: [],
      componentFacts: {
        schemaVersion: 1,
        members: [{ name: 'Item', certainty: 'certain', location }],
        childFilters: [
          {
            slot: 'content',
            kind: 'type-check',
            allowed: ['Item'],
            certainty: 'ambiguous',
            location,
          },
        ],
        requiresParent: [
          {
            parent: 'Parent',
            reason: 'context-missing',
            certainty: 'unknown',
            location,
          },
        ],
        nonStatic: [{ kind: 'external-call', certainty: 'unknown', location }],
        renderables: [
          {
            name: 'content',
            delivery: 'node-prop',
            certainty: 'unknown',
            location,
          },
        ],
        referencedOrigins: [
          {
            name: 'Item',
            certainty: 'ambiguous',
            location,
            origin: { kind: 'unresolved', certainty: 'unknown', location },
          },
        ],
        origin: { kind: 'in-repository', certainty: 'certain', location },
      },
    };
    for (const [files, binding] of [
      [[{ canonicalPath: location.canonicalPath, textHash: 'exact' }], 'verified'],
      [[{ canonicalPath: location.canonicalPath, textHash: 'different' }], 'changed'],
      [[{ canonicalPath: location.canonicalPath, textHash: null }], 'unverified'],
      [[], 'unavailable'],
    ] as const) {
      const bound = bindSourceCandidatesToCapture([component], files)[0]!.componentFacts!;
      expect(bound.renderables?.[0]?.location?.binding).toBe(binding);
      expect(bound.members?.[0]?.location?.binding).toBe(binding);
      expect(bound.childFilters?.[0]?.location?.binding).toBe(binding);
      expect(bound.requiresParent?.[0]?.location?.binding).toBe(binding);
      expect(bound.nonStatic?.[0]?.location?.binding).toBe(binding);
      expect(bound.origin?.location?.binding).toBe(binding);
      expect(bound.referencedOrigins?.[0]?.location?.binding).toBe(binding);
      expect(bound.referencedOrigins?.[0]?.origin.location?.binding).toBe(binding);
    }
    expect(component.componentFacts?.origin?.location?.binding).toBe('unverified');
  });

  it('collects JSON-only observations directly from a compiler declaration with conservative unavailable origins', () => {
    const project = new Project({ useInMemoryFileSystem: true });
    const file = project.createSourceFile('/virtual/value.ts', 'export function Plain() { return 1; }');
    const direct = collectComponentSourceObservations(file.getFunctions()[0]!, {
      selectedSourcePaths: ['/virtual/value.ts'],
    });
    expect(JSON.parse(JSON.stringify(direct))).toEqual(direct);
    expect(direct.observations[0]?.subject?.declarations?.[0]?.origin.realpathStatus).toBe('unavailable');
  });
});
