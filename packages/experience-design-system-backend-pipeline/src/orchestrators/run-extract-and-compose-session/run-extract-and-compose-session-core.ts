import { profileImportAsync, profileImportSync } from '../../profiling/import-profile.js';
import { mkdir } from 'node:fs/promises';
import { relative } from 'node:path';
import { evaluateExtractionQuality } from '../../steps/extraction/src/helpers/quality/evaluate-extraction-quality.js';
import { preClassifyComponent } from '../../steps/extraction/src/helpers/pre-classify.js';
import {
  createStep,
  getOrCreateSession,
  openPipelineDb,
  type SourceEvidenceHandle,
} from '../../persistence/src/session/repositories/db.js';
import { emitPreClassificationExclusions } from './helpers/emit-pre-classification-exclusions.js';
import { extractSessionComponents } from './helpers/extract-session-components.js';
import { calculateSlotCycles } from './helpers/persist-slot-cycles.js';
import { resolveComposition, type ResolveCompositionResult } from './helpers/resolve-composition.js';
import { withoutComponentFacts } from './helpers/without-component-facts.js';
import { withSourceShapes } from './helpers/with-source-shapes.js';
import { parsePromptOverrides } from '../../agents/helpers/prompt-overrides/parse-prompt-overrides.js';
import {
  type bindAnalyticsSessionId,
  type emitSessionStarted,
  type enrichCommandResult,
  type isPipelineAnalyticsChild,
} from '../../analytics/index.js';
import type { RunExtractAndComposeSessionRequest, RunExtractAndComposeSessionResponse } from './types.js';
import { throwIfAborted } from '../../helpers/abort.js';
import { deriveComponentId } from '../../persistence/src/session/helpers/components/derive-component-id.js';
import type { SourceAnalysisTasks } from '../../source-analysis/types.js';
import type { ResolvedImportDiscovery, ImportDiscoveryHandle } from '../../import-discovery/types.js';
import type { captureComposeAndPublishExtractionSource } from '../../steps/extraction/source-evidence/capture-compose-and-publish.js';

export type ExtractionOperation = 'extract' | 'capture' | 'composition' | 'storeExtraction' | 'publishExtraction';
export interface ExtractionExecution {
  dbPath: string;
  captureComposeAndPublish?: typeof captureComposeAndPublishExtractionSource;
  resolveDiscovery: (
    input: { handle: ImportDiscoveryHandle; projectRoot: string },
    options: { signal?: AbortSignal },
  ) => Promise<ResolvedImportDiscovery>;
  run: <K extends ExtractionOperation>(
    kind: K,
    input: SourceAnalysisTasks[K]['input'],
    options?: {
      signal?: AbortSignal;
      onActivity?: (activity: string) => void;
      onProgress?: (
        progress: import('../../steps/extraction/src/types/contract.js').ExtractionEndpointProgress,
      ) => void;
    },
  ) => Promise<SourceAnalysisTasks[K]['output']>;
  analytics: {
    bindSession: typeof bindAnalyticsSessionId;
    startSession: typeof emitSessionStarted;
    isChild: typeof isPipelineAnalyticsChild;
    enrichResult: typeof enrichCommandResult;
  };
}

