import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import {
  componentSignalRows,
  replaceComponentSignals,
  type ComponentSignalBody,
} from '../../src/persistence/src/session/repositories/component-signals.js';

const pointer = (seed: string) => createHash('sha256').update(seed).digest('hex');
const components = [
  { componentId: 'id-card', name: 'Card', sourcePath: '/src/Card.tsx' },
  { componentId: 'id-header', name: 'Header', sourcePath: '/src/Header.tsx' },
  { componentId: 'id-button-a', name: 'Button', sourcePath: '/src/a/Button.tsx' },
  { componentId: 'id-button-b', name: 'Button', sourcePath: '/src/b/Button.tsx' },
];
const signalId = (category: string, subject: string | null, body: string) =>
  createHash('sha256')
    .update(JSON.stringify([category, subject, body]))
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
        signalId: signalId('rejected-call', 'Tag', pointer('rejected')),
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
    expect(row!.signalId).toBe(signalId('composition-conflict', 'id-header', pointer('conflict')));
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
