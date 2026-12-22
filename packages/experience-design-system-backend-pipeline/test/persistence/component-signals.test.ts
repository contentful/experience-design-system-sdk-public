import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import {
  componentSignalRows,
  replaceComponentSignals,
  splitCapturedObservationStatus,
  type ComponentSignalBody,
} from '../../src/persistence/src/session/repositories/component-signals.js';
import type { SourceReferenceIndex } from '../../src/steps/extraction/src/types/source-references.js';

const pointer = (seed: string) => createHash('sha256').update(seed).digest('hex');
const components = [
  { componentId: 'id-card', name: 'Card', sourcePath: '/src/Card.tsx' },
  { componentId: 'id-header', name: 'Header', sourcePath: '/src/Header.tsx' },
  { componentId: 'id-button-a', name: 'Button', sourcePath: '/src/a/Button.tsx' },
  { componentId: 'id-button-b', name: 'Button', sourcePath: '/src/b/Button.tsx' },
];
const signalId = (category: string, subject: string | null, body: string, reason: string) =>
  createHash('sha256')
    .update(JSON.stringify([category, subject, `${body}:${reason}`]))
    .digest('hex');

describe('componentSignalRows', () => {
  it('indexes a rejected call under its parent with an unresolved subject name', () => {
    const body: ComponentSignalBody = {
      category: 'rejected-call',
      pointer: pointer('rejected'),
      owner: { name: 'Card', sourcePaths: [] },
      subject: 'Tag',
      reason: 'injected-or-dynamic',
      certainty: 'unknown',
    };
    expect(componentSignalRows([body], components)).toEqual([
      {
        componentId: 'id-card',
        signalId: signalId('rejected-call', 'Tag', pointer('rejected'), 'injected-or-dynamic'),
        category: 'rejected-call',
        reason: 'injected-or-dynamic',
        certainty: 'unknown',
        subjectId: null,
        subjectName: 'Tag',
        pointer: pointer('rejected'),
      },
    ]);
  });

  it('resolves a known subject to its id and keeps no name', () => {
    const [row] = componentSignalRows(
      [
        {
          category: 'composition-conflict',
          pointer: pointer('conflict'),
          owner: { name: 'Card', sourcePaths: [] },
          subject: 'Header',
          reason: 'multiple-slot-claims',
          certainty: 'ambiguous',
        },
      ],
      components,
    );
    expect(row).toMatchObject({ componentId: 'id-card', subjectId: 'id-header', subjectName: null });
    expect(row!.signalId).toBe(
      signalId('composition-conflict', 'id-header', pointer('conflict'), 'multiple-slot-claims'),
    );
  });

  it('gives one row per match when the owner or subject name is ambiguous', () => {
    const owners = componentSignalRows(
      [
        {
          category: 'rejected-call',
          pointer: pointer('ambiguous-owner'),
          owner: { name: 'Button', sourcePaths: [] },
          subject: 'Icon',
          reason: 'unknown-component',
          certainty: 'unknown',
        },
      ],
      components,
    );
    expect(owners.map((row) => row.componentId)).toEqual(['id-button-a', 'id-button-b']);
    const subjects = componentSignalRows(
      [
        {
          category: 'composition-conflict',
          pointer: pointer('ambiguous-subject'),
          owner: { name: 'Card', sourcePaths: [] },
          subject: 'Button',
          reason: 'multiple-slot-claims',
          certainty: 'ambiguous',
        },
      ],
      components,
    );
    expect(subjects.map((row) => [row.componentId, row.subjectId, row.subjectName])).toEqual([
      ['id-card', 'id-button-a', null],
      ['id-card', 'id-button-b', null],
    ]);
    expect(new Set(subjects.map((row) => row.signalId)).size).toBe(2);
  });

  it('narrows an owner by source path when the body names one', () => {
    const rows = componentSignalRows(
      [
        {
          category: 'caller-unknown',
          pointer: pointer('coverage'),
          owner: { name: 'Button', sourcePaths: ['/src/b/Button.tsx'] },
          reason: 'no absence conclusion',
          certainty: 'unknown',
        },
      ],
      components,
    );
    expect(rows).toEqual([expect.objectContaining({ componentId: 'id-button-b', subjectId: null, subjectName: null })]);
  });

  it('keeps a signal with nothing stored to point at as a row without a pointer', () => {
    const rows = componentSignalRows(
      [
        {
          category: 'caller-unknown',
          pointer: null,
          owner: { name: 'Card', sourcePaths: ['/src/Card.tsx'] },
          reason: 'no index',
          certainty: 'unknown',
        },
      ],
      components,
    );
    expect(rows).toEqual([
      expect.objectContaining({
        componentId: 'id-card',
        pointer: null,
        signalId: signalId('caller-unknown', null, 'null', 'no index'),
      }),
    ]);
  });

  it('drops a body whose owner is not a discovered component', () => {
    expect(
      componentSignalRows(
        [
          {
            category: 'rejected-call',
            pointer: pointer('orphan'),
            owner: { name: 'Missing', sourcePaths: [] },
            subject: 'Tag',
            reason: 'unknown-component',
            certainty: 'unknown',
          },
        ],
        components,
      ),
    ).toEqual([]);
  });

  it('files a rejected call only under the same-name component whose file made the call', () => {
    const rows = componentSignalRows(
      [
        {
          category: 'rejected-call',
          pointer: pointer('located-call'),
          owner: { name: 'Button', sourcePaths: ['/src/a/Button.tsx'] },
          subject: 'Tag',
          reason: 'unknown-component',
          certainty: 'unknown',
        },
      ],
      components,
    );
    expect(rows.map((row) => row.componentId)).toEqual(['id-button-a']);
  });

  it('gives one row per component whose file matches any of the body paths', () => {
    const rows = componentSignalRows(
      [
        {
          category: 'composition-conflict',
          pointer: pointer('shared-conflict'),
          owner: { name: 'Button', sourcePaths: ['/src/a/Button.tsx', '/src/b/Button.tsx', '/src/a/Button.tsx'] },
          subject: 'Card',
          reason: 'multiple-slot-claims',
          certainty: 'ambiguous',
        },
      ],
      [...components, { componentId: 'id-button-c', name: 'Button', sourcePath: '/src/c/Button.tsx' }],
    );
    expect(rows.map((row) => row.componentId)).toEqual(['id-button-a', 'id-button-b']);
  });

  it('keeps one row when byte-identical bodies share a pointer', () => {
    const body: ComponentSignalBody = {
      category: 'rejected-call',
      pointer: pointer('same-body'),
      owner: { name: 'Card', sourcePaths: ['/src/Card.tsx'] },
      subject: 'Tag',
      reason: 'external-module',
      certainty: 'unknown',
    };
    expect(componentSignalRows([body, structuredClone(body)], components)).toHaveLength(1);
  });

  it('derives the same signal ids from the same bodies', () => {
    const bodies: ComponentSignalBody[] = [
      {
        category: 'rejected-call',
        pointer: pointer('stable'),
        owner: { name: 'Card', sourcePaths: [] },
        subject: 'Tag',
        reason: 'unknown-component',
        certainty: 'unknown',
      },
    ];
    expect(componentSignalRows(bodies, components)).toEqual(componentSignalRows(structuredClone(bodies), components));
  });

  it('gives one row per reason when one body holds several', () => {
    const body: ComponentSignalBody = {
      category: 'observation',
      pointer: pointer('reference'),
      owner: { name: 'Card', sourcePaths: [] },
      reason: 'target-unresolved',
      certainty: 'unknown',
    };
    const rows = componentSignalRows([body, { ...body, reason: 'unknown-spread-keys' }], components);
    expect(rows.map((row) => row.reason)).toEqual(['target-unresolved', 'unknown-spread-keys']);
    expect(new Set(rows.map((row) => row.signalId)).size).toBe(2);
  });
});

