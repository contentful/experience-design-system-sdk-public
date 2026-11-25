import ts from 'typescript';
import {
  readCapturedSourceNode,
  type CapturedNodeFileLookup,
} from '../../../../source-evidence/captured-source-node.js';
import type { SourceFieldSemantics } from '../../../../steps/extraction/src/types/field-semantics.js';
import { collectFieldReplay } from '../../../../steps/extraction/src/component-facts/collect-field-replay.js';
import { fieldReplayIdentity, type SourceFieldReplay } from '../../../../steps/extraction/src/types/field-replay.js';
import type { SourceCapture } from '../../../../steps/extraction/source-evidence/types.js';

export function validateSavedFieldReplay(
  semantics: SourceFieldSemantics,
  files: SourceCapture['files'] | CapturedNodeFileLookup,
): SourceFieldSemantics {
  const certificate = semantics.relationalReplay;
  if (!certificate) return semantics;
  function withheld(status: 'unavailable' | 'mismatch'): SourceFieldSemantics {
    const reason = `paired-replay-${status}`;
    const checked: SourceFieldReplay = {
      ...certificate!,
      status,
      results: certificate!.results.map((result) => ({
        ...result,
        valueComparison: { left: null, right: null },
        omissionComparison: { left: null, right: null },
        valueIndependence: { status: 'unknown', premises: [], reasons: [reason] },
        omissionSafety: { status: 'unknown', premises: [], reasons: [reason] },
        reasons: [...new Set([...result.reasons, reason])],
      })),
    };
    checked.identity = fieldReplayIdentity(checked);
    return { ...semantics, relationalReplay: checked };
  }
  const captured = readCapturedSourceNode(
    semantics.source,
    typeof files === 'function'
      ? files
      : files.map((file) => ({
          canonicalPath: file.canonicalPath,
          textHash: file.textHash,
          content: file.captured.kind === 'full' ? file.captured.text : '',
          partial: file.captured.kind !== 'full',
        })),
    certificate.limits,
    (node) =>
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node),
  );
  if (captured.status !== 'ready') return withheld(captured.status);
  const { source } = captured;
  const target = captured.node as
    | ts.FunctionDeclaration
    | ts.FunctionExpression
    | ts.ArrowFunction
    | ts.MethodDeclaration;
  const path = source.fileName;
  const text = source.text;
  const host: ts.CompilerHost = {
    getSourceFile: (requested) => (requested === path ? source : undefined),
    getDefaultLibFileName: () => '',
    writeFile: () => undefined,
    getCurrentDirectory: () => '',
    getDirectories: () => [],
    getCanonicalFileName: (path) => path,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (requested) => requested === path,
    readFile: (requested) => (requested === path ? text : undefined),
  };
  const program = ts.createProgram(
    [path],
    { noLib: true, noResolve: true, target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve },
    host,
  );
  const replay = collectFieldReplay(target, semantics, certificate.limits, undefined, program.getTypeChecker());
  if (replay.identity !== certificate.identity) return withheld('mismatch');
  return { ...semantics, relationalReplay: { ...replay, status: 'matched' } };
}
