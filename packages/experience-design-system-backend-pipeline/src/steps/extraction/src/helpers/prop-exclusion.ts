import type { RawPropDefinition } from '../types/component.js';

const DOM_PASS_THROUGH_PROPS = new Set([
  // Bare HTML / framework styling pass-through
  'className',
  'class',
  'classes',
  'classNames',
  'rootClassName',
  'prefixCls',
  'style',
  'styles',
  // Bare HTML attributes
  'id',
  'role',
  'tabIndex',
  'tabindex',
  'htmlFor',
  'for',
  'slot',
  'is',
  'lang',
  'dir',
  'hidden',
  'draggable',
  'spellCheck',
  'spellcheck',
  'contentEditable',
  'contenteditable',
  'inputMode',
  'inputmode',
  'autoComplete',
  'autocomplete',
  'autoFocus',
  'autofocus',
  'translate',
  'part',
  'exportparts',
  'aria',
  // Framework theming / pass-through escape hatches — dev-facing, never marketer-configurable
  'dt',
  'pt',
  'ptOptions',
  'unstyled',
  'sx',
  // Polymorphic component props — change rendered HTML/component, not marketer-visible behavior
  'as',
  'element',
  'component',
  // QA / vendor test attributes
  'dataQa',
  'data-qa',
  // Vue v-model internals — framework wiring, never marketer-configurable
  'modelValue',
  'modelModifiers',
]);

function isDomPassThroughProp(name: string): boolean {
  if (DOM_PASS_THROUGH_PROPS.has(name)) return true;
  // aria-label, aria-hidden, ariaLabel, ariaHidden — both kebab and camel forms
  if (/^aria[-A-Z]/.test(name)) return true;
  return name.startsWith('data-');
}

export function isExcludedProp(prop: Pick<RawPropDefinition, 'name' | 'type' | 'domAttribute'>): boolean {
  const { name, type } = prop;

  // Rule 1: Event handlers
  if (/^on[A-Z]/.test(name) || type.includes('=> void') || type.includes('EventHandler')) {
    return true;
  }

  // Rule 2: Refs
  if (name === 'ref' || name === 'innerRef' || type.includes('Ref<') || type.includes('RefObject<')) {
    return true;
  }

  // Rule 3: Test IDs
  if (name === 'testId' || name === 'data-testid' || name === 'dataTestId') {
    return true;
  }

  // Rule 4: Key prop
  if (name === 'key') {
    return true;
  }

  // Rule 5: Dispatch/setter
  if (type.includes('Dispatch<') || type.includes('SetStateAction')) {
    return true;
  }

  // Rule 6: DOM / a11y / framework pass-through props
  if (isDomPassThroughProp(name)) {
    return true;
  }

  // `name` is overloaded: form controls forward it to the DOM, while icons,
  // flags, and animations often use it as an authorable semantic selector.
  // Exclude only when the extractor retained concrete DOM provenance.
  if (name === 'name' && prop.domAttribute) {
    return true;
  }

  return false;
}

const HANDLER_TYPE_PATTERN = /=>|EventHandler|Dispatch<|SetStateAction/;
const REF_TYPE_PATTERN = /Ref<|RefObject<|MutableRefObject/;

/** Returns true when the prop is an event-handler function or a React ref — not something a content editor configures. */
export function isHandlerOrRefProp(prop: RawPropDefinition): boolean {
  if (HANDLER_TYPE_PATTERN.test(prop.type)) return true;
  if (REF_TYPE_PATTERN.test(prop.type)) return true;
  if (/^on[A-Z]/.test(prop.name) || /^set[A-Z]/.test(prop.name)) return true;
  if (prop.name === 'ref' || prop.name === 'innerRef') return true;
  return false;
}
