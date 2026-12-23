import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createStep,
  getOrCreateSession,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import { readComponentFacts } from '../../src/persistence/src/session/repositories/component-facts-validation.js';
import { preparePropForwards } from '../../src/persistence/src/session/repositories/prop-forwards.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { captureSourceEvidence } from '../../src/steps/extraction/index.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { publishCapturedExtraction } from '../helpers/captured-extraction.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';

const button = `import { forwardRef } from 'react';
export function Button({ variant, tone }: { variant: 'a' | 'b'; tone?: string }) {
  return <button className={variant} data-tone={tone} />;
}
export const Fancy = forwardRef<HTMLDivElement, { tone: string }>(function Fancy({ tone }, ref) {
  return <div ref={ref} title={tone} />;
});`;

const card = (body: string) => `import { Button, Fancy } from './Button';
function Local({ size }: { size: string }) { return <i title={size} />; }
export function Card({ variant, ctaTone, size }: { variant: 'a' | 'b'; ctaTone: string; size: string }) {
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

  const extract = async (cardBody: string) => {
    writeFileSync(join(root, 'Button.tsx'), button);
    writeFileSync(join(root, 'Card.tsx'), card(cardBody));
    const filePaths = [join(root, 'Button.tsx'), join(root, 'Card.tsx')];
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
      '<Button variant={variant} tone={ctaTone} /><Fancy tone={ctaTone} /><Local size={size} /><Unknown x={size} />',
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
    const components = await extract('<Fancy tone={ctaTone} /><Local size={size} /><Unknown x={size} />');
    expect(rows()).toEqual([]);
    const prepared = preparePropForwards(
      components,
      components.map((item) => readComponentFacts(item.componentFacts)),
    );
    expect(prepared).toEqual({ rows: [], unresolved: 3 });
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

  it('keeps the stronger strength when two call sites prove the same forward', () => {
    const component = (name: string, props: string[]): RawComponentDefinition => ({
      name,
      source: `src/${name}.tsx`,
      framework: 'react',
      props: props.map((prop) => ({ name: prop, type: 'string', required: true })),
      slots: [],
    });
    const card = deriveComponentId('Card', 'src/Card.tsx');
    const target = deriveComponentId('Button', 'src/Button.tsx');
    const forward = { parentId: card, parentProp: 'variant', childId: target, childProp: 'variant' };
    storeRawComponents(db, sessionId, [component('Card', ['variant']), component('Button', ['variant'])], {
      propForwards: [
        { ...forward, strength: 'inferred' },
        { ...forward, strength: 'exact' },
        { ...forward, strength: 'inferred' },
      ],
    });
    expect(rows().map((row) => row.strength)).toEqual(['exact']);
  });
});
