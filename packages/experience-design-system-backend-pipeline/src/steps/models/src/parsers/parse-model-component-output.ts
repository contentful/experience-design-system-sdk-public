import { z } from 'zod';
import {
  isGeneratedModelKey,
  validateCDFProperty,
  type CDFComponentEntry,
  type RepresentationPlan,
} from '@contentful/experience-design-system-types';
import type { AgentReplyCheck } from '../../../../agents/services/run-agent-call.js';
import { readToolCallObjects } from '../../../../agents/parsers/helpers/read-tool-call-objects.js';

const text = z.string().trim().min(1);

const NameModelCallSchema = z
  .object({
    tool: z.literal('name_model'),
    input: text,
    modelKey: text,
    name: text,
    description: text,
    fields: z.record(z.string(), z.object({ category: z.enum(['content', 'design']), description: text }).strict()),
    slots: z.record(z.string(), text),
  })
  .strict();

type NameModelCall = z.infer<typeof NameModelCallSchema>;

export interface ExpectedModelInput {
  name: string;
  plan: Pick<RepresentationPlan, 'models'>;
}

export interface ExploredModels {
  input: string;
  calls: NameModelCall[];
}

const MODEL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

export function parseModelComponentOutput(stdout: string): { calls: unknown[]; warnings: string[] } {
  const { objects, warnings } = readToolCallObjects(stdout);
  return { calls: objects.filter((object) => object.tool === 'name_model'), warnings };
}

function sameKeys(actual: Record<string, unknown>, expected: Record<string, unknown> | undefined): boolean {
  const want = Object.keys(expected ?? {}).sort();
  const got = Object.keys(actual).sort();
  return want.length === got.length && want.every((key, index) => key === got[index]);
}

function entryProblems(call: NameModelCall, entry: CDFComponentEntry): string[] {
  const subject = `${call.input} model ${call.modelKey}`;
  const problems: string[] = [];
  if (!sameKeys(call.fields, entry.$properties))
    problems.push(
      `${subject}: "fields" must cover exactly ${JSON.stringify(Object.keys(entry.$properties))}; received ${JSON.stringify(Object.keys(call.fields))}`,
    );
  if (!sameKeys(call.slots, entry.$slots))
    problems.push(
      `${subject}: "slots" must cover exactly ${JSON.stringify(Object.keys(entry.$slots ?? {}))}; received ${JSON.stringify(Object.keys(call.slots))}`,
    );
  for (const [name, judged] of Object.entries(call.fields)) {
    const property = entry.$properties[name];
    if (property && !validateCDFProperty({ ...property, $category: judged.category }).valid)
      problems.push(`${subject}: field "${name}" (${property.$type}) can't be ${judged.category}; use content`);
  }
  return problems;
}

export function validateModelComponentOutput(
  parsed: { calls: unknown[] },
  expected: readonly ExpectedModelInput[],
  taken: ReadonlySet<string>,
): AgentReplyCheck<ExploredModels[]> {
  const problems: string[] = [];
  const calls: NameModelCall[] = [];
  for (const raw of parsed.calls) {
    const result = NameModelCallSchema.safeParse(raw);
    if (result.success) calls.push(result.data);
    else
      problems.push(
        `invalid name_model call ${JSON.stringify(raw).slice(0, 160)}: ${result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
      );
  }
  const names = new Set<string>();
  const byInput = new Map(expected.map((input) => [input.name, input]));
  const seen = new Set<string>();
  for (const call of calls) {
    const input = byInput.get(call.input);
    const model = input?.plan.models.find((item) => item.originalKey === call.modelKey);
    if (!input || !model) {
      problems.push(`${call.input} model ${call.modelKey}: not an assigned input and model key`);
      continue;
    }
    const id = `${call.input}\u0000${call.modelKey}`;
    if (seen.has(id)) problems.push(`${call.input} model ${call.modelKey}: named more than once`);
    seen.add(id);
    if (!MODEL_NAME.test(call.name) || isGeneratedModelKey(call.name))
      problems.push(`${call.input} model ${call.modelKey}: "${call.name}" is not a readable component name`);
    else if (taken.has(call.name)) problems.push(`"${call.name}" is already a component name in this session`);
    else if (names.has(call.name)) problems.push(`"${call.name}" is used for more than one model`);
    names.add(call.name);
    problems.push(...entryProblems(call, model.entry));
  }
  for (const input of expected)
    for (const model of input.plan.models)
      if (!seen.has(`${input.name}\u0000${model.originalKey}`))
        problems.push(`${input.name} model ${model.originalKey}: missing name_model call`);
  if (problems.length) return { ok: false, feedback: problems.join('\n') };
  return {
    ok: true,
    value: expected.map((input) => ({ input: input.name, calls: calls.filter((call) => call.input === input.name) })),
  };
}
