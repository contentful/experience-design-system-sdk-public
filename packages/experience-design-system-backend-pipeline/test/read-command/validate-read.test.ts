import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as session from '../../src/persistence/src/session/repositories/db.js';
import { sessionComponentReferences } from '../../src/persistence/src/session/repositories/component-links.js';
import {
  applyGenerationReply,
  parseGenerationReply,
} from '../../src/orchestrators/run-generate-components-session/helpers/apply-generation-reply.js';
import { readCommand } from '../../src/source-evidence/indexed-evidence/read-command.js';

let root: string;
let dbPath: string;
let sessionId: string;
let cardId: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'validate-read-'));
  dbPath = join(root, 'pipeline.db');
  const db = session.openPipelineDb(dbPath);
  sessionId = session.getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' }).sessionId;
  session.storeRawComponents(db, sessionId, [
    {
      name: 'Card',
      source: 'src/Card.tsx',
      framework: 'react',
      props: [{ name: 'label', type: 'string', required: false }],
      slots: [{ name: 'children', isDefault: true }],
    },
    { name: 'Badge', source: 'src/Badge.tsx', framework: 'react', props: [], slots: [] },
    { name: 'Hidden', source: 'src/Hidden.tsx', framework: 'react', props: [], slots: [] },
  ]);
  const ids = new Map(session.loadRawComponents(db, sessionId).map((c) => [c.name, c.component_id]));
  cardId = ids.get('Card')!;
  session.applyScopeDecisions(db, sessionId, { accepted: [cardId, ids.get('Badge')!], rejected: [ids.get('Hidden')!] });
  db.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

function validate(...args: string[]) {
  vi.stubEnv('EDS_PIPELINE_DB_PATH', dbPath);
  vi.stubEnv('EDS_SESSION_ID', sessionId);
  vi.stubEnv('EDS_AGENT_CALL_ID', `components:${cardId}:1`);
  const output = readCommand(['validate', ...args]);
  return output.stdout ? JSON.parse(output.stdout) : JSON.parse(output.stderr.split('\n')[0]!);
}

function generationState() {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return ['raw_components', 'raw_props', 'raw_slots', 'component_links', 'component_signals', 'sessions'].map(
      (table) => db.prepare(`SELECT * FROM ${table}`).all(),
    );
  } finally {
    db.close();
  }
}

function writeTime(draft: string) {
  const copy = join(root, 'host.db');
  copyFileSync(dbPath, copy);
  const db = session.openPipelineDb(copy);
  try {
    const component = session.loadRawComponents(db, sessionId, undefined, new Set([cardId]))[0]!;
    const references = sessionComponentReferences(
      db,
      sessionId,
      session
        .loadRawComponents(db, sessionId)
        .filter((c) => c.name !== 'Hidden')
        .map((c) => c.component_id),
    );
    const check = applyGenerationReply(
      db,
      sessionId,
      { componentId: cardId, name: component.name, props: component.props, slots: component.slots },
      parseGenerationReply(draft),
      references,
    );
    return check.ok ? { valid: true, warnings: check.value.warnings } : { valid: false, errors: check.feedback };
  } finally {
    db.close();
    rmSync(copy, { force: true });
  }
}

const line = (call: object) => JSON.stringify(call);
const drafts = {
  valid: [
    line({ tool: 'classify_component', description: 'A card' }),
    line({ tool: 'classify_prop', prop: 'label', cdf_type: 'string', cdf_category: 'content', reason: "it's text" }),
    line({ tool: 'classify_slot', slot: 'children', allowed_components: ['Badge'] }),
  ].join('\n'),
  invalidCalls: [
    line({ tool: 'classify_prop', prop: 'label', cdf_type: 'enum', cdf_category: 'design' }),
    line({ tool: 'classify_prop', prop: 'missing', cdf_type: 'string', cdf_category: 'content' }),
    line({ tool: 'classify_slot', slot: 'children', allowed_components: ['Hidden'] }),
  ].join('\n'),
  invalidCdf: line({
    tool: 'classify_prop',
    prop: 'label',
    cdf_type: 'string',
    cdf_category: 'design',
    token_kind: '',
  }),
  empty: 'No tool calls here.',
};

describe('validating a generation draft through the read command', () => {
  it.each(Object.keys(drafts) as Array<keyof typeof drafts>)(
    'returns the write-time result for the %s draft and writes nothing',
    (name) => {
      const before = generationState();
      const result = validate(cardId, drafts[name]);

      expect(generationState()).toEqual(before);
      expect(result).toEqual(writeTime(drafts[name]));
      expect(result.valid).toBe(name === 'valid');
    },
  );

  it('names the errors the host would send back', () => {
    expect(validate(cardId, drafts.invalidCalls).errors).toMatch(
      /property:label: Invalid representation type[\s\S]*"missing" does not exist[\s\S]*unknown component "Hidden"/,
    );
  });

  it('takes each tool-call line as its own argument', () => {
    expect(validate(cardId, ...drafts.invalidCalls.split('\n'))).toEqual(validate(cardId, drafts.invalidCalls));
    expect(validate(cardId, ...drafts.valid.split('\n'))).toEqual(writeTime(drafts.valid));
  });

  it('rejects an unknown component and a missing draft', () => {
    expect(validate('nope', drafts.valid).error).toMatch(/Unknown local component id: nope/);
    expect(validate(cardId).error).toMatch(/Expected draft tool-call lines/);
  });
});