const location = (path: string, start: number) => ({
  canonicalPath: path,
  displayPath: path,
  textHash: 'a'.repeat(64),
  startOffset: start,
  endOffset: start + 1,
  startLine: 1,
  endLine: 1,
});
const coverage = (
  outcome: 'observed' | 'not-observed' | 'unknown',
  name: string,
  componentDeclarationId: string | null,
) => ({
  name,
  sourcePath: `/src/${name}.tsx`,
  referenceCount: outcome === 'observed' ? 1 : 0,
  outcome,
  reason: `${outcome} reason`,
  componentDeclarationId,
});
function referenceIndex(declaration: string, reasons: string[]): SourceReferenceIndex {
  const declared = location(declaration, 0);
  const id = `${declaration}:${declared.textHash}:0:1`;
  return {
    schemaVersion: 1,
    semantics: 'lexical-reference-observations',
    componentDeclarationId: id,
    declaration: declared,
    files: [],
    references: [
      {
        id: `${declaration}:${declared.textHash}:5:6:jsx`,
        kind: 'jsx',
        location: location(declaration, 5),
        expression: '<Card />',
        owner: null,
        ancestors: [],
        conditions: [],
        targets: [],
        inputs: [],
        history: [],
        arguments: [],
        reasons,
      },
    ],
    summaries: [],
    coverage: 'partial',
    limits: { maxNodes: 1, maxReferences: 1, maxDepth: 1 },
    used: { nodes: 1, references: 1, files: 0, depth: 0 },
    omissions: [],
  } as unknown as SourceReferenceIndex;
}

