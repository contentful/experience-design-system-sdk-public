import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openPipelineDb, getOrCreateSession, createStep } from '../../src/persistence/src/session/repositories/db.js';
import { collectSourceCallSiteEvidence } from '../../src/steps/composition/src/helpers/edges/source-call-site-evidence.js';
import { readCompositionFiles } from '../../src/orchestrators/run-extract-and-compose-session/helpers/read-composition-files.js';
import { extractReactComponents } from '../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { captureSourceEvidence } from '../../src/steps/extraction/source-evidence/capture.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

async function fixture(maxResolverProbes?: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'source-publication-')));
  roots.push(root);
  const source = join(root, 'Surface.tsx');
  const caller = join(root, 'Caller.tsx');
  const files = [
    { path: source, content: 'export const Surface = ({label}: {label: string}) => <section>{label}</section>;' },
    { path: caller, content: 'import {Surface} from "./Surface"; export const Caller=()=> <Surface label="saved"/>;' },
  ];
  files.forEach((file) => writeFileSync(file.path, file.content));
  const extracted = await extractReactComponents([source], undefined, {
    projectRoot: root,
    evidenceFilePaths: [caller],
  });
  const capture = await captureSourceEvidence({
    projectRoot: root,
    filePaths: [source],
    evidenceFilePaths: [caller],
    compilerSources: extracted.compilerSources,
    inventory: extracted.sourceInventory,
    components: [{ componentId: 'Surface', name: 'Surface', sourcePath: source }],
    ...(maxResolverProbes !== undefined ? { limits: { maxResolverProbes } } : {}),
  });
  const dbPath = join(root, 'pipeline.db');
  const db = openPipelineDb(dbPath);
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const stepId = createStep(db, sessionId, 'analyze extract', {});
  db.close();
  const observations = collectSourceCallSiteEvidence(files, extracted.components);
  return {
    dbPath,
    extraction: {
      sessionId,
      stepId,
      components: extracted.components,
      cycles: [],
      scannedFiles: [source],
      capture,
      observations,
    },
  };
}

it('preserves caller bytes for configured composition when configuration resolution exhausts its budget', async () => {
  const input = await fixture(0);
  const files = await readCompositionFiles(
    input.extraction.components,
    input.extraction.scannedFiles,
    input.extraction.capture,
  );
  expect(files.some((file) => file.path.endsWith('Caller.tsx'))).toBe(true);
  expect(collectSourceCallSiteEvidence(files, input.extraction.components).accepted).toHaveLength(1);
  expect(input.extraction.capture.coverage).toBe('partial');
});
