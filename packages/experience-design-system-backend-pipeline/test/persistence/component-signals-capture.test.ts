import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { captureComposeAndPublishExtractionSource } from '../../src/steps/extraction/source-evidence/capture-compose-and-publish.js';
import { openCapturedSource } from '../../src/persistence/src/session/repositories/source-evidence-store/reader.js';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import { SourceStoreUnavailableError } from '../../src/persistence/src/session/repositories/managed-raw-source-read.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';

let root: string;
const card = (root: string) => join(root, 'Card.tsx');
const otherCard = (root: string) => join(root, 'other', 'Card.tsx');
const item = (root: string) => join(root, 'Item.tsx');

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'component-signals-')));
  mkdirSync(join(root, 'other'));
  writeFileSync(
    item(root),
    'export interface ItemProps { label: string }\nexport function Item(props: ItemProps) { return <span>{props.label}</span>; }',
  );
  writeFileSync(
    card(root),
    [
      "import { Children, isValidElement, type ReactElement } from 'react';",
      "import { Tag } from 'external-lib';",
      "import { Item, type ItemProps } from './Item';",
      'export interface CardProps { a: boolean; children: ReactElement<ItemProps> | ReactElement<ItemProps>[]; actions?: ReactElement<ItemProps> | ReactElement<ItemProps>[] }',
      'export function Card({ a, children, actions }: CardProps) {',
      '  const items = Children.toArray(children).filter((child) => isValidElement(child) && child.type === Item);',
      '  const extra = Children.toArray(actions).filter((child) => isValidElement(child) && child.type === Item);',
      '  return <div>{a ? <Tag /> : <Tag />}<nav>{items}</nav><div>{extra}</div></div>;',
      '}',
    ].join('\n'),
  );
  writeFileSync(otherCard(root), 'export function Card(props: { title: string }) { return <p>{props.title}</p>; }');
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'preserve' } }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function publish(
  root: string,
  filePaths: string[],
  run: typeof captureComposeAndPublishExtractionSource = captureComposeAndPublishExtractionSource,
) {
  const extraction = await extractReactComponents(filePaths, undefined, { projectRoot: root, evidenceFilePaths: [] });
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'component-signals-session-')));
  const db = session.openPipelineDb(join(directory, 'pipeline.sqlite'));
  const { sessionId } = session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const stepId = session.createStep(db, sessionId, 'analyze extract', {});
  const { components } = extraction;
  session.storeRawComponents(db, sessionId, components, { extractionDiagnostics: extraction.extractionDiagnostics });
  const options = {};
  const result = await run(
    db,
    {
      sessionId,
      stepId,
      components,
      captureRequest: {
        projectRoot: root,
        filePaths,
        evidenceFilePaths: [],
        inventory: extraction.sourceInventory,
        compilerSources: extraction.compilerSources,
        components: components.map((component) => ({
          componentId: deriveComponentId(component.name, component.source),
          name: component.name,
          sourcePath: component.sourcePath,
        })),
      },
      scannedFiles: filePaths.map((path) => relative(root, path)),
      extractionDiagnostics: extraction.extractionDiagnostics,
    },
    options,
  );
  const reopened = openCapturedSource(db, sessionId, result.sourceEvidenceHandle, options);
  if (reopened.readiness === 'ready') reopened.authority.close();
  const rows = db
    .prepare('SELECT * FROM component_signals WHERE session_id=? ORDER BY category, component_id, signal_id')
    .all(sessionId)
    .map((row) => ({ ...row }) as Record<string, string | null>);
  if (reopened.readiness !== 'ready') {
    let loadError: unknown;
    try {
      session.loadRawComponents(db, sessionId);
    } catch (error) {
      loadError = error;
    }
    db.close();
    rmSync(directory, { recursive: true, force: true });
    return { rows, bodies: new Map<string, Record<string, unknown>>(), readiness: reopened, loadError };
  }
  const opened = openCapturedSource(db, sessionId, result.sourceEvidenceHandle, options);
  if (opened.readiness !== 'ready') throw new Error(opened.reason);
  const bodies = new Map(
    rows.map((row) => [
      row.pointer!,
      opened.authority.readBoundedRecord({ ref: row.pointer! }) as Record<string, unknown>,
    ]),
  );
  opened.authority.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
  return { rows, bodies, readiness: { readiness: 'ready' as const } };
}

