import { describe, expect, it } from 'vitest';
import { prepareAnalysisRepresentationCandidates, type PropertyModel } from '../src/index.js';

type Node = PropertyModel['source']['graph']['nodes'][number];

const declaration = {
  fileId: null,
  canonicalPath: null,
  textHash: null,
  startLine: null,
  endLine: null,
  binding: 'unavailable' as const,
};

function node(id: string, kind: string, extra: Partial<Node> = {}): Node {
  return {
    id,
    kind,
    typeText: kind,
    keyPath: ['value'],
    required: true,
    nullable: false,
    undefinable: false,
    domain: { openness: 'open', declaredValues: [], provenance: 'compiler' },
    coverage: 'complete-within-declared-bound',
    reason: null,
    ...extra,
  };
}

function record(id: string, fields: Record<string, string>): Node {
  return node(id, 'record', {
    fields: Object.entries(fields).map(([key, nodeId]) => ({ key, nodeId, required: true })),
  });
}

function strategies(nodes: Node[]): string[] {
  const prepared = prepareAnalysisRepresentationCandidates({
    identity: { componentId: 'c', propertyId: '["c","value"]', key: 'value', sourceRevision: 'r', nodeId: 'root' },
    source: {
      typeText: 'value',
      shape: null,
      observations: [],
      graph: {
        schemaVersion: 1,
        rootId: 'root',
        nodes,
        coverage: 'complete-within-declared-bound',
        limits: { maxDepth: 16, maxNodes: 512, maxFields: 2048 },
        omittedCount: 0,
      },
    },
  } as Pick<PropertyModel, 'identity' | 'source'>);
  expect(prepared.status).toBe('prepared');
  return prepared.candidates.map((candidate) => candidate.strategy);
}

const label = node('label', 'string');
const count = node('count', 'number');

describe('representation candidates', () => {
  it('offers only native for a flat record', () => {
    expect(strategies([record('root', { label: 'label', count: 'count' }), label, count])).toEqual(['native']);
  });

  it('offers only native for a root array of flat records', () => {
    expect(strategies([node('root', 'array', { items: ['item'] }), record('item', { label: 'label' }), label])).toEqual(
      ['native'],
    );
  });

  it.each([
    ['record', [record('inner', { label: 'label' }), label]],
    ['array', [node('inner', 'array', { items: ['label'] }), label]],
    [
      'record union',
      [
        node('inner', 'union', { alternatives: ['a', 'b'] }),
        record('a', { label: 'label' }),
        record('b', { count: 'count' }),
        label,
        count,
      ],
    ],
    [
      'dictionary',
      [node('inner', 'record', { indexSignatures: [{ keyType: 'string', valueNodeId: 'label' }] }), label],
    ],
  ] as Array<[string, Node[]]>)('offers only a model for a record with a %s field', (_, inner) => {
    expect(strategies([record('root', { title: 'title', inner: 'inner' }), node('title', 'string'), ...inner])).toEqual(
      ['component-model'],
    );
  });

  it('offers only a model for a root array of records holding a nested record', () => {
    expect(
      strategies([
        node('root', 'array', { items: ['item'] }),
        record('item', { inner: 'inner' }),
        record('inner', { label: 'label' }),
        label,
      ]),
    ).toEqual(['component-model']);
  });

  it('offers no model for a renderable', () => {
    expect(
      strategies([
        node('root', 'renderable', {
          renderContract: { framework: 'react', exportName: 'ReactNode', declaration },
          declarations: [declaration],
        }),
      ]),
    ).toEqual([]);
  });

  it('offers no model for a tuple without a record', () => {
    expect(
      strategies([
        node('root', 'tuple', {
          items: ['label', 'count'],
          tupleElements: [
            { nodeId: 'label', label: null, optional: false, rest: false },
            { nodeId: 'count', label: null, optional: false, rest: false },
          ],
        }),
        label,
        count,
      ]),
    ).toEqual([]);
  });
});