describe('splitCapturedObservationStatus', () => {
  const split = (input: Partial<Parameters<typeof splitCapturedObservationStatus>[0]>) =>
    splitCapturedObservationStatus({ rejected: [], referenceIndexes: [], ...input });

  it('points a rejected call at the stored reference it rejects and stores no copy of it', () => {
    const card = referenceIndex('/src/Card.tsx', []);
    const header = referenceIndex('/src/Header.tsx', []);
    const result = split({
      rejected: [
        {
          parent: 'Card',
          candidate: 'Tag',
          sourcePath: '/src/Card.tsx',
          startLine: 1,
          endLine: 1,
          excerpt: '<Tag />',
          reason: 'ambiguous-component',
          compilerReasons: ['target-unresolved'],
          referenceId: header.references[0]!.id,
        },
      ],
      referenceIndexes: [
        { index: card, owner: { componentId: 'card', name: 'Card', source: '/src/Card.tsx' } },
        { index: header, owner: { componentId: 'header', name: 'Header', source: '/src/Header.tsx' } },
      ],
    });
    expect(result).not.toHaveProperty('rejected');
    expect(result.referenceIndexes.map((index) => index.componentId)).toEqual(['card', 'header']);
    expect(result.statuses.filter(({ category }) => category === 'rejected-call')).toEqual([
      {
        category: 'rejected-call',
        path: ['referenceIndexes', 1, 'references', 0],
        owner: { name: 'Card', sourcePaths: ['/src/Card.tsx'] },
        subject: 'Tag',
        reason: 'ambiguous-component',
        certainty: 'ambiguous',
      },
    ]);
  });

  it('refuses a rejected call whose reference is not stored', () => {
    const rejected = {
      parent: 'Card',
      candidate: 'Tag',
      sourcePath: '/src/Card.tsx',
      startLine: 1,
      endLine: 1,
      excerpt: '<Tag />',
      reason: 'unknown-component' as const,
    };
    expect(() => split({ rejected: [{ ...rejected, referenceId: 'missing' }] })).toThrow(
      'Rejected call has no stored reference',
    );
    expect(() => split({ rejected: [{ ...rejected, referenceId: null }] })).toThrow(
      'Rejected call has no stored reference',
    );
  });

  it('points unknown caller coverage at the stored reference index, or at nothing without one, and stores no copy', () => {
    const card = referenceIndex('/src/C.tsx', []);
    const result = split({
      callerCoverage: {
        scope: 'admitted-source',
        analysis: 'configured-lexical-references',
        coverage: 'partial',
        files: [],
        unresolvedReferences: 0,
        unownedReferences: 0,
        components: [
          coverage('observed', 'A', card.componentDeclarationId),
          coverage('not-observed', 'B', card.componentDeclarationId),
          coverage('unknown', 'C', card.componentDeclarationId),
          coverage('unknown', 'D', null),
        ],
      },
      referenceIndexes: [{ index: card, owner: { componentId: 'c', name: 'C', source: '/src/C.tsx' } }],
    });
    expect(result).not.toHaveProperty('callerCoverage');
    expect(result.statuses.filter(({ category }) => category === 'caller-unknown')).toEqual([
      {
        category: 'caller-unknown',
        path: ['referenceIndexes', 0],
        owner: { name: 'C', sourcePaths: ['/src/C.tsx'] },
        reason: 'unknown reason',
        certainty: 'unknown',
      },
      {
        category: 'caller-unknown',
        path: null,
        owner: { name: 'D', sourcePaths: ['/src/D.tsx'] },
        reason: 'unknown reason',
        certainty: 'unknown',
      },
    ]);
  });

  it('refuses unknown caller coverage naming a reference index that is not stored', () => {
    expect(() =>
      split({
        callerCoverage: {
          scope: 'admitted-source',
          analysis: 'configured-lexical-references',
          coverage: 'partial',
          files: [],
          unresolvedReferences: 0,
          unownedReferences: 0,
          components: [coverage('unknown', 'C', 'missing-declaration')],
        },
      }),
    ).toThrow('Caller coverage names a reference index that is not stored');
  });

  it('files reference index reasons under the indexed component', () => {
    const known = referenceIndex('/src/Card.tsx', ['target-unresolved']);
    const result = split({
      referenceIndexes: [{ index: known, owner: { componentId: 'card', name: 'Card', source: '/src/Card.tsx' } }],
    });
    expect(JSON.stringify(result.referenceIndexes)).not.toContain('reasons');
    expect(result.statuses).toEqual([
      {
        category: 'omission',
        path: ['referenceIndexes', 0],
        owner: { name: 'Card', sourcePaths: ['/src/Card.tsx'] },
        reason: 'coverage-partial',
        certainty: 'unknown',
      },
      {
        category: 'observation',
        path: ['referenceIndexes', 0, 'references', 0],
        owner: { name: 'Card', sourcePaths: ['/src/Card.tsx'] },
        reason: 'target-unresolved',
        certainty: 'unknown',
      },
    ]);
  });

  it('files reference index coverage and omissions as omission statuses on the stored index', () => {
    const known = {
      ...referenceIndex('/src/Card.tsx', []),
      coverage: 'complete-within-declared-bound',
      omissions: [
        { reason: 'max-reference-nodes', location: null, count: 2 },
        { reason: 'mutation-scan-budget', location: location('/src/Card.tsx', 3), count: 1 },
        { reason: 'max-reference-nodes', location: location('/src/Card.tsx', 4), count: 1 },
      ],
    } as SourceReferenceIndex;
    const result = split({
      referenceIndexes: [{ index: known, owner: { componentId: 'card', name: 'Card', source: '/src/Card.tsx' } }],
    });
    expect(result.referenceIndexes[0]).not.toHaveProperty('coverage');
    expect(result.referenceIndexes[0]).not.toHaveProperty('omissions');
    expect(result.statuses.map(({ category, path, reason }) => [category, path, reason])).toEqual([
      ['omission', ['referenceIndexes', 0], 'max-reference-nodes'],
      ['omission', ['referenceIndexes', 0], 'mutation-scan-budget'],
    ]);
  });

  it('stores each index under its own owner when two components share one declaration', () => {
    const shared = referenceIndex('/src/Button.tsx', []);
    const result = split({
      referenceIndexes: [
        { index: shared, owner: { componentId: 'button', name: 'Button', source: '/src/Button.tsx' } },
        { index: shared, owner: { componentId: 'primary', name: 'PrimaryButton', source: '/src/Button.tsx' } },
      ],
    });
    expect(result.referenceIndexes.map((index) => index.componentId)).toEqual(['button', 'primary']);
  });
});

