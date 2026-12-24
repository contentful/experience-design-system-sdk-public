import { buildPrompt, createLocalCliAgentInvoker, parseToolCalls, type ToolCall } from '../../../../agents/index.js';
import { toPromptComponent } from '../../../../agents/prompts/helpers/to-prompt-component.js';
import { acceptReply, runAgentCall } from '../../../../agents/services/run-agent-call.js';
import { ISOLATED_AGENT_ENV } from '../../../../agents/constants/isolated-agent-env.js';
import { deriveComponentId } from '../../../../persistence/src/session/helpers/components/derive-component-id.js';
import type { RawComponentDefinition } from '../../../extraction/src/types/component.js';
import type { CDFComponentEntry, CDFPropertyDefinition, CDFSlotDefinition } from '../../../shared/index.js';
import type {
  CdfGenerationFailure,
  RunCdfGenerationServiceOptions,
  RunCdfGenerationServiceResult,
} from '../types/contract.js';

const DEFAULT_CONCURRENCY = 3;
const AGENT_TIMEOUT_MS = 120_000;

function toolCallsToEntry(component: RawComponentDefinition, calls: ToolCall[]): CDFComponentEntry {
  const properties: Record<string, CDFPropertyDefinition> = {};
  const slots: Record<string, CDFSlotDefinition> = {};
  let description: string | undefined;

  const knownProps = new Set(component.props.map((p) => p.name));
  const knownSlots = new Set(component.slots.map((s) => s.name));

  for (const call of calls) {
    if (call.tool === 'classify_component') {
      if (call.description) description = call.description;
    } else if (call.tool === 'classify_prop') {
      if (!knownProps.has(call.prop) || !call.cdf_type) continue;
      const prop: CDFPropertyDefinition = {
        $type: call.cdf_type as CDFPropertyDefinition['$type'],
        $category: call.cdf_category,
      };
      if (call.description) prop.$description = call.description;
      if (call.required !== undefined) prop.$required = call.required;
      if (call.default !== undefined) prop.$default = call.default;
      if (call.items) prop.$items = call.items;
      if (call.fields) prop.$fields = call.fields;
      if (call.cdf_type === 'token') {
        if (call.token_kind) prop['$token.kind'] = call.token_kind;
      } else if (call.values && call.values.length > 0) {
        prop.$values = call.values;
      }
      properties[call.prop] = prop;
    } else if (call.tool === 'classify_slot') {
      if (!knownSlots.has(call.slot)) continue;
      const slot: CDFSlotDefinition = {};
      if (call.description) slot.$description = call.description;
      if (call.required !== undefined) slot.$required = call.required;
      if (call.allowed_components && call.allowed_components.length > 0)
        slot.$allowedComponents = call.allowed_components;
      slots[call.slot] = slot;
    }
  }

  const entry: CDFComponentEntry = { $type: 'component', $properties: properties };
  if (description) entry.$description = description;
  if (Object.keys(slots).length > 0) entry.$slots = slots;
  return entry;
}

async function generateOne(
  component: RawComponentDefinition,
  options: RunCdfGenerationServiceOptions,
  index: number,
  total: number,
): Promise<{ entry?: CDFComponentEntry; failure?: CdfGenerationFailure; warnings: string[] }> {
  const { agent, model, skillPathOverride, skillContentOverride, onProgress, onWarning } = options;

  onProgress?.(component.name, index, total);

  const rawComponentsInline = JSON.stringify(toPromptComponent(component));

  const prompt = await buildPrompt({
    skill: 'components',
    mode: 'autonomous',
    rawComponentsInline,
    outDir: '',
    componentName: component.name,
    skillPathOverride,
    skillContentOverride,
  });

  const invoker = createLocalCliAgentInvoker();
  let outcome;
  try {
    outcome = await runAgentCall({
      subjectId: deriveComponentId(component.name, component.source),
      prompt,
      maxAttempts: 1,
      invoke: (attemptPrompt) =>
        invoker.invoke({
          agent,
          model,
          prompt: attemptPrompt,
          timeoutMs: AGENT_TIMEOUT_MS,
          env: ISOLATED_AGENT_ENV,
          purpose: `generate ${component.name}`,
        }),
      parse: parseToolCalls,
      validate: acceptReply,
    });
  } catch (error) {
    return {
      failure: { componentName: component.name, error: error instanceof Error ? error.message : String(error) },
      warnings: [],
    };
  }

  if (outcome.status !== 'accepted') {
    const { result } = outcome.last;
    const error =
      outcome.status === 'timed-out'
        ? 'agent timed out'
        : `agent exited with code ${result.exitCode}: ${result.stderr.slice(0, 500)}`;
    return { failure: { componentName: component.name, error }, warnings: [] };
  }

  const { calls, warnings } = outcome.value;
  for (const w of warnings) onWarning?.(`${component.name}: ${w}`);

  const entry = toolCallsToEntry(component, calls);

  return { entry, warnings };
}

export async function runCdfGenerationService(
  options: RunCdfGenerationServiceOptions,
): Promise<RunCdfGenerationServiceResult> {
  const { components, concurrency = DEFAULT_CONCURRENCY } = options;

  const resultComponents: CDFComponentEntry[] = [];
  const allWarnings: string[] = [];
  const failures: CdfGenerationFailure[] = [];
  const total = components.length;

  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < total) {
      const i = cursor++;
      const component = components[i]!;
      const result = await generateOne(component, options, i, total);
      if (result.failure) {
        failures.push(result.failure);
      } else if (result.entry) {
        resultComponents.push(result.entry);
      }
      allWarnings.push(...result.warnings);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));

  return { components: resultComponents, warnings: allWarnings, failures };
}
