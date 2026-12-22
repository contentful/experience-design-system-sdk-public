import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractReactComponents } from '../../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { readOmissionProof } from '../../../src/steps/extraction/src/types/omission-proof.js';
import { captureSourceEvidence } from '../../../src/steps/extraction/index.js';
import {
  createStep,
  getOrCreateSession,
  openPipelineDb,
} from '../../../src/persistence/src/session/repositories/db.js';
import { publishCapturedExtraction } from '../../helpers/captured-extraction.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

async function extract(source: string, name = 'Example') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'react-omission-proofs-')));
  roots.push(root);
  const path = join(root, 'Example.tsx');
  writeFileSync(path, source);
  const component = (await extractReactComponents([path])).components.find((entry) => entry.name === name)!;
  const proofs = Object.fromEntries(
    component.props.map((prop) => [
      prop.name,
      prop.omissionProof
        ? {
            kind: prop.omissionProof.kind,
            calls: prop.omissionProof.calls.map(({ startOffset, endOffset }) => ({ startOffset, endOffset })),
          }
        : null,
    ]),
  );
  const at = (text: string) => {
    const start = source.indexOf(text);
    return { startOffset: start, endOffset: start + text.length };
  };
  return { proofs, at };
}

describe('omission proofs at extraction', () => {
  it('proves an optional void callback called only through guards in intrinsic handlers', async () => {
    const source = `
      interface Props {
        label: string;
        onDismiss?: () => void;
        onOpen?: () => void;
      }
      export function Example({ label, onDismiss, onOpen }: Props) {
        const dismiss = () => {
          onDismiss?.();
        };
        return (
          <div>
            <button onClick={dismiss}>{label}</button>
            <button onClick={() => { if (onOpen) onOpen(); }}>open</button>
          </div>
        );
      }
    `;
    const { proofs, at } = await extract(source);
    expect(proofs).toEqual({
      label: null,
      onDismiss: {
        kind: 'runtime-callback',
        calls: [at('onDismiss?.()')],
      },
      onOpen: {
        kind: 'runtime-callback',
        calls: [at('onOpen()')],
      },
    });
  });

  it('proves the callback when the component reads its props object by member', async () => {
    const source = `
      type Props = { label: string; onClose?: () => void };
      export const Example = (props: Props) => <button onClick={() => props.onClose?.()}>{props.label}</button>;
    `;
    const { proofs, at } = await extract(source);
    expect(proofs.label).toBeNull();
    expect(proofs.onClose).toMatchObject({ kind: 'runtime-callback', calls: [at('props.onClose?.()')] });
  });

  it('gives no proof to a callback that can reach the output or the application unguarded', async () => {
    const { proofs } = await extract(`
      import { track } from './track';
      import { Picker } from './picker';
      interface Props {
        onSelect?: () => void;
        onFormat?: () => string;
        onPick?: () => void;
        onTrack?: () => void;
        onSave?: () => void;
        onSpread?: () => void;
        onRequired: () => void;
      }
      export function Example({ onSelect, onFormat, onPick, onTrack, onSave, onSpread, onRequired }: Props) {
        track(onTrack);
        return (
          <div>
            <a onClick={onSelect} />
            <button onClick={() => { onFormat?.(); }} />
            <Picker onChange={() => { onPick?.(); }} />
            <button onClick={() => onSave && onSave()} />
            <button {...{ id: 'x' }} onClick={() => { onSpread?.(); }} />
            <button onClick={() => { onRequired(); }} />
          </div>
        );
      }
    `);
    expect(proofs).toEqual({
      onSelect: null,
      onFormat: null,
      onPick: null,
      onTrack: null,
      onSave: null,
      onSpread: null,
      onRequired: null,
    });
  });

  it('gives no proof to an input the component leaves unread, since a parent can read it from the element', async () => {
    const source = `
      import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
      export interface TabProps {
        label: string;
        disabled?: boolean;
        children: ReactNode;
      }
      export function Tab({ children }: TabProps) {
        return <div role="tabpanel">{children}</div>;
      }
      export function Tabs({ children }: { children: ReactNode }) {
        const tabs = Children.toArray(children).filter(
          (child): child is ReactElement<TabProps> => isValidElement(child) && child.type === Tab,
        );
        return <div>{tabs.map((tab) => <button disabled={tab.props.disabled}>{tab.props.label}</button>)}</div>;
      }
    `;
    const { proofs } = await extract(source, 'Tab');
    expect(proofs).toEqual({ label: null, disabled: null });
  });

  it('gives no proof when the props object, arguments, an alias or a default may carry the callback', async () => {
    for (const source of [
      `export function Example(props: { onClose?: () => void }) { return <button onClick={() => props.onClose?.()}><Child {...props} /></button>; }
       function Child(props: object) { return <div />; }`,
      `export function Example({ onClose }: { onClose?: () => void }) { const all = arguments[0]; return <button onClick={() => { onClose?.(); all.onClose(); }} />; }`,
      `export function Example({ onClose, onClose: raw }: { onClose?: () => void }) { raw?.(); return <button onClick={() => onClose?.()} />; }`,
      `export function Example({ onClose = () => {} }: { onClose?: () => void }) { return <button onClick={() => onClose?.()} />; }`,
    ]) {
      const { proofs } = await extract(source);
      expect(proofs.onClose).toBeNull();
    }
  });

  it('reads back only a well-formed stored proof', () => {
    const stored = { kind: 'runtime-callback', calls: [{ fileId: 'src-1', start: 4, end: 9 }] };
    expect(readOmissionProof(JSON.stringify(stored))).toEqual(stored);
    expect(readOmissionProof(null)).toBeNull();
    expect(readOmissionProof('{not json')).toBeNull();
    expect(readOmissionProof(JSON.stringify({ ...stored, calls: [] }))).toBeNull();
    expect(readOmissionProof(JSON.stringify({ ...stored, kind: 'unread' }))).toBeNull();
    expect(readOmissionProof(JSON.stringify({ ...stored, calls: [{ start: 4, end: 9 }] }))).toBeNull();
  });

  it('stores each call by captured file id and stores nothing when the captured file changed', async () => {
    const source = `export function Example({ onClose }: { onClose?: () => void }) { return <button onClick={() => onClose?.()} />; }`;
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'react-omission-proofs-')));
    roots.push(root);
    const path = join(root, 'Example.tsx');
    writeFileSync(path, source);
    const extraction = await extractReactComponents([path], undefined, { projectRoot: root });
    const stored = async (database: string) => {
      const db = openPipelineDb(join(root, database));
      try {
        const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
        const capture = await captureSourceEvidence({ projectRoot: root, filePaths: [path] });
        publishCapturedExtraction(db, {
          sessionId,
          stepId: createStep(db, sessionId, 'analyze extract', {}),
          components: extraction.components,
          scannedFiles: [path],
          capture,
        });
        const row = db.prepare("SELECT omission_proof_json FROM raw_props WHERE name = 'onClose'").get() as {
          omission_proof_json: string | null;
        };
        return { proof: readOmissionProof(row.omission_proof_json), fileId: capture.files[0]!.fileId };
      } finally {
        db.close();
      }
    };
    const start = source.indexOf('onClose?.()');
    const current = await stored('current.db');
    expect(current.proof).toEqual({
      kind: 'runtime-callback',
      calls: [{ fileId: current.fileId, start, end: start + 'onClose?.()'.length }],
    });
    writeFileSync(path, `\n${source}`);
    expect((await stored('changed.db')).proof).toBeNull();
  });
});
