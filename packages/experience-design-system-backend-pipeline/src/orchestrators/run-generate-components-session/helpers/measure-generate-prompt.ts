import type { ComponentSourceRef } from '../../../agents/types/prompts.js';
import type { AgentRunTrace } from '../../../agents/types/agent-run.js';
import type { AgentAttemptSummary, GeneratePromptSizes } from '../types.js';

// What a failed generation can say about its prompt without saying anything in it: how many characters each input added,
// which one was the largest, and how big the pieces are that usually make a prompt too big. Only lengths and counts are
// kept, never the text, so the numbers are safe to put in a debug log that a customer sends us.

export interface MeasureGeneratePromptInput {
  prompt: string;
  rawComponentsInline: string;
  props: ReadonlyArray<{ name: string; type: string }>;
  slotCount: number;
  sourceRef: ComponentSourceRef;
  existingComponentsInline: string | undefined;
  /** The small index that points at the space's token and component files. The files themselves are not in the prompt. */
  spaceInventoryIndexInline: string | undefined;
  spaceCandidatesInline?: string;
  componentAllowlistInline: string;
  tokensInline: string | undefined;
  tokenMapInline: string | undefined;
  /** How many components and tokens the target space has, or null when the space was not looked up. */
  space: { components: number; tokens: number } | null;
}

export function measureGeneratePrompt(input: MeasureGeneratePromptInput): GeneratePromptSizes {
  const siblings = input.sourceRef.siblingFiles ?? [];
  const source = {
    main_chars: input.sourceRef.content?.length ?? 0,
    sibling_files: siblings.length,
    sibling_chars: siblings.reduce((sum, file) => sum + file.content.length, 0),
    truncated_siblings: input.sourceRef.truncatedSiblingCount ?? 0,
  };
  const named: Record<string, number> = {
    component: input.rawComponentsInline.length,
    source: source.main_chars + source.sibling_chars,
    existing_components: input.existingComponentsInline?.length ?? 0,
    space_inventory_index: input.spaceInventoryIndexInline?.length ?? 0,
    space_candidates: input.spaceCandidatesInline?.length ?? 0,
    allowlist: input.componentAllowlistInline.length,
    tokens: input.tokensInline?.length ?? 0,
    token_names: input.tokenMapInline?.length ?? 0,
  };
  const counted = Object.values(named).reduce((sum, chars) => sum + chars, 0);
  // Instructions, the skill text and the framing around each input.
  const sections = { ...named, instructions_and_framing: Math.max(0, input.prompt.length - counted) };
  const [largest = 'component'] = Object.entries(sections).sort(([, a], [, b]) => b - a)[0] ?? [];

  const longest = input.props.reduce<{ name: string; chars: number } | null>(
    (best, prop) => (!best || prop.type.length > best.chars ? { name: prop.name, chars: prop.type.length } : best),
    null,
  );
  return {
    prompt_chars: input.prompt.length,
    sections,
    largest_section: largest,
    component: { props: input.props.length, slots: input.slotCount, longest_prop_type: longest },
    source,
    space: input.space,
  };
}

/** One attempt's outcome: the exit code and how much output there was, plus the agent's own token counts when it gave any. */
export function summarizeAttempt(
  attempt: number,
  result: {
    exitCode: number;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    nativeUsage?: { counters: Record<string, number> };
    trace?: AgentRunTrace;
  },
): AgentAttemptSummary {
  return {
    attempt,
    exit_code: result.exitCode,
    timed_out: result.timedOut,
    stdout_chars: result.stdout.length,
    stderr_chars: result.stderr.length,
    ...(result.nativeUsage ? { usage: result.nativeUsage.counters } : {}),
    ...(result.trace ? { trace: result.trace } : {}),
  };
}