export async function runExtractAndComposeSessionCore(
  request: RunExtractAndComposeSessionRequest,
  execution: ExtractionExecution,
): Promise<RunExtractAndComposeSessionResponse> {
  throwIfAborted(request.signal);
  const {
    projectPath,
    outDir,
    promptOverrides,
    resolveUnreachable = 'auto',
    onProgress,
    onSessionCreated,
    onComponentsStored,
    onExclusion,
  } = request;

  const discovery = request.discoveryHandle
    ? await execution.resolveDiscovery(
        { handle: request.discoveryHandle, projectRoot: projectPath },
        { signal: request.signal },
      )
    : undefined;
  const sourceFiles = discovery?.filePaths ?? request.filePaths;
  if (!sourceFiles) throw new Error('Source file paths or a discovery handle are required.');
  throwIfAborted(request.signal);

  const db = openPipelineDb(execution.dbPath);
  try {
    const { errors } = parsePromptOverrides(promptOverrides);
    if (errors.length > 0) throw new Error(`Prompt override error(s): ${errors.join('; ')}`);
    throwIfAborted(request.signal);

    const extraction = await profileImportAsync(
      'extraction.extract',
      () =>
        extractSessionComponents({
          signal: request.signal,
          execute: execution.run,
          sourceFiles,
          evidenceFilePaths:
            request.evidenceFilePaths ??
            discovery?.evidenceFilePaths ??
            request.sourceInventory?.files.map((file) => file.canonicalPath),
          projectPath,
          resolveUnreachable,
          onProgress,
        }),
      { fileCount: sourceFiles.length },
    );
    throwIfAborted(request.signal);

    throwIfAborted(request.signal);
    await mkdir(outDir, { recursive: true });
    throwIfAborted(request.signal);

    const { sessionId } = profileImportSync('extraction.session.create', () =>
      getOrCreateSession(db, undefined, undefined, {
        command: 'analyze extract',
        inputPath: projectPath,
        outDir,
      }),
    );
    throwIfAborted(request.signal);
    await profileImportAsync('extraction.session-ack', async () => onSessionCreated?.(sessionId));
    throwIfAborted(request.signal);

    await execution.analytics.bindSession(sessionId);
    throwIfAborted(request.signal);
    if (!execution.analytics.isChild()) await execution.analytics.startSession('import');
    throwIfAborted(request.signal);

    throwIfAborted(request.signal);
    const stepId = profileImportSync('extraction.step.create', () =>
      createStep(db, sessionId, 'analyze extract', { project: projectPath }),
    );

    emitPreClassificationExclusions(extraction, onExclusion);

    const classifiedComponents = withSourceShapes(extraction.components).map(preClassifyComponent);
    onProgress?.({ kind: 'source', phase: 'validating', activity: 'Checking extracted component definitions…' });
    const { components: initialValidatedComponents, warnings: filterWarnings } = await profileImportAsync(
      'extraction.validate',
      () => evaluateExtractionQuality(classifiedComponents),
      { componentCount: classifiedComponents.length },
    );
    throwIfAborted(request.signal);

    await profileImportAsync('extraction.store', () =>
      execution.run(
        'storeExtraction',
        {
          dbPath: execution.dbPath,
          sessionId,
          components: withoutComponentFacts(initialValidatedComponents),
          extractionDiagnostics: extraction.extractionDiagnostics,
        },
        {
          signal: request.signal,
          onActivity: (activity) => onProgress?.({ kind: 'source', phase: 'validating', activity }),
        },
      ),
    );
    throwIfAborted(request.signal);
    await profileImportAsync('extraction.components-stored-ack', async () => onComponentsStored?.(sessionId));
    throwIfAborted(request.signal);

    onProgress?.({
      kind: 'source',
      phase: 'capturing',
      activity: 'Capturing source files, dependencies and compiler evidence…',
    });
    const captureRequest = {
      projectRoot: projectPath,
      filePaths: sourceFiles,
      evidenceFilePaths: request.evidenceFilePaths,
      inventory: extraction.sourceInventory,
      compilerSources: extraction.compilerSources,
      components: initialValidatedComponents.map((component) => ({
        componentId: deriveComponentId(component.name, component.source),
        name: component.name,
        sourcePath: component.sourcePath ?? component.source,
      })),
    };
    let composition: ResolveCompositionResult;
    let sourceEvidenceHandle: SourceEvidenceHandle;
    if (execution.captureComposeAndPublish) {
      let captured = false;
      const published = await execution.captureComposeAndPublish(
        db,
        {
          sessionId,
          stepId,
          captureRequest,
          components: initialValidatedComponents,
          scannedFiles: sourceFiles.map((file) => relative(projectPath, file)),
          extractionDiagnostics: extraction.extractionDiagnostics,
        },
        {
          signal: request.signal,
          onProgress: (event) => {
            if (event.kind === 'composition' && !captured) {
              captured = true;
              onProgress?.({
                kind: 'source',
                phase: 'captured',
                activity: 'Waiting for relationship evidence before saving…',
              });
            }
            onProgress?.(event);
          },
        },
      );
      composition = published.composition;
      sourceEvidenceHandle = published.sourceEvidenceHandle;
      throwIfAborted(request.signal);
    } else {
      const sourceCapture = await execution.run('capture', captureRequest, {
        signal: request.signal,
        onActivity: (activity) => onProgress?.({ kind: 'source', phase: 'capturing', activity }),
      });
      throwIfAborted(request.signal);

      onProgress?.({ kind: 'source', phase: 'captured', activity: 'Waiting for relationship evidence before saving…' });
      composition = await resolveComposition({
        execute: execution.run,
        components: initialValidatedComponents,
        sourceFiles,
        sourceCapture,
        signal: request.signal,
        onProgress,
      });
      throwIfAborted(request.signal);

      throwIfAborted(request.signal);
      onProgress?.({
        kind: 'source',
        phase: 'publishing',
        activity: 'Saving source evidence and component relationships…',
      });
      sourceEvidenceHandle = await execution.run(
        'publishExtraction',
        {
          dbPath: execution.dbPath,
          extraction: {
            sessionId,
            stepId,
            components: withoutComponentFacts(composition.components),
            cycles: calculateSlotCycles(composition.components),
            scannedFiles: sourceFiles.map((f) => relative(projectPath, f)),
            capture: sourceCapture,
            observations: {
              composition: composition.sourceComposition,
              accepted: composition.sourceCallSiteEvidence,
              rejected: composition.sourceCallSiteRejections,
              ...(composition.sourceCallSiteCoverage ? { callerCoverage: composition.sourceCallSiteCoverage } : {}),
            },
            extractionDiagnostics: extraction.extractionDiagnostics,
          },
        },
        {
          signal: request.signal,
          onActivity: (activity) => onProgress?.({ kind: 'source', phase: 'publishing', activity }),
        },
      );
      throwIfAborted(request.signal);
    }

    execution.analytics.enrichResult({ extracted_component_count: composition.components.length });

    onProgress?.({ kind: 'source', phase: 'complete', activity: 'Source evidence ready for exploration' });
    return {
      sessionId,
      compositionPhase: composition.phase,
      components: composition.components,
      warnings: [...extraction.warnings, ...filterWarnings],
      conflicts: composition.conflicts,
      compositionWarnings: composition.warnings,
      scannedFileCount: sourceFiles.length,
      sourceCallSiteEvidence: composition.sourceCallSiteEvidence,
      sourceCallSiteRejections: composition.sourceCallSiteRejections,
      sourceCallSiteCoverage: composition.sourceCallSiteCoverage,
      sourceEvidenceHandle: {
        envelopeId: sourceEvidenceHandle.envelopeId,
        digest: sourceEvidenceHandle.digest,
        extractionStepId: sourceEvidenceHandle.extractionStepId,
        coverage: sourceEvidenceHandle.coverage,
        readiness: sourceEvidenceHandle.readiness,
      },
    };
  } finally {
    db.close();
  }
}
