import { z } from 'zod';
import type { CDFComponentEntry } from '../cdf/types.js';
import { jsonEqual } from './json-value.js';
import { isGeneratedModelKey } from './content-digest.js';
import type { LogicalPhysicalMapping, RepresentationPlan } from './representation-plan.js';

const text = z.string().trim().min(1);
const judgment = {
  name: text,
  description: text,
  reasoning: text,
  sourceNodeIds: z.array(text).min(1),
};

export const ModelComponentExplorationSchema = z
  .object({
    modelKey: text,
    nodeId: text,
    sourceRevision: text,
    name: text,
    description: text,
    properties: z.array(
      z
        .object({
          ...judgment,
          category: z.enum(['content', 'design']),
        })
        .strict(),
    ),
    slots: z.array(z.object(judgment).strict()),
    modelingNotes: z.array(text),
  })
  .strict();

export type ModelComponentExploration = z.infer<typeof ModelComponentExplorationSchema>;
export const modelComponentExplorationJsonSchema = JSON.parse(
  JSON.stringify(z.toJSONSchema(ModelComponentExplorationSchema, { target: 'draft-7' })),
) as ReturnType<typeof z.toJSONSchema>;

export function applyModelComponentExploration(
  input: ModelComponentExploration,
  model: { key: string; nodeId: string; entry: CDFComponentEntry },
  mappings: Map<string, LogicalPhysicalMapping>,
  sourceRevision: string,
): void {
  const report = ModelComponentExplorationSchema.parse(input);
  if (report.modelKey !== model.key || report.nodeId !== model.nodeId || report.sourceRevision !== sourceRevision)
    throw new Error('Model exploration has a stale or different source owner');
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(report.name) || isGeneratedModelKey(report.name))
    throw new Error('Model exploration name must be a readable component identifier');
  const exact = (names: string[], expected: string[], subject: string): void => {
    if (new Set(names).size !== names.length || !jsonEqual([...names].sort(), [...expected].sort()))
      throw new Error(`Model exploration must account for every ${subject} exactly once`);
  };
  exact(
    report.properties.map((field) => field.name),
    Object.keys(model.entry.$properties),
    'property',
  );
  exact(
    report.slots.map((slot) => slot.name),
    Object.keys(model.entry.$slots ?? {}),
    'slot',
  );
  const checkNodes = (ids: string[], expected: string[]): void => {
    if (new Set(ids).size !== ids.length || ids.some((id) => !expected.includes(id)))
      throw new Error('Model exploration refers to evidence outside its exact field or slot');
  };
  model.entry.$description = report.description;
  for (const field of report.properties) {
    const mapped = [...mappings.values()].filter(
      (item) => item.componentKey === model.key && item.field === field.name,
    );
    checkNodes(
      field.sourceNodeIds,
      mapped.map((item) => item.nodeId),
    );
    const property = model.entry.$properties[field.name]!;
    property.$category = field.category;
    property.$description = field.description;
  }
  for (const slot of report.slots) {
    const definition = model.entry.$slots![slot.name]!;
    checkNodes(slot.sourceNodeIds, definition.$modelBinding ? [definition.$modelBinding.nodeId] : []);
    definition.$description = slot.description;
  }
}

export function modelExplorationComplete(plan: RepresentationPlan): boolean {
  return plan.models.every((model) =>
    plan.modelExplorations?.some(
      (report) =>
        report.modelKey === model.originalKey &&
        report.nodeId === model.nodeId &&
        report.sourceRevision === plan.identity.sourceRevision,
    ),
  );
}
