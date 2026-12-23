import type { Skill } from '../types/prompts.js';

export const SKILL_FILES: Record<Skill, string> = {
  components: 'generate-components.md',
  tokens: 'generate-tokens.md',
  select: 'select-components.md',
  'map-tokens': 'map-tokens.md',
  'debate-select': 'debate-select.md',
  'explore-components': 'components.md',
  'explore-inventory': 'full-inventory.md',
  'model-component': 'model-component.md',
  tier: 'tier.md',
  verify: 'verify.md',
  check: 'check.md',
  questions: 'questions.md',
  cluster: 'cluster.md',
  debate: 'debate.md',
  judge: 'judge.md',
};
