import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { withoutComponentFacts } from '../../src/orchestrators/run-extract-and-compose-session/helpers/without-component-facts.js';
import {
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../../src/persistence/src/session/repositories/db.js';
import type { ComponentFacts } from '../../src/steps/extraction/src/types/component-facts.js';
import type { RawComponentDefinition } from '../../src/steps/extraction/src/types/component.js';

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

const facts: ComponentFacts = { schemaVersion: 1, members: [] };

const plain: RawComponentDefinition = {
  name: 'Panel',
  source: 'Panel.tsx',
  framework: 'react',
  props: [{ name: 'label', type: 'string', required: true }],
  slots: [{ name: 'children', isDefault: true }],
};

describe('withoutComponentFacts', () => {
  it('saves components without their facts or candidates and leaves the in-memory evidence in place', () => {
    directory = mkdtempSync(join(tmpdir(), 'without-component-facts-'));
    const candidates = [] as NonNullable<RawComponentDefinition['sourceCandidates']>;
    const withFacts: RawComponentDefinition = {
      ...plain,
      componentFacts: facts,
      factSchemaVersion: 4,
      sourceCandidates: candidates,
      sourceCandidateSources: [],
    };
    const db = openPipelineDb(join(directory, 'pipeline.db'));
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      storeRawComponents(db, sessionId, withoutComponentFacts([withFacts]));
      const saved = loadRawComponents(db, sessionId)[0]!;
      expect('componentFacts' in saved).toBe(false);
      expect(saved.componentEvidenceReadStatus).toBe('unknown-legacy');
      expect(saved.sourceEvidenceReadStatus).toBe('unknown-legacy');
      expect('sourceCandidates' in saved).toBe(false);
      expect('factSchemaVersion' in saved).toBe(false);
      expect(saved.props).toEqual(plain.props);
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM raw_component_source_evidence WHERE session_id = ?').get(sessionId),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
    }
    expect(withFacts.componentFacts).toBe(facts);
    expect(withFacts.sourceCandidates).toBe(candidates);
  });

  it('passes components without facts through unchanged', () => {
    expect(withoutComponentFacts([plain])).toEqual([plain]);
    expect(withoutComponentFacts([])).toEqual([]);
  });
});
