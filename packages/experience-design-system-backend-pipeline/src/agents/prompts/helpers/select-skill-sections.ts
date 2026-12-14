import type { PromptOptions } from '../../types/prompts.js';

type SkillCondition = 'complex-types' | 'nested-objects' | 'slots' | 'tokens' | 'space';

const SECTION = /<!-- when: ([a-z-]+) -->\n([\s\S]*?)<!-- end when -->\n?/g;
const SIMPLE_TYPE = /^(string|number|boolean|'[^']*'|"[^"]*"|-?\d+(\.\d+)?|true|false|null|undefined)$/;
const TOKEN_USE = /\btokens\.|var\(--/;

interface RawProp {
  type?: unknown;
  tokenReference?: unknown;
}

function readComponents(rawComponentsInline: string | undefined): Array<{ props: RawProp[]; slots: unknown[] }> | null {
  if (!rawComponentsInline) return [];
  try {
    const parsed: unknown = JSON.parse(rawComponentsInline);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.map((entry) => ({
      props: Array.isArray(entry?.props) ? entry.props : [],
      slots: Array.isArray(entry?.slots) ? entry.slots : [],
    }));
  } catch {
    return null;
  }
}

const isSimpleType = (type: unknown): boolean =>
  typeof type === 'string' && type.split('|').every((member) => SIMPLE_TYPE.test(member.trim()));

function spaceTokenCount(index: string | undefined): number {
  if (!index) return 0;
  try {
    const count = (JSON.parse(index) as { tokens?: { count?: unknown } }).tokens?.count;
    return typeof count === 'number' ? count : 0;
  } catch {
    return 0;
  }
}

function skillConditions(options: PromptOptions): Set<SkillCondition> | null {
  const components = readComponents(options.rawComponentsInline);
  if (!components) return null;
  const props = components.flatMap((component) => component.props);
  const sources = (options.componentSourceRefs ?? []).flatMap((ref) => [
    ref.content ?? '',
    ...(ref.siblingFiles ?? []).map((file) => file.content),
  ]);
  const conditions = new Set<SkillCondition>();
  if (props.some((prop) => !isSimpleType(prop.type))) conditions.add('complex-types');
  if (props.some((prop) => typeof prop.type === 'string' && prop.type.includes('{'))) conditions.add('nested-objects');
  if (components.some((component) => component.slots.length > 0)) conditions.add('slots');
  if (
    options.tokensInline ||
    options.tokenMapInline ||
    options.existingTokensInline ||
    spaceTokenCount(options.spaceInventoryIndexInline) > 0 ||
    props.some((prop) => typeof prop.tokenReference === 'string' && prop.tokenReference) ||
    sources.some((source) => TOKEN_USE.test(source))
  )
    conditions.add('tokens');
  if (options.existingComponentsInline || options.existingTokensInline || options.spaceInventoryIndexInline)
    conditions.add('space');
  return conditions;
}

export function selectSkillSections(skillContent: string, options: PromptOptions): string {
  const conditions = options.skill === 'components' ? skillConditions(options) : null;
  return skillContent.replace(SECTION, (_block, condition: SkillCondition, body: string) =>
    !conditions || conditions.has(condition) ? body : '',
  );
}
