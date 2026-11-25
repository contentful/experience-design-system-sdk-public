import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Project, ts } from 'ts-morph';
import { afterEach, describe, expect, it } from 'vitest';
import { assembleComponentFacts } from '../../steps/extraction/src/component-facts/assemble-component-facts.js';
import { collectComponentSourceObservations } from '../../steps/extraction/src/component-facts/collect-component-source-observations.js';
import type { SourceFactLocation } from '../../steps/extraction/src/candidates/types.js';
import type { ComponentFacts } from '../../steps/extraction/src/types/component-facts.js';
import type { RawComponentDefinition } from '../../steps/extraction/src/types/component.js';
import { toPromptComponent } from '../../agents/prompts/helpers/to-prompt-component.js';
import {
  getOrCreateSession,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
} from '../src/session/repositories/db.js';

let directory: string;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
});
const candidate = {
  name: 'label',
  keyPath: ['label'],
  evidenceKinds: ['declaration' as const],
  type: "'short' | 'long'",
  declaredRequired: true,
  sourceDefault: "'short'",
  facts: null,
  observations: [],
  projection: { kind: 'prop' as const, reason: null },
};

function fixture() {
  directory = mkdtempSync(join(tmpdir(), 'saved-component-facts-'));
  const path = join(directory, 'Panel.tsx');
  const text = 'export const Panel = () => null;';
  writeFileSync(path, text);
  const location = {
    fileId: null,
    canonicalPath: path,
    textHash: createHash('sha256').update(text).digest('hex'),
    startLine: 1,
    endLine: 1,
    startOffset: 0,
    endOffset: text.length,
    binding: 'unverified' as const,
  };
  const facts: ComponentFacts = {
    schemaVersion: 1,
    members: [{ name: 'Item', exportName: 'Item', certainty: 'certain', location }],
    childFilters: [
      {
        slot: 'content',
        kind: 'type-check',
        allowed: ['Item'],
        certainty: 'ambiguous',
        location,
      },
    ],
    requiresParent: [
      {
        parent: 'Parent',
        reason: 'context-missing',
        certainty: 'unknown',
        location,
      },
    ],
    origin: {
      kind: 'in-repository',
      certainty: 'certain',
      realPath: path,
      location,
    },
    renderables: [
      {
        name: 'content',
        delivery: 'node-prop',
        elementTyped: null,
        typeName: 'Element',
        sourceTypeText: 'string | Element',
        origin: 'unknown',
        certainty: 'unknown',
        location,
      },
    ],
    nonStatic: [
      {
        kind: 'external-call',
        name: 'readValue',
        declaredIn: 'example.ts',
        packageName: 'example-package',
        certainty: 'ambiguous',
        location,
      },
    ],
    referencedOrigins: [
      {
        name: 'Item',
        symbolName: 'Item',
        certainty: 'unknown',
        location,
        origin: { kind: 'unresolved', certainty: 'unknown', location },
      },
    ],
  };
  const component: RawComponentDefinition = {
    name: 'Panel',
    source: path,
    sourcePath: path,
    framework: 'react',
    props: [
      {
        name: 'label',
        type: "'short' | 'long'",
        required: false,
        defaultValue: 'short',
        allowedValues: ['short', 'long'],
      },
    ],
    slots: [],
    componentFacts: facts,
  };
  return { path, facts, component, dbPath: join(directory, 'pipeline.db') };
}

