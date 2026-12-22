import type { SourceCapture } from '../steps/extraction/index.js';
import type {
  SharedSource,
  SharedSourceFile,
  ExplorationSourceInput,
} from '@contentful/experience-design-system-types';

function capturedRanges(
  file: SourceCapture['files'][number],
): Array<{ startLine: number; endLine: number; text: string }> {
  if (file.captured.kind === 'full')
    return [{ startLine: 1, endLine: file.captured.text.split('\n').length, text: file.captured.text }];
  return file.captured.kind === 'excerpts' ? file.captured.ranges : [];
}

function projectSourceRanges(captured: Array<{ startLine: number; endLine: number; text: string }>) {
  let displayLine = 1;
  const ranges = captured.map((range, index) => {
    if (index > 0) displayLine += 2;
    const projected = { startLine: range.startLine, endLine: range.endLine, displayStartLine: displayLine };
    displayLine += range.text.split('\n').length;
    return projected;
  });
  return { content: captured.map((range) => range.text).join('\n/* … */\n'), ranges };
}

export function projectCapturedFile(file: SourceCapture['files'][number]): SharedSourceFile {
  return {
    fileId: file.fileId,
    ...(file.compilerContextId ? { compilerContextId: file.compilerContextId } : {}),
    path: file.displayPath,
    canonicalPath: file.canonicalPath,
    textHash: file.textHash,
    ...projectSourceRanges(capturedRanges(file)),
    partial: file.captured.kind !== 'full',
    coverage:
      file.captured.kind === 'full'
        ? 'complete-within-declared-bound'
        : file.captured.kind === 'excerpts'
          ? 'partial'
          : 'unavailable',
    roles: [...file.roles],
    componentRefs: file.componentRefs.map((ref) => ({ ...ref, roles: [...ref.roles] })),
  };
}

export function sharedSourceFromExploration(source: ExplorationSourceInput): SharedSource {
  return {
    ...source,
    components: source.components ?? [],
    files: source.files.map((file) => ({
      ...file,
      canonicalPath: file.path,
      partial: file.coverage !== 'complete-within-declared-bound',
      ...projectSourceRanges(file.ranges),
    })),
  };
}

export interface SharedSourceEnvelope {
  envelopeId: string;
  digest: string;
  sessionId: string;
  extractionStepId: number;
  extractionByteBinding: SourceCapture['extractionByteBinding'];
  capture: SourceCapture;
  observations: NonNullable<SharedSource['observations']>;
}

const SOURCE_HEADER =
  '### Shared source evidence\n\nFiles occur once; roles are lexical observations, not runtime execution proof. Preserve declared alternatives, domain, defaults and requiredness; callers cannot narrow them. Missing or omitted source is unknown.\n```json\n';
export function renderSharedSource(source: SharedSource): string {
  return `${SOURCE_HEADER}${JSON.stringify(source)}\n\`\`\``;
}

export function projectSharedSource(source: SharedSource): SharedSource {
  const projected = structuredClone(source);
  delete projected.projectionBounds;
  return projected;
}
