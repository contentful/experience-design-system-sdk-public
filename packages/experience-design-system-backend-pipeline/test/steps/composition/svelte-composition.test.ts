import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { composeComponents } from '../../../src/index.js';
import { runExtractAndComposeInProcess as runExtractAndComposeSession } from '../../helpers/run-extraction-in-process.js';
import { runAgent } from '../../../src/agents/services/run-agent.js';
import { loadRawComponents, openPipelineDb } from '../../../src/persistence/src/session/repositories/db.js';
import { readSavedSource } from '../../helpers/captured-extraction.js';
import { extractSvelteComponents } from '../../../src/steps/extraction/src/framework-adapters/svelte/extractor.js';

vi.mock('../../../src/agents/services/run-agent.js', () => ({ runAgent: vi.fn() }));

let root: string;
let files: Array<{ path: string; content: string }>;

const leaf = (name: string) => ({
  name,
  content: `<script lang="ts">
  interface ${name}Props { text: string }
  let { text }: ${name}Props = $props();
  </script><span>{text}</span>`,
});

const sources = [
  leaf('Heading'),
  leaf('A'),
  leaf('B'),
  {
    name: 'Card',
    content: `<script lang="ts">
  import type { Snippet } from 'svelte';
  interface HeadingProps { text: string }
  interface AProps { text: string }
  interface BProps { text: string }
  interface Props {
    header?: Snippet<[HeadingProps]>;
    content: Snippet<[AProps | BProps]>;
    footer?: Snippet<[HeadingProps]>;
    children?: Snippet;
  }
  let { header, content, footer, children }: Props = $props();
  </script><section>{@render header?.({ text: '' })}{@render content({ text: '' })}{@render children?.()}</section>`,
  },
  {
    name: 'Page',
    content: `<script lang="ts">
  import Card from './Card.svelte';
  import Heading from './Heading.svelte';
  </script><Card>{#snippet header()}<Heading text="Title" />{/snippet}{#snippet content()}<span />{/snippet}</Card>`,
  },
];

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'svelte-composition-')));
  vi.stubEnv('EDS_PIPELINE_DB_PATH', join(root, 'pipeline.db'));
  vi.stubEnv('DISABLE_ANALYTICS', '1');
  files = sources.map(({ name, content }) => ({ path: join(root, `${name}.svelte`), content }));
  for (const file of files) writeFileSync(file.path, file.content);
  vi.mocked(runAgent).mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const expectedCardSlots = [
  { name: 'header', isDefault: false, allowedComponents: ['Heading'] },
  { name: 'content', isDefault: false, allowedComponents: ['A', 'B'] },
  { name: 'children', isDefault: false },
];

it('keeps typed snippet restrictions through composition and records them as matched typed-slot claims', async () => {
  const { components } = await extractSvelteComponents(files.map(({ path }) => path));
  const result = await composeComponents({ components, allFiles: files });

  expect(result.components).toEqual(components);
  expect(result.components.find(({ name }) => name === 'Card')!.slots).toEqual(expectedCardSlots);
  expect(
    result.sourceComposition.claims.map(({ edge, target }) => [
      edge.parent,
      edge.slot,
      edge.child,
      edge.provenance,
      target,
    ]),
  ).toEqual([
    ['Card', 'header', 'Heading', 'typed-slot', { state: 'matched-slot', slot: 'header' }],
    ['Card', 'content', 'A', 'typed-slot', { state: 'matched-slot', slot: 'content' }],
    ['Card', 'content', 'B', 'typed-slot', { state: 'matched-slot', slot: 'content' }],
  ]);
  expect(result.sourceComposition.claims.map(({ edge }) => edge.source)).toEqual([
    { path: join(root, 'Card.svelte'), reference: 'slots.header.allowedComponents' },
    { path: join(root, 'Card.svelte'), reference: 'slots.content.allowedComponents' },
    { path: join(root, 'Card.svelte'), reference: 'slots.content.allowedComponents' },
  ]);
  expect(result.warnings).toEqual([]);
  expect(runAgent).not.toHaveBeenCalled();
});

it('reports Svelte template callers as unknown coverage instead of observed or absent', async () => {
  const { components } = await extractSvelteComponents(files.map(({ path }) => path));
  const result = await composeComponents({ components, allFiles: files });

  expect(result.sourceCallSiteEvidence).toEqual([]);
  expect(result.sourceCallSiteRejections).toEqual([]);
  expect(result.sourceCallSiteCoverage?.components.map(({ name, outcome }) => [name, outcome]).sort()).toEqual(
    ['A', 'B', 'Card', 'Heading', 'Page'].map((name) => [name, 'unknown']),
  );
});

it('saves typed snippet restrictions and empty Svelte call-site evidence from an import session', async () => {
  const response = await runExtractAndComposeSession({
    projectPath: root,
    outDir: join(root, 'output'),
    filePaths: files.map(({ path }) => path),
    promptOverrides: [],
  });

  expect(response.compositionPhase).toBe('done');
  expect(response.components.find(({ name }) => name === 'Card')!.slots).toEqual(expectedCardSlots);
  expect(response.sourceCallSiteEvidence).toEqual([]);
  const db = openPipelineDb();
  try {
    expect(loadRawComponents(db, response.sessionId).find(({ name }) => name === 'Card')!.slots).toEqual(
      expectedCardSlots,
    );
    const step = db.prepare('SELECT status FROM steps WHERE session_id = ?').get(response.sessionId) as {
      status: string;
    };
    expect(step.status).toBe('complete');
    const observations = readSavedSource(db, response.sessionId).observations;
    for (const key of ['accepted', 'rejected', 'callerCoverage']) expect(observations).not.toHaveProperty(key);
    expect(
      db
        .prepare(
          "SELECT c.name, s.reason, s.pointer FROM component_signals s JOIN raw_components c ON c.session_id = s.session_id AND c.component_id = s.component_id WHERE s.session_id = ? AND s.category = 'caller-unknown' ORDER BY c.name",
        )
        .all(response.sessionId)
        .map((row) => [row.name, row.pointer]),
    ).toEqual(['A', 'B', 'Card', 'Heading', 'Page'].map((name) => [name, null]));
  } finally {
    db.close();
  }
  expect(runAgent).not.toHaveBeenCalled();
});
