import type { DatabaseSync } from 'node:sqlite';
import type {
  CDFComponentEntry,
  CDFFieldDefinition,
  RepresentationPlan,
} from '@contentful/experience-design-system-types';
import { loadCDFComponents, type RawComponentWithId } from '../../../persistence/src/session/repositories/db.js';
import type { SourceTypeGraphFiles } from '../../../persistence/src/session/repositories/source-type-graphs.js';
import { loadPropForwards, type PropForward } from '../../../persistence/src/session/repositories/prop-forwards.js';
import { replaceForwardWarnings } from '../../../persistence/src/session/repositories/held-components.js';
import { componentFindings } from '../../../source-evidence/indexed-evidence/session-reader.js';
import type { GeneratedComponentResult, GenerateComponentsProgress } from '../types.js';
import type { GenerationFollowUp } from './run-one-generate-component.js';
import { linkGroups, runGenerationPool } from './run-generation-pool.js';

interface Mismatch {
  forward: PropForward;
  line: string;
  rerun: boolean;
}

type Decision = { model: string | undefined; keys: readonly string[] } | { property: CDFFieldDefinition };

interface CheckPropForwardsOptions {
  db: DatabaseSync;
  sessionId: string;
  startedAt: string;
  components: readonly RawComponentWithId[];
  results: GeneratedComponentResult[];
  files: SourceTypeGraphFiles | undefined;
  concurrency: number;
  rerun: (index: number, followUp: GenerationFollowUp) => Promise<GeneratedComponentResult>;
  onProgress: ((event: GenerateComponentsProgress) => void) | undefined;
}

function describeDecision(property: CDFFieldDefinition): string {
  const kind = property['$token.kind'];
  const values = property.$values;
  const fields = property.$fields;
  return [
    property.$type,
    ...(kind ? [kind] : []),
    ...(values?.length ? [`[${values.join(', ')}]`] : []),
    ...(property.$items ? [`of ${describeDecision(property.$items)}`] : []),
    ...(fields
      ? [
          `{ ${Object.entries(fields)
            .map(([name, field]) => `${name}: ${describeDecision(field)}`)
            .join(', ')} }`,
        ]
      : []),
  ].join(' ');
}

export function decisionsAgree(parent: CDFFieldDefinition, child: CDFFieldDefinition): boolean {
  if (parent.$type !== child.$type) return false;
  const parentKind = parent['$token.kind'];
  const childKind = child['$token.kind'];
  if (parentKind && childKind && parentKind !== childKind) return false;
  if (parent.$items && child.$items && !decisionsAgree(parent.$items, child.$items)) return false;
  if (parent.$fields && child.$fields) {
    const names = Object.keys(child.$fields);
    if (names.length !== Object.keys(parent.$fields).length) return false;
    if (!names.every((name) => parent.$fields![name] && decisionsAgree(parent.$fields![name], child.$fields![name]!)))
      return false;
  }
  if (!child.$values?.length) return true;
  const allowed = new Set(child.$values.map(String));
  return !!parent.$values?.length && parent.$values.every((value) => allowed.has(String(value)));
}

function modelType(plan: RepresentationPlan, keys: readonly string[]): string | undefined {
  const nodes = new Map(plan.logicalGraph.nodes.map((node) => [node.id, node]));
  const types = plan.models
    .filter((model) => keys.includes(model.key))
    .map((model) => nodes.get(model.nodeId)?.compilerIdentity?.typeId);
  return types.length && types.every(Boolean) ? JSON.stringify(types.sort()) : undefined;
}

function decisionOf(entry: CDFComponentEntry, prop: string): Decision | undefined {
  const plan = entry.$representationPlans?.[prop];
  if (plan?.attachment) {
    const keys = plan.attachment.definition.$allowedComponents ?? [];
    return { model: modelType(plan, keys), keys };
  }
  const property = entry.$properties[prop];
  return property && property.$category !== 'unattached' ? { property } : undefined;
}

const describeSide = (decision: Decision): string =>
  'property' in decision ? describeDecision(decision.property) : `model ${decision.keys.join(' | ')}`;

