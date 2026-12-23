import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { extractReactComponents } from '../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { captureSourceEvidence } from '../src/steps/extraction/index.js';
import { readOmissionProof } from '../src/steps/extraction/src/types/omission-proof.js';
import {
  createStep,
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
} from '../src/persistence/src/session/repositories/db.js';
import { IndexedEvidenceReader } from '../src/source-evidence/indexed-evidence/read.js';
import { writeIndexedEvidence } from '../src/source-evidence/indexed-evidence/write.js';
import { publishCapturedExtraction } from './helpers/captured-extraction.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

const sources = {
  'Alert.tsx': `import { useState } from 'react';
export interface AlertProps { message: string; dismissible?: boolean; onDismiss?: () => void }
export function Alert({ message, dismissible = false, onDismiss }: AlertProps) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  const dismiss = () => {
    setDismissed(true);
    onDismiss?.();
  };
  return <div role="status"><p>{message}</p>{dismissible && <button type="button" onClick={dismiss}>x</button>}</div>;
}
`,
  'Tabs.tsx': `import { useState } from 'react';
export interface TabsProps { labels: string[]; defaultIndex?: number; onChange?: (index: number) => void }
export function Tabs({ labels, defaultIndex = 0, onChange }: TabsProps) {
  const [selectedIndex, setSelectedIndex] = useState(defaultIndex);
  const select = (index: number) => {
    setSelectedIndex(index);
    onChange?.(index);
  };
  return <div role="tablist">{labels.map((label, index) => <button key={label} aria-selected={index === selectedIndex} onClick={() => select(index)}>{label}</button>)}</div>;
}
`,
  'Button.tsx': `export interface ButtonProps { label: string; href?: string; onClick?: () => void }
export function Button({ label, href, onClick }: ButtonProps) {
  if (href !== undefined) return <a href={href} onClick={onClick}>{label}</a>;
  return <button type="button" onClick={onClick}>{label}</button>;
}
`,
};

it('lists the stored omission proofs as the indexed input omission proofs', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'indexed-omission-proofs-')));
  roots.push(root);
  const paths = Object.entries(sources).map(([file, text]) => {
    const path = join(root, file);
    writeFileSync(path, text);
    return path;
  });
  const extraction = await extractReactComponents(paths, undefined, { projectRoot: root });
  const db = openPipelineDb(join(root, 'pipeline.db'));
  try {
    const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
    publishCapturedExtraction(db, {
      sessionId,
      stepId: createStep(db, sessionId, 'analyze extract', {}),
      components: extraction.components,
      capture: await captureSourceEvidence({ projectRoot: root, filePaths: paths }),
    });
    const stored = (
      db
        .prepare(
          `SELECT c.name AS component, p.name AS inputName, p.omission_proof_json AS proof
           FROM raw_props p JOIN raw_components c ON c.session_id = p.session_id AND c.component_id = p.component_id
           WHERE p.omission_proof_json IS NOT NULL ORDER BY c.name, p.name`,
        )
        .all() as Array<{ component: string; inputName: string; proof: string }>
    ).map(({ component, inputName, proof }) => ({ component, inputName, ...readOmissionProof(proof) }));
    expect(stored.map(({ component, inputName }) => `${component}.${inputName}`)).toEqual([
      'Alert.onDismiss',
      'Button.onClick',
      'Tabs.onChange',
    ]);
    const directory = join(root, 'evidence');
    mkdirSync(directory);
    writeIndexedEvidence({ directory, input: {}, rawComponents: loadRawComponents(db, sessionId) });
    const reader = new IndexedEvidenceReader(directory);
    try {
      const indexed = (reader.exact('/inputOmissionProofs') as Array<Record<string, unknown>>)
        .map(({ componentName, inputName, kind, calls }) => ({ component: componentName, inputName, kind, calls }))
        .sort((a, b) => `${a.component}.${a.inputName}`.localeCompare(`${b.component}.${b.inputName}`));
      expect(indexed).toEqual(stored);
    } finally {
      reader.close();
    }
  } finally {
    db.close();
  }
});
