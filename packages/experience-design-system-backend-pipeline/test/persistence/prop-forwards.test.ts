import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStep, getOrCreateSession, openPipelineDb } from '../../src/persistence/src/session/repositories/db.js';
import { readComponentFacts } from '../../src/persistence/src/session/repositories/component-facts-validation.js';
import { preparePropForwards } from '../../src/persistence/src/session/repositories/prop-forwards.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { captureSourceEvidence } from '../../src/steps/extraction/index.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { publishCapturedExtraction } from '../helpers/captured-extraction.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';

const button = `import { forwardRef, type ReactNode } from 'react';
export function Button({ variant, tone, active, label, size, style, items, icon, children }: {
  variant: 'a' | 'b'; tone?: string; active?: boolean; label?: string; size?: string;
  style?: { color?: string }; items?: string[]; icon?: unknown; children?: ReactNode;
}) {
  return <button className={variant} data-tone={tone} disabled={active} title={label} data-size={size}>{children}</button>;
}
export const Fancy = forwardRef<HTMLDivElement, { tone: string }>(function Fancy({ tone }, ref) {
  return <div ref={ref} title={tone} />;
});`;

const card = (body: string) => `import { Button, Fancy } from './Button';
function Local({ size }: { size: string }) { return <i title={size} />; }
const id = (value: string) => value;
export function Card({ variant, ctaTone, size, theme, disabled, fallback }: {
  variant: 'a' | 'b'; ctaTone: string; size: string; theme: { variant: 'a' | 'b' }; disabled: boolean; fallback?: string;
}) {
  return <div>${body}</div>;
}`;

