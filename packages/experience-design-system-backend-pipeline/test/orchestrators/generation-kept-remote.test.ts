import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  applyScopeDecisions,
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import {
  loadRemoteEntities,
  replaceRemoteEntities,
} from '../../src/persistence/src/session/repositories/remote-entities.js';
import { bindRemoteComponents } from '../../src/persistence/src/session/services/component-identity.js';
import { runOneGenerateComponent } from '../../src/orchestrators/run-generate-components-session/helpers/run-one-generate-component.js';
import { readCommand } from '../../src/source-evidence/indexed-evidence/read-command.js';
import type { AgentInvoker } from '../../src/agents/types/invoker.js';
import type { FetchedContentfulEntities } from '../../src/steps/generation/src/types/existing-entities.js';

vi.mock('../../src/agents/prompts/build-prompt.js', () => ({ buildPrompt: vi.fn(async () => 'Generate Button') }));

const published = {
  $type: 'component',
  $description: 'Primary action button',
  $properties: {
    label: { $type: 'string', $category: 'content', $required: true, $description: 'Button label text' },
    variant: {
      $type: 'string',
      $category: 'design',
      $default: 'primary',
      $description: 'Visual style',
      $values: ['primary', 'secondary'],
    },
    disabled: { $type: 'boolean', $category: 'state', $default: false, $description: 'Disables the button' },
  },
};

const space = {
  components: [
    {
      sys: { id: 'button', version: 4 },
      name: 'Button',
      description: 'Primary action button',
      contentProperties: [
        { id: 'label', name: 'Label', type: 'String', required: true, description: 'Button label text' },
      ],
      designProperties: [
        {
          id: 'variant',
          name: 'Variant',
          type: 'String',
          description: 'Visual style',
          fallbackValue: { type: 'ManualDesignValue', value: 'primary' },
          validations: [{ regexp: { pattern: '^(primary|secondary)$' } }],
        },
      ],
      slots: [],
    },
  ],
  tokens: [],
} as unknown as FetchedContentfulEntities;

const keptRemote = [
  {
    tool: 'classify_component',
    description: 'Primary action button',
    rationale: {
      description: 'Kept the space description.',
      props: 'Kept label and variant as in the space.',
      slots: 'No slots.',
    },
  },
  {
    tool: 'classify_prop',
    prop: 'label',
    cdf_type: 'string',
    cdf_category: 'content',
    required: true,
    description: 'Button label text',
    reason: 'Kept space representation: required string label.',
  },
  {
    tool: 'classify_prop',
    prop: 'variant',
    cdf_type: 'string',
    cdf_category: 'design',
    required: false,
    values: ['primary', 'secondary'],
    default: 'primary',
    description: 'Visual style',
    reason: 'Kept space representation: the declared union matches the space values.',
  },
  {
    tool: 'classify_prop',
    prop: 'disabled',
    cdf_type: 'boolean',
    cdf_category: 'state',
    required: false,
    default: false,
    description: 'Disables the button',
    reason: 'Behavioral flag; state props are not imported.',
  },
];

let root: string;
let dbPath: string;
let db: DatabaseSync;
let sessionId: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kept-remote-'));
  dbPath = join(root, 'pipeline.db');
  db = openPipelineDb(dbPath);
  sessionId = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  storeRawComponents(db, sessionId, [
    {
      name: 'Button',
      source: 'src/Button.tsx',
      framework: 'react',
      props: [
        { name: 'label', type: 'string', required: true, category: 'content', description: 'The label' },
        {
          name: 'variant',
          type: "'primary' | 'secondary'",
          required: false,
          category: 'design',
          defaultValue: "'primary'",
          allowedValues: ['primary', 'secondary'],
        },
        { name: 'disabled', type: 'boolean', required: false, category: 'design', defaultValue: 'false' },
      ],
      slots: [],
    },
  ]);
  replaceRemoteEntities(db, sessionId, space);
});

afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function read(args: string[]): Record<string, unknown> {
  vi.stubEnv('EDS_PIPELINE_DB_PATH', dbPath);
  vi.stubEnv('EDS_SESSION_ID', sessionId);
  return JSON.parse(readCommand(args).stdout) as Record<string, unknown>;
}

it('writes a kept space component back as the definition apply already has', async () => {
  const [button] = loadRawComponents(db, sessionId);
  applyScopeDecisions(db, sessionId, { accepted: [button!.component_id], rejected: [] });
  const { exportKeys } = bindRemoteComponents(db, sessionId, [button!], loadRemoteEntities(db, sessionId)!.components);
  expect(read(['component', button!.component_id])).toMatchObject({ remote: 'remote:button' });

  const invoke = vi.fn<AgentInvoker['invoke']>().mockResolvedValue({
    exitCode: 0,
    stdout: keptRemote.map((call) => JSON.stringify(call)).join('\n'),
    stderr: '',
    timedOut: false,
  });
  const result = await runOneGenerateComponent(
    {
      db,
      sessionId,
      invoker: { invoke, checkAuth: async () => 'ok' },
      agent: 'claude',
      model: undefined,
      tokensInline: undefined,
      tokenMapInline: undefined,
      verbose: false,
      skillPathOverride: undefined,
      skillContentOverride: undefined,
      space: { components: 1, tokens: 0 },
      readCommand: 'node /eds/read.mjs',
      readUsage: 'READ component COMPONENT_ID: read one component by id.',
      dbPath,
      startedAt: new Date(0).toISOString(),
      componentKey: { id: button!.component_id, key: exportKeys.get(button!.component_id)!, file: button!.source },
      componentReferences: new Map(),
      replies: undefined,
      onProgress: undefined,
      waitFor: () => ({ state: 'settled' }),
    },
    button!,
    0,
    1,
  );

  expect(result).toMatchObject({ failed: false });
  expect(loadCDFComponents(db, sessionId, [button!.component_id])).toEqual([
    { componentId: button!.component_id, key: 'button', entry: published },
  ]);
  const diff = read(['remote_diff', button!.component_id, 'remote:button']) as {
    props: { added: Array<{ key: string }>; removed: unknown[]; matched: Array<Record<string, unknown>> };
    slots: unknown;
  };
  expect(diff.props.added.map((prop) => prop.key)).toEqual(['disabled']);
  expect(diff.props.removed).toEqual([]);
  expect(diff.props.matched.map((prop) => Object.keys(prop).sort())).toEqual([
    ['key', 'type'],
    ['key', 'type'],
  ]);
  expect(diff.slots).toEqual({ added: [], removed: [], matched: [] });
});