describe('replaceComponentSignals', () => {
  it('replaces the session rows and reads them back by component id', () => {
    const db = session.openPipelineDb(':memory:');
    const { sessionId } = session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
    db.prepare(`INSERT INTO components (session_id, component_id) VALUES (?, 'id-card')`).run(sessionId);
    const rows = componentSignalRows(
      [
        {
          category: 'rejected-call',
          pointer: pointer('first'),
          owner: { name: 'Card', sourcePaths: [] },
          subject: 'Tag',
          reason: 'unknown-component',
          certainty: 'unknown',
        },
      ],
      components,
    );
    replaceComponentSignals(db, sessionId, rows);
    replaceComponentSignals(db, sessionId, rows);
    expect(
      db
        .prepare('SELECT * FROM component_signals WHERE session_id=? AND component_id=?')
        .all(sessionId, 'id-card')
        .map((row) => ({ ...row })),
    ).toEqual([
      {
        session_id: sessionId,
        component_id: 'id-card',
        signal_id: rows[0]!.signalId,
        category: 'rejected-call',
        reason: 'unknown-component',
        certainty: 'unknown',
        subject_id: null,
        subject_name: 'Tag',
        slot_name: null,
        pointer: pointer('first'),
        resolved_by: null,
      },
    ]);
    db.prepare(
      `INSERT INTO component_signals (session_id, component_id, signal_id, category, reason, certainty, pointer)
       VALUES (?, 'id-card', 'other-writer', 'review', 'held', 'unknown', ?)`,
    ).run(sessionId, pointer('review'));
    replaceComponentSignals(db, sessionId, []);
    expect(
      db
        .prepare('SELECT category FROM component_signals')
        .all()
        .map((row) => row.category),
    ).toEqual(['review']);
    db.close();
  });
});
