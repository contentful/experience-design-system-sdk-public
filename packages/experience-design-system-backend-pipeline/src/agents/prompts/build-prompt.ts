import {
  buildStructuredStagePreamble,
  buildStructuredStagePrompt,
} from './preambles/build-structured-stage-preamble.js';
import type { PromptOptions } from '../types/prompts.js';
import type { Skill } from '../types/prompts.js';
import {
  AUTHORING_RESPONSIBILITY_GUIDANCE,
  NULLABLE_AUTHORING_GUIDANCE,
} from './helpers/authoring-decision-guidance.js';
import { buildInputSections } from './helpers/build-input-sections.js';
import { readSkillFile } from './helpers/read-skill-file.js';
import { selectSkillSections } from './helpers/select-skill-sections.js';
import { buildComponentsPreamble } from './preambles/build-components-preamble.js';
import { buildDebateSelectContext, buildDebateSelectPreamble } from './preambles/build-debate-select-preamble.js';
import { buildMapTokensPreamble } from './preambles/build-map-tokens-preamble.js';
import { buildModelComponentPreamble } from './preambles/build-model-component-preamble.js';
import { buildSelectPreamble } from './preambles/build-select-preamble.js';
import { buildTokensPreamble } from './preambles/build-tokens-preamble.js';
import { runSourceAnalysis } from '../../source-analysis/run.js';
import {
  deduplicatePromptInput,
  PROMPT_REFERENCE_RULES,
  promptReferenceInstructions,
} from './helpers/deduplicate-prompt-input.js';

/** One builder per skill. Add a new entry and TypeScript enforces exhaustiveness at the keyed access site. */
const PREAMBLE_BUILDERS: Record<Skill, (options: PromptOptions, inputBlock: string) => string> = {
  components: buildComponentsPreamble,
  select: buildSelectPreamble,
  'map-tokens': buildMapTokensPreamble,
  tokens: buildTokensPreamble,
  'debate-select': buildDebateSelectPreamble,
  'explore-components': buildStructuredStagePreamble,
  'explore-inventory': buildStructuredStagePreamble,
  'model-component': buildModelComponentPreamble,
  tier: buildStructuredStagePreamble,
  verify: buildStructuredStagePreamble,
  check: buildStructuredStagePreamble,
  questions: buildStructuredStagePreamble,
  cluster: buildStructuredStagePreamble,
  debate: buildStructuredStagePreamble,
  judge: buildStructuredStagePreamble,
};

export async function buildPrompt(options: PromptOptions): Promise<string> {
  const skillContent = selectSkillSections(
    options.skillContentOverride ?? (await readSkillFile(options.skill, options.skillPathOverride)),
    options,
  );
  if (
    [
      'explore-components',
      'explore-inventory',
      'tier',
      'verify',
      'check',
      'questions',
      'cluster',
      'debate',
      'judge',
    ].includes(options.skill)
  ) {
    const { readFile } = await import('node:fs/promises');
    const { resolveSkillPath } = await import('./resolve-skill-path.js');
    const { dirname, join } = await import('node:path');
    const rulesPath = join(dirname(resolveSkillPath('explore-components')), 'rules.md');
    const rules = await readFile(rulesPath, 'utf8');
    const sections = buildInputSections(options);
    const inputBlock = sections.length > 0 ? `\n\n${sections.join('\n\n')}` : '';
    const input = options.stageInputInline ?? '{}';
    const compact =
      options.stageInputEncoding === 'indexed-evidence'
        ? {
            json: input,
            referenceKey: undefined,
            referenceCount: 0,
            originalCharacters: input.length,
            compactCharacters: input.length,
          }
        : input.length > 262144
          ? await runSourceAnalysis('deduplicatePrompt', { json: input }, { signal: options.signal })
          : deduplicatePromptInput(input);
    const referenceRules = compact.referenceKey ? `\n${PROMPT_REFERENCE_RULES}` : '';
    const referenceContext = compact.referenceKey ? `\n${promptReferenceInstructions(compact.referenceKey)}` : '';
    return buildStructuredStagePrompt(
      { ...options, stageInputInline: compact.json },
      `${rules}\n${AUTHORING_RESPONSIBILITY_GUIDANCE}\n${NULLABLE_AUTHORING_GUIDANCE}\n${skillContent}${referenceRules}`,
      `${referenceContext}${inputBlock}`,
    );
  }
  const preamble = PREAMBLE_BUILDERS[options.skill](options, '');
  const sections = buildInputSections(options);
  const inputBlock = sections.length > 0 ? `\n\n${sections.join('\n\n')}` : '';
  const context = options.skill === 'debate-select' ? buildDebateSelectContext(options, inputBlock) : inputBlock;
  return `${preamble}\n\nSkill instructions follow:\n---\n${skillContent}\n\nRuntime context:${context}`;
}
