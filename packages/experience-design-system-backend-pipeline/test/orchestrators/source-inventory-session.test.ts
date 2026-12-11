import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runExtractAndComposeSession } from '../../src/orchestrators/run-extract-and-compose-session/run-extract-and-compose-session.js';
import { openPipelineDb, loadCompletedSourceEvidence } from '../../src/persistence/src/session/repositories/db.js';
import { runAgent } from '../../src/agents/services/run-agent.js';
import { emitPreClassificationExclusions } from '../../src/orchestrators/run-extract-and-compose-session/helpers/emit-pre-classification-exclusions.js';

vi.mock('../../src/agents/services/run-agent.js', () => ({ runAgent: vi.fn() }));
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

it('preserves extractor-owned exclusions without inventing prop exclusions', () => {
  const sourceExclusion = {
    itemType: 'file' as const,
    name: 'unavailable.ts',
    reason: 'source unavailable',
    stage: 'extract',
  };
  const extraction = {
    components: [
      {
        name: 'Surface',
        source: '/project/Surface.tsx',
        framework: 'react' as const,
        props: [{ name: 'onReady', type: '() => void', required: true }],
        slots: [],
      },
    ],
    warnings: [],
    exclusions: [sourceExclusion],
  };
  const report = vi.fn();
  emitPreClassificationExclusions(extraction, report);
  expect(report.mock.calls).toEqual([[sourceExclusion]]);
  expect(report.mock.calls[0]![0]).not.toBe(sourceExclusion);
  expect(() => emitPreClassificationExclusions(extraction, undefined)).not.toThrow();
});

it('completes and reopens a session with mixed frameworks and admitted non-component context', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-session-')));
  roots.push(root);
  vi.stubEnv('EDS_PIPELINE_DB_PATH', join(root, 'pipeline.db'));
  vi.stubEnv('DISABLE_ANALYTICS', '1');
  vi.mocked(runAgent).mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
  const sources = {
    'Surface.tsx': 'export const Surface = ({ label }: {label: string}) => <section>{label}</section>;',
    'Panel.vue':
      '<script setup lang="ts">defineProps<{ label: string }>();</script><template><aside>{{ label }}</aside></template>',
    'helper.ts': 'export const helper = true;',
    'Context.md': '# Context',
    'data.json': '{"label":"sample"}',
  };
  const filePaths = Object.entries(sources).map(([name, text]) => {
    const path = join(root, name);
    writeFileSync(path, text);
    return path;
  });
  const result = await runExtractAndComposeSession({
    projectPath: root,
    outDir: join(root, 'output'),
    filePaths,
    evidenceFilePaths: [],
    agent: 'codex',
    promptOverrides: [],
    noCache: true,
  });
  expect(result.components.map((component) => component.name).sort()).toEqual(['Panel', 'Surface']);
  expect(result.scannedFileCount).toBe(filePaths.length);
  expect(result.sourceEvidenceHandle.readiness).toBe('ready');
  filePaths.forEach((path) => rmSync(path));
  const db = openPipelineDb();
  try {
    const saved = loadCompletedSourceEvidence(db, result.sessionId, result.sourceEvidenceHandle);
    expect(saved.readiness).toBe('ready');
    if (saved.readiness !== 'ready') throw new Error('Completed source missing');
    expect(saved.envelope.capture.inventory?.selectedSourcePaths).toEqual([...filePaths].sort());
    expect(saved.envelope.capture.coverage).toBe('partial');
    expect(saved.envelope.capture.files.find((file) => file.canonicalPath === filePaths[0])?.captured).toEqual({
      kind: 'full',
      text: sources['Surface.tsx'],
    });
  } finally {
    db.close();
  }
});

it('saves session components without their facts or candidates while returning them in memory', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-facts-')));
  roots.push(root);
  vi.stubEnv('EDS_PIPELINE_DB_PATH', join(root, 'pipeline.db'));
  vi.stubEnv('DISABLE_ANALYTICS', '1');
  const path = join(root, 'Surface.tsx');
  writeFileSync(path, 'export const Surface = ({ label }: {label: string}) => <section>{label}</section>;');
  const result = await runExtractAndComposeSession({
    projectPath: root,
    outDir: join(root, 'output'),
    filePaths: [path],
    evidenceFilePaths: [],
    agent: 'codex',
    promptOverrides: [],
    noCache: true,
  });
  expect(result.components[0]?.componentFacts).toBeDefined();
  const db = openPipelineDb();
  try {
    expect(
      db
        .prepare(
          `SELECT COUNT(*) AS count FROM raw_component_source_evidence WHERE session_id = ?
           AND (component_facts_json IS NOT NULL OR candidates_json IS NOT NULL)`,
        )
        .get(result.sessionId),
    ).toEqual({ count: 0 });
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM raw_components WHERE session_id = ?').get(result.sessionId),
    ).toEqual({ count: 1 });
  } finally {
    db.close();
  }
});
