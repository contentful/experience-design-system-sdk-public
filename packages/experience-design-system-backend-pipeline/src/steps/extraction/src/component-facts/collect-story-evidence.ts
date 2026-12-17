import ts from 'typescript';
import type { Project } from 'ts-morph';
import { STORY_FILE_PATTERN } from '../../../../persistence/src/constants/file-patterns.js';
import type { ExtractionDiagnostics } from '../candidates/types.js';
import type { ComponentFacts, StoryEvidence, StoryValue } from '../types/component-facts.js';
import { collectSourceReferences } from './collect-source-references.js';
import { SourceObservationReader } from './source-observation-reader.js';

const MAX_STORY_ITEMS = 256;
const MAX_EXPRESSION_LENGTH = 200;
const USAGE_KINDS = new Set(['jsx', 'call', 'value']);
const SITE_KINDS = new Set(['jsx', 'call']);

export interface StoryEvidenceOwner {
  facts: ComponentFacts;
  owners: readonly ts.Node[];
}
type StoryEntry = Omit<StoryEvidence['stories'][number], 'file'> & { start: number; end: number };
interface StoryFileSummary {
  file: Omit<StoryEvidence['files'][number], 'meta'>;
  meta: [number, number] | null;
  stories: StoryEntry[];
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
    node = node.expression;
  return node;
}
function storyValue(node: ts.Expression): StoryValue {
  const value = unwrap(node);
  if (ts.isStringLiteralLike(value)) return value.text;
  if (ts.isNumericLiteral(value)) return Number(value.text);
  if (value.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (value.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (value.kind === ts.SyntaxKind.NullKeyword) return null;
  return { expression: value.getText().slice(0, MAX_EXPRESSION_LENGTH) };
}
function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const item of object.properties)
    if (ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)))
      if (item.name.text === name) return item.initializer;
  return undefined;
}
function args(object: ts.ObjectLiteralExpression): Record<string, StoryValue> {
  const value = property(object, 'args');
  const literal = value ? unwrap(value) : undefined;
  const result: Record<string, StoryValue> = {};
  if (!literal || !ts.isObjectLiteralExpression(literal)) return result;
  for (const item of literal.properties)
    if (ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)))
      result[item.name.text] = storyValue(item.initializer);
    else if (ts.isShorthandPropertyAssignment(item)) result[item.name.text] = { expression: item.name.text };
  return result;
}
function decorators(object: ts.ObjectLiteralExpression): number {
  const value = property(object, 'decorators');
  if (!value) return 0;
  const list = unwrap(value);
  return ts.isArrayLiteralExpression(list) ? list.elements.length : 1;
}
function objectInitializer(file: ts.SourceFile, expression: ts.Expression): ts.ObjectLiteralExpression | undefined {
  const value = unwrap(expression);
  if (ts.isObjectLiteralExpression(value)) return value;
  if (!ts.isIdentifier(value)) return undefined;
  for (const statement of file.statements)
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name) && declaration.name.text === value.text && declaration.initializer) {
          const initializer = unwrap(declaration.initializer);
          return ts.isObjectLiteralExpression(initializer) ? initializer : undefined;
        }
  return undefined;
}

function summarizeStoryFile(file: ts.SourceFile, reader: SourceObservationReader): StoryFileSummary {
  const location = reader.location(file);
  const summary: StoryFileSummary = {
    file: { path: location.canonicalPath!, textHash: location.textHash!, title: null, args: {}, decorators: 0 },
    meta: null,
    stories: [],
  };
  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const meta = objectInitializer(file, statement.expression);
      if (!meta) continue;
      const title = property(meta, 'title');
      const component = property(meta, 'component');
      summary.file.title =
        title && ts.isStringLiteralLike(unwrap(title)) ? (unwrap(title) as ts.StringLiteralLike).text : null;
      summary.file.args = args(meta);
      summary.file.decorators = decorators(meta);
      summary.meta = component ? [component.getStart(file), component.getEnd()] : null;
    } else if (
      ts.isVariableStatement(statement) &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    )
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
        const story = unwrap(declaration.initializer);
        const object = ts.isObjectLiteralExpression(story) ? story : undefined;
        const name = object ? property(object, 'name') : undefined;
        summary.stories.push({
          exportName: declaration.name.text,
          name: name && ts.isStringLiteralLike(unwrap(name)) ? (unwrap(name) as ts.StringLiteralLike).text : null,
          line: file.getLineAndCharacterOfPosition(declaration.getStart(file)).line + 1,
          args: object ? args(object) : {},
          decorators: object ? decorators(object) : 0,
          start: declaration.getStart(file),
          end: declaration.getEnd(),
        });
      }
  }
  return summary;
}

