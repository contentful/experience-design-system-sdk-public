import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  beginCapturedSource,
  finalizeCapturedSource,
} from '../src/session/repositories/source-evidence-store/index.js';
import { candidateEvidenceDigest } from '../src/session/repositories/extraction-source-completion.js';
import { deriveComponentId } from '../src/session/helpers/components/derive-component-id.js';
import {
  createStep,
  getOrCreateSession,
  loadCompletedSourceEvidence,
  loadRawComponents,
  openPipelineDb,
  storeRawComponents,
  updateStep,
} from '../src/session/repositories/db.js';
import type { SourceCapture } from '../../steps/extraction/source-evidence/types.js';
import type { RawComponentDefinition } from '../../steps/extraction/src/types/component.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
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
const component: RawComponentDefinition = {
  name: 'Panel',
  source: '/example/Panel.tsx',
  framework: 'react',
  props: [{ name: 'label', type: "'short' | 'long'", required: true }],
  slots: [],
  factSchemaVersion: 4,
  sourceCandidates: [candidate],
};
const componentId = deriveComponentId(component.name, component.source);

function capture(): SourceCapture {
  const text = 'export const Panel = () => null;';
  const payload = {
    schemaVersion: 1 as const,
    projectRoot: '/example',
    files: [
      {
        fileId: 'panel',
        canonicalPath: '/example/Panel.tsx',
        displayPath: 'Panel.tsx',
        textHash: hash(text),
        captured: { kind: 'full' as const, text },
        roles: ['definition' as const],
        componentRefs: [{ componentId, name: component.name, roles: ['definition' as const] }],
      },
    ],
    compilerContexts: [],
    resolution: [],
    diagnostics: [],
    bounds: {
      limits: {
        maxFiles: null,
        maxFileBytes: 1024 * 1024,
        maxTotalBytes: 1024 * 1024,
        maxImportDepth: 4,
        maxReadAttempts: 100,
        maxResolverProbes: 100,
        maxCaptureMs: 1000,
      },
      used: { files: 1, captureMs: 1 },
    },
    coverage: 'partial' as const,
    extractionByteBinding: 'unverified' as const,
    captureId: 'capture-example',
  };
  return { ...payload, digest: hash(JSON.stringify(payload)) };
}

function session() {
  const directory = mkdtempSync(join(tmpdir(), 'saved-source-evidence-'));
  directories.push(directory);
  const db = openPipelineDb(join(directory, 'pipeline.sqlite'));
  const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
  const extractionStepId = createStep(db, sessionId, 'analyze extract', {});
  return { db, sessionId, extractionStepId };
}

function logicalEnvelope(
  context: ReturnType<typeof session>,
  envelopeId: string,
  source: SourceCapture,
  candidateDigests: Record<string, string>,
) {
  return {
    schemaVersion: 1 as const,
    envelopeId,
    sessionId: context.sessionId,
    extractionStepId: context.extractionStepId,
    revision: 'source-evidence-v1' as const,
    candidateDigests,
    readiness: 'ready' as const,
    extractionByteBinding: source.extractionByteBinding,
    capture: source,
    observations: { accepted: [], rejected: [] },
  };
}

function publishManaged(context: ReturnType<typeof session>, candidateDigests: Record<string, string>) {
  const source = capture();
  const writer = beginCapturedSource(context.db, { ...context, envelopeId: 'source-managed' });
  const logical = logicalEnvelope(context, writer.envelopeId, source, candidateDigests);
  const descriptor = finalizeCapturedSource(writer, {
    capture: writer.encode(source),
    observations: writer.encode(logical.observations),
    candidateDigests: writer.encode(candidateDigests),
    extractionByteBinding: source.extractionByteBinding,
    expectedLogicalDigest: hash(JSON.stringify(logical)),
  });
  writer.publish(descriptor, (handle) =>
    updateStep(
      context.db,
      context.extractionStepId,
      'complete',
      {
        sourceEnvelopeId: handle.envelopeId,
        sourceEnvelopeDigest: handle.digest,
        sourceExtractionStepId: String(handle.extractionStepId),
      },
      undefined,
      { withinTransaction: true },
    ),
  );
}

