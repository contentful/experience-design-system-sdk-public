import { withTimes, type RunningLine } from '../../shared/running-step/logic.js';
import type { GenerationProgress } from './types.js';

export function initialProgress(): GenerationProgress {
  return { components: null, mapTokens: 'idle', mapTokensEligible: null };
}

function formatAcceptanceSummary(counts: { accepted: number; autoRejected: number }): string {
  const accepted = `${counts.accepted} component${counts.accepted === 1 ? '' : 's'} accepted`;
  if (counts.autoRejected === 0) return `${accepted}.`;
  return `${accepted}, ${counts.autoRejected} excluded due to validation errors.`;
}

const componentsLabel = (count: number): string => `component${count === 1 ? '' : 's'}`;

const capitalize = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);

export function describeGeneration(input: { acceptedCount: number; agent: string; hasTokens: boolean }): string {
  const agent = capitalize(input.agent);
  return (
    `${formatAcceptanceSummary({ accepted: input.acceptedCount, autoRejected: 0 })}\n` +
    `${agent} is reading each selected component and writing a Contentful component definition for it.` +
    `${input.hasTokens ? '\nUsing your design tokens for prop resolution.' : ''}`
  );
}

/**
 * The components row: a progress bar while they are being generated, then a summary once every one has been tried. A
 * component that fails does not stop the remaining components, so failures are shown as they happen.
 */
function componentsRow(components: GenerationProgress['components'], name: string): RunningLine {
  if (!components) return { text: `Starting up ${name}...`, complete: false };
  const {
    done,
    total,
    current,
    failed,
    needsReview = 0,
    reused = 0,
    waits = 0,
    forwardReruns = 0,
    forwardWarnings = 0,
  } = components;
  const waited =
    (waits > 0 ? `, ${waits} ${waits === 1 ? 'wait' : 'waits'} for a child` : '') +
    (forwardReruns > 0 ? `, ${forwardReruns} ${forwardReruns === 1 ? 'rerun' : 'reruns'} for a forwarded prop` : '') +
    (forwardWarnings > 0
      ? `, ${forwardWarnings} forwarded ${forwardWarnings === 1 ? 'prop differs' : 'props differ'} from the child`
      : '');

  if (total > 0 && done >= total) {
    if (failed === 0 && needsReview > 0)
      return {
        text: `Generated ${total} ${componentsLabel(total)}, ${needsReview} ${needsReview === 1 ? 'needs' : 'need'} review${waited}`,
        complete: true,
        state: 'warning',
      };
    return failed > 0
      ? {
          text: `Generated ${total - failed} of ${total} components, ${failed} failed${needsReview > 0 ? `, ${needsReview} ${needsReview === 1 ? 'needs' : 'need'} review` : ''}${waited}`,
          complete: false,
          state: 'failed',
        }
      : {
          text: `Generated ${total} ${componentsLabel(total)}${reused > 0 ? `, ${reused} reused from earlier runs` : ''}${waited}`,
          complete: true,
        };
  }
  return {
    text: failed > 0 ? `${current} (${failed} failed so far)` : current,
    complete: false,
    progress: { done, total },
    ...(failed > 0 ? { state: 'warning' as const } : {}),
  };
}

const inputsLabel = (count: number): string => `${count} input${count === 1 ? '' : 's'}`;

function finishedModelsText({ explored, held, saved, warnings }: NonNullable<GenerationProgress['models']>): string {
  const counts = [
    ...(explored > 0 ? [`Named models for ${inputsLabel(explored)}`] : []),
    ...(saved > 0 ? [`${inputsLabel(saved)} named earlier`] : []),
    ...(held > 0 ? [`${inputsLabel(held)} held without names`] : []),
  ];
  const text = counts.length ? counts.join(', ') : 'No models named';
  const [first, ...rest] = warnings;
  return first ? `${text}: ${first}${rest.length ? ` (${rest.length} more in the log)` : ''}` : text;
}

function modelsRow(models: NonNullable<GenerationProgress['models']>, name: string): RunningLine {
  const { done, total, current, held, warnings, finished } = models;
  if (finished)
    return held > 0 || warnings.length
      ? { text: finishedModelsText(models), complete: true, state: 'warning' }
      : { text: finishedModelsText(models), complete: true };
  return {
    text: current ? `Naming models: ${current}` : `Naming models via ${name}...`,
    complete: false,
    progress: { done, total },
  };
}

/** `rowMs` is how long each finished row took, by position (see `trackFinished`). */
export function progressRows(
  progress: GenerationProgress,
  agent: string,
  rowMs: ReadonlyArray<number | undefined> = [],
): RunningLine[] {
  const name = capitalize(agent);
  const { components, mapTokens, models } = progress;
  const rows: RunningLine[] = [...(models ? [modelsRow(models, name)] : []), componentsRow(components, name)];
  if (mapTokens !== 'idle') {
    rows.push({
      text: mapTokens === 'running' ? `Mapping token restrictions via ${name}...` : 'Token restrictions ready',
      complete: mapTokens === 'complete',
    });
  }
  return withTimes(rows, rowMs);
}
