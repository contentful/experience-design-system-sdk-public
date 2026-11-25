import ts from 'typescript';
import { createHash } from 'node:crypto';
import type { SharedSourceFile } from '@contentful/experience-design-system-types';
import type { SourceFactLocation } from '../steps/extraction/src/candidates/types.js';
import { DEFAULT_SOURCE_CAPTURE_LIMITS } from '../steps/extraction/source-evidence/types.js';

export type CapturedNodeFile = Pick<SharedSourceFile, 'canonicalPath' | 'textHash' | 'content' | 'partial'>;
export type CapturedNodeFileLookup = (canonicalPath: string | null) => CapturedNodeFile | undefined;

type CapturedNodeRead =
  | { status: 'unavailable' | 'mismatch' }
  | { status: 'ready'; source: ts.SourceFile; node: ts.Node };

export function readCapturedSourceNode(
  location: SourceFactLocation,
  files: readonly CapturedNodeFile[] | CapturedNodeFileLookup,
  limits: { maxNodes: number; maxDepth: number },
  accepts: (node: ts.Node) => boolean,
): CapturedNodeRead {
  const matches =
    typeof files === 'function' ? undefined : files.filter((file) => file.canonicalPath === location.canonicalPath);
  const file =
    typeof files === 'function' ? files(location.canonicalPath) : matches?.length === 1 ? matches[0] : undefined;
  if (
    location.binding !== 'verified' ||
    !file ||
    file.canonicalPath !== location.canonicalPath ||
    file.partial ||
    !file.canonicalPath ||
    !location.textHash ||
    location.textHash !== file.textHash ||
    !Number.isInteger(location.startOffset) ||
    !Number.isInteger(location.endOffset) ||
    location.startOffset! < 0 ||
    location.endOffset! <= location.startOffset! ||
    Buffer.byteLength(file.content) > DEFAULT_SOURCE_CAPTURE_LIMITS.maxFileBytes
  )
    return { status: 'unavailable' };
  if (createHash('sha256').update(file.content).digest('hex') !== location.textHash) return { status: 'mismatch' };
  const source = ts.createSourceFile(
    file.canonicalPath,
    file.content,
    ts.ScriptTarget.Latest,
    true,
    /\.[cm]?[jt]sx$/.test(file.canonicalPath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  if ((source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length)
    return { status: 'unavailable' };
  let target: ts.Node | undefined;
  let nodes = 0;
  let exhausted = false;
  const find = (node: ts.Node, depth: number): void => {
    if (target || exhausted) return;
    if (++nodes > limits.maxNodes || depth > limits.maxDepth) {
      exhausted = true;
      return;
    }
    if (node.getEnd() < location.startOffset! || node.getStart(source) > location.endOffset!) return;
    if (node.getStart(source) === location.startOffset && node.getEnd() === location.endOffset && accepts(node)) {
      target = node;
      return;
    }
    ts.forEachChild(node, (child) => find(child, depth + 1));
  };
  find(source, 0);
  if (exhausted) return { status: 'unavailable' };
  return target ? { status: 'ready', source, node: target } : { status: 'mismatch' };
}