function publishNative(
  context: ReturnType<typeof session>,
  candidateDigests: Record<string, string>,
  saved: (payload: object) => object = (payload) => payload,
) {
  const payload = logicalEnvelope(context, 'source-native', capture(), candidateDigests);
  const digest = hash(JSON.stringify(payload));
  context.db
    .prepare(
      `INSERT INTO session_source_envelopes(envelope_id,session_id,step_id,digest,payload_json,created_at)
      VALUES(?,?,?,?,?,?)`,
    )
    .run(
      payload.envelopeId,
      context.sessionId,
      context.extractionStepId,
      digest,
      JSON.stringify({ ...saved(payload), digest }),
      'now',
    );
  updateStep(context.db, context.extractionStepId, 'complete', {
    sourceEnvelopeId: payload.envelopeId,
    sourceEnvelopeDigest: digest,
    sourceExtractionStepId: String(context.extractionStepId),
  });
}

describe('saved source candidates', () => {
  it('reloads candidates without a saved source capture', () => {
    const context = session();
    try {
      storeRawComponents(context.db, context.sessionId, [component]);
      const saved = loadRawComponents(context.db, context.sessionId)[0]!;
      expect(saved.sourceEvidenceReadStatus).toBe('available');
      expect(saved.factSchemaVersion).toBe(4);
      expect(saved.sourceCandidates).toEqual([candidate]);
      expect(saved.sourceCandidateSources).toEqual([]);
      expect(saved.componentEvidenceReadStatus).toBe('unknown-legacy');
    } finally {
      context.db.close();
    }
  });

  it.each([
    ['managed', publishManaged],
    ['native', publishNative],
  ] as const)('checks candidates against the %s capture digest', (_kind, publish) => {
    for (const [digest, status] of [
      [candidateEvidenceDigest(component), 'available'],
      [hash('other'), 'corrupt'],
    ] as const) {
      const context = session();
      try {
        storeRawComponents(context.db, context.sessionId, [component]);
        publish(context, { [componentId]: digest });
        expect(loadCompletedSourceEvidence(context.db, context.sessionId).readiness).toBe(
          publish === publishNative ? 'ready' : 'unavailable',
        );
        const saved = loadRawComponents(context.db, context.sessionId)[0]!;
        expect(saved.sourceEvidenceReadStatus).toBe(status);
        expect(saved.sourceCandidates).toEqual(status === 'available' ? [candidate] : undefined);
      } finally {
        context.db.close();
      }
    }
  });

  it.each([
    [{ fact_schema_version: 2 }, 'unsupported'],
    [{ fact_schema_version: null }, 'unsupported'],
    [{ candidates_json: null }, 'corrupt'],
    [{ candidates_json: '{' }, 'corrupt'],
    [{ candidates_json: '[{}]' }, 'corrupt'],
    [{ alternate_sources_json: '{}' }, 'corrupt'],
    [{ fact_schema_version: null, candidates_json: null, alternate_sources_json: null }, 'unknown-legacy'],
  ] as const)('reads saved candidate columns %j as %s', (columns, status) => {
    const context = session();
    try {
      storeRawComponents(context.db, context.sessionId, [component]);
      for (const [column, value] of Object.entries(columns))
        context.db
          .prepare(`UPDATE raw_component_source_evidence SET ${column} = ? WHERE session_id = ?`)
          .run(value, context.sessionId);
      const saved = loadRawComponents(context.db, context.sessionId)[0]!;
      expect(saved.sourceEvidenceReadStatus).toBe(status);
      expect(saved.sourceCandidates).toBeUndefined();
      expect(saved.props).toEqual(component.props);
    } finally {
      context.db.close();
    }
  });

  it.each([
    ['completed-extraction-step-unavailable', () => {}],
    [
      'completed-step-source-identity-mismatch',
      (context: ReturnType<typeof session>) =>
        updateStep(context.db, context.extractionStepId, 'complete', { sourceEnvelopeId: 'missing' }),
    ],
    [
      'saved-source-envelope-unavailable',
      (context: ReturnType<typeof session>) =>
        updateStep(context.db, context.extractionStepId, 'complete', {
          sourceEnvelopeId: 'missing',
          sourceEnvelopeDigest: 'missing',
          sourceExtractionStepId: String(context.extractionStepId),
        }),
    ],
  ] as const)('reports a completed source as %s', (reason, prepare) => {
    const context = session();
    try {
      prepare(context);
      expect(loadCompletedSourceEvidence(context.db, context.sessionId)).toEqual({ readiness: 'unavailable', reason });
    } finally {
      context.db.close();
    }
  });

  it('rejects a native envelope whose payload no longer matches its digest', () => {
    const context = session();
    try {
      publishNative(context, {}, (payload) => ({ ...payload, candidateDigests: { [componentId]: hash('other') } }));
      expect(loadCompletedSourceEvidence(context.db, context.sessionId)).toEqual({
        readiness: 'unavailable',
        reason: 'saved-source-envelope-corrupt',
      });
    } finally {
      context.db.close();
    }
  });
});
