import {
  createCapturedLocationBinder,
  type CapturedLocationBinder,
} from '../../src/persistence/src/session/repositories/captured-file-lookup.js';
import type { SourceTypeGraphFiles } from '../../src/persistence/src/session/repositories/source-type-graphs.js';
import type { SourceCapture } from '../../src/steps/extraction/source-evidence/types.js';
import type { SourceTypeGraph } from '../../src/steps/extraction/src/candidates/types.js';

export function capturedGraphFiles(files: SourceCapture['files']): SourceTypeGraphFiles {
  const byId = new Map(files.map((file) => [file.fileId, file]));
  return { fileById: (fileId) => byId.get(fileId), bindLocation: createCapturedLocationBinder(files) };
}

export function rebindGraph(graph: SourceTypeGraph, bind: CapturedLocationBinder): SourceTypeGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => ({
      ...node,
      declarations: node.declarations.map(bind),
      ...(node.renderContract
        ? { renderContract: { ...node.renderContract, declaration: bind(node.renderContract.declaration) } }
        : {}),
      ...(node.fields
        ? {
            fields: node.fields.map((field) =>
              field.declarations ? { ...field, declarations: field.declarations.map(bind) } : field,
            ),
          }
        : {}),
    })),
  };
}