describe('component signals from a published capture', () => {
  let published: Awaited<ReturnType<typeof publish>>;
  const cardId = () => deriveComponentId('Card', card(root));
  const itemId = () => deriveComponentId('Item', item(root));
  beforeAll(async () => {
    published = await publish(root, [card(root), item(root), otherCard(root)]);
  });

  it('writes every family', () => {
    expect(new Set(published.rows.map((row) => row.category))).toEqual(
      new Set(['rejected-call', 'caller-unknown', 'composition-conflict', 'observation', 'omission']),
    );
  });

  it('keeps no status in the stored bodies the signals point at', () => {
    for (const body of published.bodies.values())
      for (const key of ['reason', 'compilerReasons', 'outcome', 'reasons', 'coverage', 'omissions'])
        expect(body).not.toHaveProperty(key);
  });

  it('moves reference index reasons to observation signals on the indexed component', () => {
    const rows = published.rows.filter((row) => row.category === 'observation');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((row) => row.component_id)).toEqual(expect.arrayContaining([cardId(), itemId()]));
    const holders = new Map<string, Set<string>>();
    for (const row of rows) {
      expect(row.certainty).toBe('unknown');
      const body = published.bodies.get(row.pointer!)!;
      const holder = 'inputName' in body ? 'summary' : 'targets' in body ? 'reference' : 'caller-value';
      holders.set(holder, (holders.get(holder) ?? new Set()).add(row.reason!));
    }
    expect(holders.get('summary')).toContain('incoming-caller-coverage-open');
    expect(holders.get('reference')).toContain('target-unresolved');
    expect(holders.get('caller-value')).toContain('unknown-spread-keys');
    expect(new Set(rows.map((row) => row.signal_id)).size).toBe(rows.length);
  });

  it('moves reference index coverage to omission signals on the stored index of the indexed component', () => {
    const rows = published.rows.filter((row) => row.category === 'omission');
    expect(rows.map((row) => row.component_id).sort()).toEqual(
      [cardId(), itemId(), deriveComponentId('Card', otherCard(root))].sort(),
    );
    for (const row of rows) {
      expect([row.reason, row.certainty]).toEqual(['coverage-partial', 'unknown']);
      expect(published.bodies.get(row.pointer!)).toMatchObject({ semantics: 'lexical-reference-observations' });
    }
  });

  it('points each rejected call site at the stored reference it rejects, under the calling file only', () => {
    const rows = published.rows.filter((row) => row.category === 'rejected-call');
    expect(rows).toEqual([
      expect.objectContaining({ component_id: cardId(), subject_id: null, subject_name: 'Tag' }),
      expect.objectContaining({ component_id: cardId(), subject_id: null, subject_name: 'Tag' }),
    ]);
    expect(new Set(rows.map((row) => row.pointer)).size).toBe(2);
    for (const row of rows) {
      expect(row.reason).toBe('unknown-component');
      expect(published.bodies.get(row.pointer!)).toMatchObject({
        kind: 'jsx',
        expression: '<Tag />',
        location: expect.objectContaining({ canonicalPath: card(root), binding: 'verified' }),
      });
    }
  });

  it('indexes a composition conflict by parent and child ids', () => {
    const rows = published.rows.filter((row) => row.category === 'composition-conflict');
    expect(rows).toEqual([
      expect.objectContaining({ component_id: cardId(), subject_id: itemId(), subject_name: null }),
    ]);
    expect(published.bodies.get(rows[0]!.pointer!)).toMatchObject({ parent: 'Card', child: 'Item' });
  });

  it('points unknown caller coverage at the stored reference index of the component it describes', () => {
    const rows = published.rows.filter((row) => row.category === 'caller-unknown');
    expect(rows.length).toBeGreaterThan(0);
    const omissions = new Map(
      published.rows.filter((row) => row.category === 'omission').map((row) => [row.component_id, row.pointer]),
    );
    for (const row of rows) {
      expect(published.bodies.get(row.pointer!)).toMatchObject({ semantics: 'lexical-reference-observations' });
      expect(row.pointer).toBe(omissions.get(row.component_id));
      expect(row.reason).not.toBe('');
      expect([row.subject_id, row.subject_name]).toEqual([null, null]);
    }
  });

  it('reproduces the same signal ids and pointers on re-extraction', async () => {
    const again = await publish(root, [card(root), item(root), otherCard(root)]);
    const keys = (rows: typeof published.rows) =>
      rows.map(({ component_id, signal_id, pointer }) => ({ component_id, signal_id, pointer }));
    expect(keys(again.rows)).toEqual(keys(published.rows));
  });
});