function collectedFacts(root: string): {
  component: RawComponentDefinition;
  facts: ComponentFacts;
} {
  const path = join(root, 'Collected.tsx');
  const text = `import { read } from './read';\ntype Props = { label: string; mode: 'a' | 'b' };\nexport function Collected(props: Props) { const value = props.mode === 'a' ? props.label : 'fixed'; return <section title={read(props.label)}>{value}</section>; }\n`;
  writeFileSync(path, text);
  writeFileSync(join(root, 'read.ts'), 'export function read(value: string) { return value.trim(); }\n');
  const project = new Project({
    compilerOptions: { jsx: ts.JsxEmit.Preserve, strict: true },
  });
  const file = project.addSourceFileAtPath(path);
  project.addSourceFileAtPath(join(root, 'read.ts'));
  const declaration = file.getFunctionOrThrow('Collected');
  const facts = assembleComponentFacts(
    {
      name: 'Collected',
      sourcePath: path,
      framework: 'react',
      sourceText: text,
      declaredTypeText: null,
    },
    {
      sourceObservations: () =>
        collectComponentSourceObservations(declaration, {
          selectedSourcePaths: [path],
        }),
    },
  )!;
  return {
    facts,
    component: {
      name: 'Collected',
      source: path,
      sourcePath: path,
      framework: 'react',
      props: [],
      slots: [],
      componentFacts: facts,
    },
  };
}

function locations(value: unknown): SourceFactLocation[] {
  if (!value || typeof value !== 'object') return [];
  if ('binding' in value && 'canonicalPath' in value) return [value as SourceFactLocation];
  return Object.values(value).flatMap(locations);
}

