import type { ComponentGraphNode } from '../../07-scope-gate/graph/composite-closure.js';
import { computeClosure } from '../../07-scope-gate/graph/composite-closure.js';
import { findAllAncestors } from '../../07-scope-gate/graph/lineage.js';
import type { ReviewComponentStatus } from '../types.js';

export function computeRejectCascade(target: string, components: ComponentGraphNode[]): Set<string> {
  const out = new Set<string>();
  out.add(target);
  for (const ancestor of findAllAncestors(target, components)) {
    out.add(ancestor);
  }
  return out;
}

export function computeAcceptCascade(target: string, components: ComponentGraphNode[]): Set<string> {
  const out = new Set<string>();
  out.add(target);
  const closure = computeClosure(target, components);
  for (const node of closure.nodes) {
    out.add(node.name);
  }
  return out;
}

type ModelBindingRef = { componentId: string; propertyId: string };
type ReviewRow = {
  componentId: string;
  key: string;
  status: ReviewComponentStatus;
  entry?: { $model?: ModelBindingRef };
};

const sameModelProp = (row: ReviewRow, model: ModelBindingRef): boolean =>
  row.entry?.$model?.componentId === model.componentId && row.entry.$model.propertyId === model.propertyId;

const reaches = (row: ReviewRow, target: ReviewRow, cascade: ReadonlySet<string>): boolean =>
  row.key === target.key ? row.componentId === target.componentId : cascade.has(row.key);

export function acceptFrom<T extends ReviewRow>(rows: T[], target: ReviewRow, components: ComponentGraphNode[]): T[] {
  const cascade = computeAcceptCascade(target.key, components);
  const model = target.entry?.$model;
  return rows.map((row) =>
    reaches(row, target, cascade) || (model && sameModelProp(row, model)) ? { ...row, status: 'accepted' } : row,
  );
}

export function rejectFrom<T extends ReviewRow>(rows: T[], target: ReviewRow, components: ComponentGraphNode[]): T[] {
  const model = target.entry?.$model;
  if (model) return rows.map((row) => (sameModelProp(row, model) ? { ...row, status: 'rejected' } : row));
  const rejectCascade = computeRejectCascade(target.key, components);
  const acceptCascade = computeAcceptCascade(target.key, components);
  return rows.map((row) => {
    if (reaches(row, target, rejectCascade)) return { ...row, status: 'rejected' };
    if (row.key !== target.key && acceptCascade.has(row.key)) return { ...row, status: 'needs-review' };
    return row;
  });
}
