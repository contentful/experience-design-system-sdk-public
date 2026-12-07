import type { CapturedSourceWriter } from '../../../persistence/src/session/repositories/source-evidence-store/writer.js';
import { SOURCE_UNIT_BYTES } from '../../../persistence/src/session/repositories/source-evidence-store/types.js';
import { deriveComponentId } from '../../../persistence/src/session/helpers/components/derive-component-id.js';
import { collectManifestDocEdgesFromFiles } from '../../composition/src/helpers/edges/manifest-doc-evidence.js';
import {
  collectSourceCallSiteEvidenceFromHashes,
  type SourceCallSiteComponent,
} from '../../composition/src/helpers/edges/source-call-site-evidence.js';
import { canonicalSourceFactPath } from '../src/candidates/bind-source-candidates.js';
import type { RawComponentDefinition } from '../src/types/component.js';
import { assertRecordedCaptureActive, type RecordedCaptureResult } from './capture-records.js';
import type { SourceAnalysisTasks } from '../../../source-analysis/types.js';
import type { CandidateFile } from '../../shared/index.js';

export function collectRecordedCompositionEvidence(
  writer: CapturedSourceWriter,
  recorded: RecordedCaptureResult,
  components: RawComponentDefinition[],
  options: { signal?: AbortSignal; maximumFileBytes?: number; onActivity?: (activity: string) => void } = {},
): SourceAnalysisTasks['composition']['output'] {
  const assertActive = () => {
    options.signal?.throwIfAborted();
    assertRecordedCaptureActive(recorded);
  };
  const hashKey = (path: string) => `composition:hash:${path}`;
  const definitionKey = (id: string, name: string) => `composition:definition:${JSON.stringify([id, name])}`;
  for (const file of recorded.evidence.files()) {
    assertActive();
    for (const reference of file.componentRefs) {
      if (!reference.roles.includes('definition')) continue;
      const key = definitionKey(reference.componentId, reference.name);
      const previous = writer.stagedFile(key);
      writer.stageFile(key, {
        path: previous?.path ?? file.canonicalPath,
        ambiguous: previous?.ambiguous === true || (previous !== undefined && previous.path !== file.canonicalPath),
      });
    }
    if (file.captured.kind !== 'full' || !file.roles.some((role) => role !== 'config')) continue;
    writer.stagedTextValue(file.captured.text);
    writer.stageFile(hashKey(canonicalSourceFactPath(file.canonicalPath)), { hash: file.captured.text.textHash });
  }
  const evidenceComponents: SourceCallSiteComponent[] = components.map((component) => {
    assertActive();
    const definition = writer.stagedFile(
      definitionKey(deriveComponentId(component.name, component.source), component.name),
    );
    const referenceIndex = component.componentFacts?.sourceObservations?.referenceIndex;
    const projected: SourceCallSiteComponent = {
      name: component.name,
      source: component.source,
      ...(component.sourcePath !== undefined ? { sourcePath: component.sourcePath } : {}),
      ...(referenceIndex !== undefined ? { componentFacts: { sourceObservations: { referenceIndex } } } : {}),
    };
    return definition && definition.ambiguous === false
      ? { ...projected, sourcePath: String(definition.path) }
      : projected;
  });
  const files = function* (): Generator<CandidateFile> {
    for (const file of recorded.evidence.files()) {
      assertActive();
      if (file.captured.kind !== 'full' || !file.roles.some((role) => role !== 'config')) continue;
      const text = file.captured.text;
      yield {
        path: file.canonicalPath,
        get content() {
          assertActive();
          const lease = recorded.evidence.openText(text);
          try {
            return lease.readAll(options.maximumFileBytes ?? SOURCE_UNIT_BYTES);
          } finally {
            lease.close();
          }
        },
      };
    }
  };
  options.onActivity?.('Reading declared relationships from manifests and documentation…');
  assertActive();
  const extraEdges = collectManifestDocEdgesFromFiles(
    files,
    evidenceComponents,
    new Set(components.map(({ name }) => name)),
  );
  options.onActivity?.('Resolving component references and call-site evidence…');
  assertActive();
  const sourceCallSites = collectSourceCallSiteEvidenceFromHashes(
    {
      get(path) {
        assertActive();
        return writer.stagedFile(hashKey(path))?.hash as string | undefined;
      },
    },
    evidenceComponents,
  );
  assertActive();
  return { extraEdges, sourceCallSites };
}