describe('saved component facts', () => {
  it('retains component-only evidence without requiring a prop candidate schema', () => {
    const { component, facts, dbPath } = fixture();
    const db = openPipelineDb(dbPath);
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, {
        command: 'analyze extract',
      });
      storeRawComponents(db, sessionId, [component]);
      const saved = loadRawComponents(db, sessionId)[0]!;
      expect(saved.componentEvidenceReadStatus).toBe('available');
      expect(saved.componentFacts).toEqual(facts);
      expect(saved.sourceEvidenceReadStatus).toBe('unknown-legacy');
      expect(saved.sourceCandidates).toBeUndefined();
      expect(saved.props).toEqual(component.props);
    } finally {
      db.close();
    }
  });

  it('loads components without evidence as legacy, keeps their prompt data unchanged and stores no evidence row', () => {
    const { component, dbPath } = fixture();
    const db = openPipelineDb(dbPath);
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, {
        command: 'analyze extract',
      });
      const { componentFacts: _facts, ...plain } = component;
      storeRawComponents(db, sessionId, [plain]);
      const saved = loadRawComponents(db, sessionId)[0]!;
      expect(saved.componentEvidenceReadStatus).toBe('unknown-legacy');
      expect(saved.sourceEvidenceReadStatus).toBe('unknown-legacy');
      expect(toPromptComponent(saved)).toEqual({
        component_id: saved.component_id,
        name: plain.name,
        source: plain.source,
        framework: plain.framework,
        extractionConfidence: null,
        reviewReasons: [],
        needsReview: false,
        sourcePath: plain.sourcePath,
        props: plain.props,
        slots: [],
      });
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM raw_component_source_evidence WHERE session_id = ?').get(sessionId),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  it('treats nonplain or cyclic supplied component data as corrupt while conserving candidates', () => {
    const { component, dbPath } = fixture();
    const db = openPipelineDb(dbPath);
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, {
        command: 'analyze extract',
      });
      const cyclic: Record<string, unknown> = { schemaVersion: 1 };
      cyclic.compilerNode = cyclic;
      for (const payload of [cyclic, { schemaVersion: 1, compilerNode: new Date() }]) {
        storeRawComponents(db, sessionId, [
          { ...component, factSchemaVersion: 4, sourceCandidates: [candidate], componentFacts: payload as never },
        ]);
        const saved = loadRawComponents(db, sessionId)[0]!;
        expect(saved.componentEvidenceReadStatus).toBe('corrupt');
        expect(saved.componentFacts).toBeUndefined();
        expect(saved.sourceCandidates).toEqual([candidate]);
        expect(saved.props).toEqual(component.props);
      }
    } finally {
      db.close();
    }
  });

  it.each([
    [null, 'unknown-legacy'],
    ['{', 'corrupt'],
    ['[]', 'corrupt'],
    ['null', 'corrupt'],
    ['{"schemaVersion":99}', 'unsupported'],
    ['{"schemaVersion":1,"renderables":[{}]}', 'corrupt'],
    ['{"schemaVersion":1,"compilerNode":{}}', 'corrupt'],
  ])('keeps valid candidates when component payload %s is %s', (payload, status) => {
    const { component, dbPath } = fixture();
    const db = openPipelineDb(dbPath);
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, {
        command: 'analyze extract',
      });
      storeRawComponents(db, sessionId, [{ ...component, factSchemaVersion: 4, sourceCandidates: [candidate] }]);
      db.prepare('UPDATE raw_component_source_evidence SET component_facts_json = ? WHERE session_id = ?').run(
        payload,
        sessionId,
      );
      const saved = loadRawComponents(db, sessionId)[0]!;
      expect(saved.componentEvidenceReadStatus).toBe(status);
      expect(saved.componentFacts).toBeUndefined();
      expect(saved.sourceEvidenceReadStatus).toBe('available');
      expect(saved.sourceCandidates).toEqual([candidate]);
      expect(saved.props).toEqual(component.props);
    } finally {
      db.close();
    }
  });

  it('withholds captured-location claims for saved observations when no saved source capture exists', () => {
    const { dbPath } = fixture();
    const { component, facts } = collectedFacts(directory);
    expect(facts.sourceClosure).toBeDefined();
    expect(facts.sourceObservations?.inputOutput).toBeDefined();
    expect(facts.sourceObservations?.referenceIndex).toBeDefined();
    expect(facts.sourceObservations?.fieldSemantics?.relationalReplay).toBeDefined();
    const db = openPipelineDb(dbPath);
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, {
        command: 'analyze extract',
      });
      storeRawComponents(db, sessionId, [component]);
      const saved = loadRawComponents(db, sessionId)[0]!;
      expect(saved.componentEvidenceReadStatus).toBe('available');
      const closure = saved.componentFacts!.sourceClosure!;
      expect(closure).toMatchObject({
        status: 'unavailable',
        binding: 'unavailable',
        reason: 'completed-extraction-step-unavailable',
      });
      expect(closure.nodes.every((node) => node.location.binding === 'unavailable')).toBe(true);
      const observations = saved.componentFacts!.sourceObservations!;
      const bound = locations(observations);
      expect(bound.length).toBe(locations(facts.sourceObservations).length);
      expect(bound.every((location) => location.binding === 'unavailable' && location.fileId === null)).toBe(true);
      expect(observations.inputOutput!.coverage).toBe('partial');
      expect(
        observations.inputOutput!.summaries.every(
          (summary) => summary.state === 'open' && summary.reasons.includes('saved-flow-binding-unavailable'),
        ),
      ).toBe(true);
      expect(observations.referenceIndex!.coverage).toBe('partial');
      expect(observations.referenceIndex!.omissions).toContainEqual({
        reason: 'saved-reference-binding-unavailable',
        location: null,
        count: 1,
      });
      const replay = observations.fieldSemantics!.relationalReplay!;
      expect(replay.status).toBe('unavailable');
      expect(
        replay.results.every(
          (result) =>
            result.valueIndependence.status === 'unknown' &&
            result.omissionSafety.status === 'unknown' &&
            result.reasons.includes('paired-replay-unavailable'),
        ),
      ).toBe(true);
      expect(component.componentFacts).toEqual(facts);
    } finally {
      db.close();
    }
  });

  it('removes saved facts with their component when components are replaced', () => {
    const { component, dbPath } = fixture();
    const db = openPipelineDb(dbPath);
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, {
        command: 'analyze extract',
      });
      storeRawComponents(db, sessionId, [component]);
      storeRawComponents(db, sessionId, []);
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM raw_component_source_evidence WHERE session_id = ?').get(sessionId),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });
});
