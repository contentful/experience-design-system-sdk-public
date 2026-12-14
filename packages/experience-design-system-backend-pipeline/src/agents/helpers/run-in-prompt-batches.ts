import type { AgentRunResult } from '../types/agent-run.js';

/**
 * Characters of prompt one agent call may carry. About 300k characters is 75-120k tokens depending on how JSON-heavy the
 * prompt is, which leaves room under a 200k-token window for the agent's own system prompt and its reply. Override with
 * `EDS_MAX_PROMPT_CHARS`, for example to force small batches when testing.
 */
const DEFAULT_MAX_PROMPT_CHARS = 300_000;

const PROMPT_TOO_LONG = /prompt is too long|context_length_exceeded|maximum context length|exceeds the context window/i;

export function resolveMaxPromptChars(): number {
  const value = Number(process.env['EDS_MAX_PROMPT_CHARS']);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_PROMPT_CHARS;
}

/**
 * True when the agent refused the prompt for its size. Claude reports this as a short message, and not always with a
 * non-zero exit code, so a run that exited 0 only counts when it produced almost no output.
 */
export function isPromptTooLong(result: AgentRunResult): boolean {
  if (result.timedOut) return false;
  const failed = result.exitCode !== 0 || result.stdout.trim().length < 400;
  return failed && PROMPT_TOO_LONG.test(`${result.stderr}\n${result.stdout}`);
}

export interface PromptBatch<T> {
  items: T[];
  result: AgentRunResult;
}

export interface RunInPromptBatchesOptions<T> {
  items: T[];
  /** Builds the full prompt for a subset of the items. Must not depend on the other items. */
  buildPrompt: (items: T[]) => Promise<string>;
  invoke: (prompt: string) => Promise<AgentRunResult>;
  maxChars?: number;
}

/**
 * Runs one agent call per batch of items, so a prompt never grows with the size of the library.
 *
 * Starts with every item in one batch. A batch is split in half when its prompt is over the character budget, and again
 * when the agent still rejects it as too long. A single item is never split, so an item that is too large on its own
 * comes back as the agent's failure. Batches run one after another and come back in the order of the items. The caller
 * checks each result for a timeout or a non-zero exit.
 */
export async function runInPromptBatches<T>(options: RunInPromptBatchesOptions<T>): Promise<Array<PromptBatch<T>>> {
  const maxChars = options.maxChars ?? resolveMaxPromptChars();

  async function run(items: T[]): Promise<Array<PromptBatch<T>>> {
    const split = async (): Promise<Array<PromptBatch<T>>> => {
      const middle = Math.ceil(items.length / 2);
      return [...(await run(items.slice(0, middle))), ...(await run(items.slice(middle)))];
    };

    const prompt = await options.buildPrompt(items);
    if (items.length > 1 && prompt.length > maxChars) return split();

    const result = await options.invoke(prompt);
    if (items.length > 1 && isPromptTooLong(result)) return split();
    return [{ items, result }];
  }

  return run(options.items);
}