function agree(parent: Decision, child: Decision): boolean {
  if ('property' in parent && 'property' in child) return decisionsAgree(parent.property, child.property);
  if ('model' in parent && 'model' in child) return !!parent.model && parent.model === child.model;
  return false;
}

function findMismatches(
  db: DatabaseSync,
  sessionId: string,
  forwards: readonly PropForward[],
  ids: readonly string[],
  files: SourceTypeGraphFiles | undefined,
): Mismatch[] {
  const saved = new Map(
    loadCDFComponents(db, sessionId, ids, { includeHeld: true, files }).map((c) => [c.componentId, c]),
  );
  return forwards.flatMap((forward) => {
    const parent = saved.get(forward.parentId);
    const child = saved.get(forward.childId);
    const decided = parent && decisionOf(parent.entry, forward.parentProp);
    const received = child && decisionOf(child.entry, forward.childProp);
    if (!decided || !received || agree(decided, received)) return [];
    return [
      {
        forward,
        line: `${parent!.key}.${forward.parentProp} → ${child!.key}.${forward.childProp}: ${describeSide(decided)} vs ${describeSide(received)}`,
        rerun: 'property' in decided && 'property' in received,
      },
    ];
  });
}

function forwardMismatchMessage(findings: readonly unknown[], lines: readonly string[]): string {
  return [
    ...findings.map((entry) => JSON.stringify(entry)),
    'These props are passed unchanged to a child prop, but your decision differs from the child decision (yours vs the child):',
    ...lines.map((line) => `- ${line}`),
    'Make each decision agree with the child findings above, or keep yours if the child is wrong. Reply with the complete tool calls.',
  ].join('\n');
}

export async function checkPropForwards(options: CheckPropForwardsOptions): Promise<void> {
  const { db, sessionId, startedAt, components, results, files, concurrency, rerun, onProgress } = options;
  const positions = new Map(components.map((component, index) => [component.component_id, index]));
  const forwards = loadPropForwards(db, sessionId).filter(
    (forward) => positions.has(forward.parentId) && positions.has(forward.childId),
  );
  const runIds = [...positions.keys()];
  if (forwards.length === 0) return replaceForwardWarnings(db, sessionId, runIds, []);
  const ids = [...new Set(forwards.flatMap((forward) => [forward.parentId, forward.childId]))];
  const first = findMismatches(db, sessionId, forwards, ids, files);
  const byParent = Map.groupBy(
    first.filter((mismatch) => mismatch.rerun),
    (mismatch) => mismatch.forward.parentId,
  );
  const rerunIds = [...byParent.keys()];
  await runGenerationPool(rerunIds, linkGroups(rerunIds, []), { concurrency, warmUp: false }, async (parentId) => {
    const index = positions.get(parentId)!;
    const mismatches = byParent.get(parentId)!;
    const lines = mismatches.map((mismatch) => mismatch.line);
    onProgress?.({
      kind: 'component:forward-mismatch',
      name: components[index]!.name,
      state: 'rerun',
      message: lines.join('; '),
    });
    const findings = [...new Set(mismatches.map((mismatch) => mismatch.forward.childId))].map((childId) =>
      componentFindings(db, sessionId, childId, { since: startedAt, waits: false }),
    );
    const previous = results[index]!;
    const result = await rerun(index, {
      message: forwardMismatchMessage(findings, lines),
      conversation: previous.conversation,
    });
    if (result.failed) return;
    results[index] = { ...result, renamedSlotsCount: previous.renamedSlotsCount };
    if (previous.reviewRequired) onProgress?.({ kind: 'component:review-cleared', name: components[index]!.name });
  });
  const remaining = rerunIds.length ? findMismatches(db, sessionId, forwards, ids, files) : first;
  replaceForwardWarnings(
    db,
    sessionId,
    runIds,
    remaining.map((mismatch) => ({ componentId: mismatch.forward.parentId, reason: mismatch.line })),
  );
  for (const mismatch of remaining)
    onProgress?.({
      kind: 'component:forward-mismatch',
      name: components[positions.get(mismatch.forward.parentId)!]!.name,
      state: 'warning',
      message: mismatch.line,
    });
}
