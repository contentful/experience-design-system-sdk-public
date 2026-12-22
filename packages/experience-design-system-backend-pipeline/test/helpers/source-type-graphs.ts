import type { CapturedLocationBinder } from '../../src/persistence/src/session/repositories/captured-file-lookup.js';
import type { SourceTypeGraph } from '../../src/steps/extraction/src/candidates/types.js';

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