export function collectStoryEvidence(
  project: Project,
  storyFiles: readonly string[],
  components: readonly StoryEvidenceOwner[],
  diagnostics: ExtractionDiagnostics,
  signal?: AbortSignal,
): void {
  for (const path of storyFiles)
    try {
      project.addSourceFileAtPath(path);
    } catch {
      diagnostics.modules.push({
        specifier: 'story-evidence',
        fromPath: path,
        outcome: 'unavailable',
        reason: 'story-source-unavailable',
      });
    }
  if (!components.length) return;
  const program = project.getProgram().compilerObject as unknown as ts.Program;
  const checker = program.getTypeChecker();
  const summaries = new Map<string, StoryFileSummary>();
  const sources = new Map<string, ts.SourceFile>();
  for (const { facts, owners } of components) {
    const collection = facts.sourceObservations;
    const component = owners[0] as ts.FunctionLikeDeclaration | undefined;
    if (!collection || !component || signal?.aborted) continue;
    const reader = new SourceObservationReader(checker, program, { ...collection, omissions: [] });
    if (!sources.size)
      for (const file of program.getSourceFiles())
        if (STORY_FILE_PATTERN.test(file.fileName)) sources.set(reader.location(file).canonicalPath!, file);
    const index = collectSourceReferences(component, reader, owners.slice(1), signal, 'stories');
    const evidence: StoryEvidence = {
      schemaVersion: 1,
      kind: 'story',
      files: [],
      stories: [],
      usages: [],
      omissions: [...new Set(index.omissions.map((omission) => omission.reason))].sort(),
    };
    const fileIndexes = new Map<string, number>();
    const fileIndex = (summary: StoryFileSummary): number => {
      let position = fileIndexes.get(summary.file.path);
      if (position === undefined) {
        position = evidence.files.push({ ...summary.file, meta: false }) - 1;
        fileIndexes.set(summary.file.path, position);
      }
      return position;
    };
    for (const reference of index.references) {
      if (!USAGE_KINDS.has(reference.kind)) continue;
      if (!reference.targets.some((target) => target.declarationId === index.componentDeclarationId)) continue;
      const path = reference.location.canonicalPath!;
      const source = sources.get(path);
      if (!source) continue;
      let summary = summaries.get(path);
      if (!summary) summaries.set(path, (summary = summarizeStoryFile(source, reader)));
      const start = reference.location.startOffset!;
      if (summary.meta && start >= summary.meta[0] && start < summary.meta[1]) {
        const file = fileIndex(summary);
        if (!evidence.files[file]!.meta)
          for (const { start: _start, end: _end, ...story } of summary.stories)
            if (evidence.stories.length < MAX_STORY_ITEMS) evidence.stories.push({ file, ...story });
            else evidence.omissions.push('story-limit');
        evidence.files[file]!.meta = true;
        continue;
      }
      if (!SITE_KINDS.has(reference.kind)) continue;
      const file = fileIndex(summary);
      if (evidence.usages.length >= MAX_STORY_ITEMS) {
        evidence.omissions.push('story-usage-limit');
        continue;
      }
      const props: Record<string, StoryValue> = {};
      for (const input of reference.inputs)
        if (input.state === 'provided')
          props[input.name] =
            input.value !== undefined
              ? input.value
              : { expression: (input.expression ?? '').slice(0, MAX_EXPRESSION_LENGTH) };
      evidence.usages.push({
        file,
        kind: reference.kind as StoryEvidence['usages'][number]['kind'],
        story: summary.stories.find((story) => start >= story.start && start < story.end)?.exportName ?? null,
        line: reference.location.startLine!,
        startOffset: start,
        endOffset: reference.location.endOffset!,
        props,
      });
    }
    evidence.omissions = [...new Set(evidence.omissions)].sort();
    if (evidence.files.length) facts.storyEvidence = evidence;
  }
}