describe('prop forwards', () => {
  let db: DatabaseSync;
  let sessionId: string;
  let root: string;

  beforeEach(() => {
    db = openPipelineDb(':memory:');
    sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
    root = mkdtempSync(join(tmpdir(), 'prop-forwards-'));
  });
  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const extract = (cardBody: string) => extractFiles({ 'Button.tsx': button, 'Card.tsx': card(cardBody) });
  const extractFiles = async (files: Record<string, string>) => {
    const filePaths = Object.entries(files).map(([name, text]) => {
      writeFileSync(join(root, name), text);
      return join(root, name);
    });
    const extraction = await extractReactComponents(filePaths, undefined, { projectRoot: root });
    const capture = await captureSourceEvidence({
      projectRoot: root,
      filePaths,
      inventory: extraction.sourceInventory,
      compilerSources: extraction.compilerSources,
    });
    publishCapturedExtraction(
      db,
      {
        sessionId,
        stepId: createStep(db, sessionId, 'analyze extract', {}),
        components: extraction.components,
        capture,
      },
      { storageDirectory: root },
    );
    return extraction.components;
  };
  const rows = () =>
    db
      .prepare(
        'SELECT parent_id, parent_prop, child_id, child_prop, strength FROM prop_forwards WHERE session_id = ? ORDER BY parent_prop',
      )
      .all(sessionId)
      .map((row) => ({ ...row }));

  it('stores the parent and child prop of each forward, including renamed ones', async () => {
    const components = await extract(
      '<Button variant={variant} tone={ctaTone} /><Local size={size} /><Unknown x={size} />',
    );
    const [cardId, buttonId] = [
      deriveComponentId('Card', components.find((item) => item.name === 'Card')!.source),
      deriveComponentId('Button', components.find((item) => item.name === 'Button')!.source),
    ];
    expect(rows()).toEqual([
      { parent_id: cardId, parent_prop: 'ctaTone', child_id: buttonId, child_prop: 'tone', strength: 'inferred' },
      { parent_id: cardId, parent_prop: 'variant', child_id: buttonId, child_prop: 'variant', strength: 'inferred' },
    ]);
  }, 60_000);

  it('stores nothing for an unresolved destination and counts it', async () => {
    const components = await extract('<Local size={size} /><Unknown x={size} />');
    expect(rows()).toEqual([]);
    const prepared = preparePropForwards(
      components,
      components.map((item) => readComponentFacts(item.componentFacts)),
    );
    expect(prepared).toEqual({ rows: [], unresolved: 2, transformed: 0 });
  }, 60_000);

  it('replaces the rows when extraction runs again', async () => {
    await extract('<Button variant={variant} tone={ctaTone} />');
    await extract('<Button variant={variant} />');
    expect(rows().map((row) => `${row.parent_prop}>${row.child_prop}`)).toEqual(['variant>variant']);
  }, 60_000);

  it('cascades when the child component is deleted', async () => {
    const components = await extract('<Button variant={variant} tone={ctaTone} />');
    const buttonId = deriveComponentId('Button', components.find((item) => item.name === 'Button')!.source);
    db.prepare('DELETE FROM components WHERE session_id = ? AND component_id = ?').run(sessionId, buttonId);
    expect(rows()).toEqual([]);
  }, 60_000);

  const prepare = (components: RawComponentDefinition[]) =>
    preparePropForwards(
      components,
      components.map((item) => readComponentFacts(item.componentFacts)),
    );

  it('counts a nested input path as unresolved instead of forwarding the whole prop', async () => {
    const components = await extract('<Button variant={theme.variant} />');
    expect(rows()).toEqual([]);
    expect(prepare(components)).toEqual({ rows: [], unresolved: 1, transformed: 0 });
  }, 60_000);

  it('neither stores nor counts a value passed into a child slot', async () => {
    const components = await extract('<Button variant={variant}>{ctaTone}</Button>');
    expect(rows().map((row) => `${row.parent_prop}>${row.child_prop}`)).toEqual(['variant>variant']);
    expect(prepare(components).unresolved).toBe(0);
  }, 60_000);

  it('merges two call sites of the same forward and keeps the stronger strength', async () => {
    const components = await extract('<Button variant={variant} /><Button variant={variant} />');
    expect(prepare(components).rows).toHaveLength(1);
    const reads = components.map((item) => readComponentFacts(item.componentFacts));
    const card = components.findIndex((item) => item.name === 'Card');
    const witnesses = reads[card]!.facts!.sourceObservations!.inputOutput!.witnesses.filter(
      (witness) => witness.kind === 'receiver-input',
    );
    witnesses[1]!.strength = 'exact';
    expect(preparePropForwards(components, reads).rows.map((row) => row.strength)).toEqual(['exact']);
  }, 60_000);
  it('stores pass-through values and counts transformed ones', async () => {
    const components = await extract(
      [
        '<Button variant={variant} />',
        '<Button tone={`${ctaTone}-strong`} />',
        '<Button active={!disabled} />',
        "<Button label={fallback ?? 'none'} />",
        '<Button size={disabled ? size : theme.variant} />',
        '<Button tone={String(ctaTone)} />',
        '<Button style={{ color: ctaTone }} />',
        '<Button items={[ctaTone]} />',
        '<Button icon={<Fancy tone={ctaTone} />} />',
        '<Button tone={id(ctaTone)} />',
      ].join(''),
    );
    const card = components.find((item) => item.name === 'Card')!;
    const flags = card
      .componentFacts!.sourceObservations!.inputOutput!.witnesses.filter((witness) => witness.kind === 'receiver-input')
      .map((witness) => `${witness.inputPath.join('.')}>${witness.destination!.inputName}:${witness.transformed}`);
    expect(flags).toEqual([
      'variant>variant:false',
      'ctaTone>tone:true',
      'disabled>active:true',
      'fallback>label:false',
      'size>size:false',
      'theme.variant>size:false',
      'ctaTone>tone:true',
      'ctaTone>style:true',
      'ctaTone>items:true',
      'ctaTone>tone:false',
      'ctaTone>icon:true',
      'ctaTone>tone:true',
    ]);
    const name = new Map(components.map((item) => [deriveComponentId(item.name, item.source), item.name]));
    expect(rows().map((row) => `${row.parent_prop}>${name.get(String(row.child_id))}.${row.child_prop}`)).toEqual([
      'ctaTone>Fancy.tone',
      'fallback>Button.label',
      'size>Button.size',
      'variant>Button.variant',
    ]);
    expect(prepare(components)).toMatchObject({ unresolved: 1, transformed: 7 });
  }, 60_000);
  it('resolves children wrapped in forwardRef or memo to the wrapped component', async () => {
    const components = await extractFiles({
      'Kids.tsx': `import React, { forwardRef, memo } from 'react';
export const Ref = forwardRef<HTMLDivElement, { tone: string }>(function Ref({ tone }, ref) { return <div ref={ref} title={tone} />; });
export const Memo = memo(function Memo({ tone }: { tone: string }) { return <i title={tone} />; });
export const QualifiedRef = React.forwardRef<HTMLDivElement, { tone: string }>(function QualifiedRef({ tone }, ref) { return <b ref={ref} title={tone} />; });
export const QualifiedMemo = React.memo(function QualifiedMemo({ tone }: { tone: string }) { return <s title={tone} />; });
export const Nested = React.memo(forwardRef<HTMLDivElement, { tone: string }>(function Nested({ tone }, ref) { return <u ref={ref} title={tone} />; }));`,
      'Badge.tsx': `import { memo } from 'react';
function Badge({ tone }: { tone: string }) { return <span title={tone} />; }
export default memo(Badge);`,
      'Card.tsx': `import { Ref, Memo, QualifiedRef, QualifiedMemo, Nested } from './Kids';
import Badge from './Badge';
export function Card({ tone }: { tone: string }) {
  return <div><Ref tone={tone} /><Memo tone={tone} /><QualifiedRef tone={tone} /><QualifiedMemo tone={tone} /><Nested tone={tone} /><Badge tone={tone} /></div>;
}`,
    });
    const name = new Map(components.map((item) => [deriveComponentId(item.name, item.source), item.name]));
    expect(
      rows()
        .map((row) => `${row.parent_prop}>${name.get(String(row.child_id))}.${row.child_prop}`)
        .sort(),
    ).toEqual([
      'tone>Badge.tone',
      'tone>Memo.tone',
      'tone>Nested.tone',
      'tone>QualifiedMemo.tone',
      'tone>QualifiedRef.tone',
      'tone>Ref.tone',
    ]);
    expect(prepare(components).unresolved).toBe(0);
  }, 60_000);
});
