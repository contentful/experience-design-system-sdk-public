import type { PromptOptions } from '../../types/prompts.js';

type SkillCondition = 'tokens' | 'space';

const SECTION = /<!-- when: ([a-z-]+) -->\n([\s\S]*?)<!-- end when -->\n?/g;

function skillConditions(options: PromptOptions): Set<SkillCondition> {
  const conditions = new Set<SkillCondition>();
  const spaceEntities = (options.space?.components ?? 0) + (options.space?.tokens ?? 0);
  if (options.tokensInline || options.tokenMapInline || (options.space?.tokens ?? 0) > 0) conditions.add('tokens');
  if (spaceEntities > 0) conditions.add('space');
  return conditions;
}

export function selectSkillSections(skillContent: string, options: PromptOptions): string {
  const conditions = options.skill === 'components' ? skillConditions(options) : null;
  return skillContent.replace(SECTION, (_block, condition: SkillCondition, body: string) =>
    !conditions || conditions.has(condition) ? body : '',
  );
}