describe('a composition conflict shared by same-name components', () => {
  let shared: string;
  const conflictingCard = (dir: string) =>
    [
      "import { Children, isValidElement, type ReactElement } from 'react';",
      "import { Item, type ItemProps } from '../Item';",
      'export interface CardProps { children: ReactElement<ItemProps> | ReactElement<ItemProps>[]; actions?: ReactElement<ItemProps> | ReactElement<ItemProps>[] }',
      'export function Card({ children, actions }: CardProps) {',
      '  const items = Children.toArray(children).filter((child) => isValidElement(child) && child.type === Item);',
      '  const extra = Children.toArray(actions).filter((child) => isValidElement(child) && child.type === Item);',
      `  return <div data-dir="${dir}"><nav>{items}</nav><div>{extra}</div></div>;`,
      '}',
    ].join('\n');
  beforeAll(() => {
    shared = realpathSync.native(mkdtempSync(join(tmpdir(), 'component-signals-shared-')));
    for (const dir of ['a', 'b']) {
      mkdirSync(join(shared, dir));
      writeFileSync(join(shared, dir, 'Card.tsx'), conflictingCard(dir));
    }
    writeFileSync(
      join(shared, 'Item.tsx'),
      'export interface ItemProps { label: string }\nexport function Item(props: ItemProps) { return <span>{props.label}</span>; }',
    );
    writeFileSync(join(shared, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'preserve' } }));
  });
  afterAll(() => rmSync(shared, { recursive: true, force: true }));

  it('files the conflict under every component whose file holds one of its claims', async () => {
    const files = ['a/Card.tsx', 'b/Card.tsx', 'Item.tsx'].map((path) => join(shared, path));
    const { rows, bodies } = await publish(shared, files);
    const conflicts = rows.filter((row) => row.category === 'composition-conflict');
    expect(conflicts.map((row) => row.component_id).sort()).toEqual(
      [deriveComponentId('Card', files[0]!), deriveComponentId('Card', files[1]!)].sort(),
    );
    expect(new Set(conflicts.map((row) => row.pointer)).size).toBe(1);
    const claims = bodies.get(conflicts[0]!.pointer!)!.claims as Array<{ source?: { path?: string } }>;
    expect(new Set(claims.map((claim) => claim.source?.path))).toEqual(new Set([files[0], files[1]]));
    for (const row of conflicts) expect(row.subject_id).toBe(deriveComponentId('Item', files[2]!));
  });
});

describe('a store written at an older revision', () => {
  it('refuses to load the session and asks for extraction again', async () => {
    vi.resetModules();
    vi.doMock('../../src/persistence/src/session/repositories/source-evidence-store/types.js', async (original) => ({
      ...(await original<object>()),
      CAPTURED_SOURCE_REVISION: 'source-evidence-v4',
    }));
    try {
      const older = await import('../../src/steps/extraction/source-evidence/capture-compose-and-publish.js');
      const { readiness, loadError } = await publish(
        root,
        [card(root), item(root)],
        older.captureComposeAndPublishExtractionSource,
      );
      expect(readiness).toMatchObject({ readiness: 'unavailable', reason: 'Invalid logical source envelope identity' });
      expect(loadError).toBeInstanceOf(SourceStoreUnavailableError);
      expect(loadError).toMatchObject({
        reason: 'Invalid logical source envelope identity',
        message: expect.stringContaining('Run extraction again.'),
      });
    } finally {
      vi.doUnmock('../../src/persistence/src/session/repositories/source-evidence-store/types.js');
      vi.resetModules();
    }
  });

  it('opens the current revision', async () => {
    const { readiness } = await publish(root, [card(root), item(root)]);
    expect(readiness).toEqual({ readiness: 'ready' });
  });
});
