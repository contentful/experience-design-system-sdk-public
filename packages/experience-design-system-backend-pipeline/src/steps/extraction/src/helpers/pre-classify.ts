import type { RawPropDefinition, RawComponentDefinition } from '../types/component.js';

export interface PreClassification {
  category: 'content' | 'design' | 'state';
  cdfTypeHint?: 'string' | 'enum' | 'richtext' | 'boolean';
}

function isStringLiteralUnion(type: string): boolean {
  return type.includes('|') && type.includes("'");
}

function isSimpleType(type: string): boolean {
  const t = type.trim();
  if (t === 'string' || t === 'boolean' || t === 'number') return true;
  return isStringLiteralUnion(t);
}

function isBooleanType(type: string): boolean {
  return type.trim() === 'boolean';
}

function isStringType(type: string): boolean {
  return type.trim() === 'string';
}

function isNumberType(type: string): boolean {
  return type.trim() === 'number';
}

function isComplexType(type: string): boolean {
  return !isSimpleType(type);
}

/**
 * Deterministic pre-classification rule engine.
 * Applies rules in priority order and returns on the first match.
 */
export function preClassifyProp(prop: RawPropDefinition): PreClassification | undefined {
  const { name, type } = prop;

  // Rule 7: String literal union
  if (isStringLiteralUnion(type)) {
    return { category: 'design', cdfTypeHint: 'enum' };
  }

  // Rule 8: Design name patterns (only for simple types)
  if (!isComplexType(type)) {
    const designNameStart = /^(variant|size|spacing|gap|color|bg|theme|align|layout|orientation|position)/i;
    const designNameEnd = /(Color|Size|Variant|Style)$/;
    if (designNameStart.test(name) || designNameEnd.test(name)) {
      return { category: 'design', cdfTypeHint: 'string' };
    }
  }

  // Rule 10: Boolean + state names (checked before rule 9 since state names
  // like "disabled" would otherwise match the visual toggle prefix "disable")
  if (isBooleanType(type)) {
    const stateNames = ['disabled', 'loading', 'expanded', 'isOpen', 'selected', 'checked', 'active', 'preview'];
    if (stateNames.includes(name)) {
      return { category: 'state', cdfTypeHint: 'boolean' };
    }
  }

  // Rule 9: Boolean + visual toggle name
  if (isBooleanType(type)) {
    const visualToggle = /^(hide|show|enable|disable|vertical|horizontal|reverse|bold|italic|imageOn|with)/i;
    if (visualToggle.test(name)) {
      return { category: 'design', cdfTypeHint: 'boolean' };
    }
  }

  // Rule 11: State identifiers
  if (name === 'componentId' || name === 'sectionKey' || name === 'locale' || name === 'variantIndex') {
    return { category: 'state', cdfTypeHint: 'string' };
  }

  // Rule 12: URL patterns (string type only)
  if (isStringType(type)) {
    const urlNameStart = /^(href|url|link|src)/i;
    const urlNameEnd = /(Url|Href|Link|Src)$/;
    if (urlNameStart.test(name) || urlNameEnd.test(name)) {
      return { category: 'content', cdfTypeHint: 'string' };
    }
  }

  // Rule 13: Text patterns (string type only)
  if (isStringType(type)) {
    const textNameStart =
      /^(label|title|text|description|caption|heading|subheading|body|alt|name|placeholder|summary)/i;
    const textNameEnd = /(Text|Label|Title|Name)$/;
    if (textNameStart.test(name) || textNameEnd.test(name)) {
      return { category: 'content', cdfTypeHint: 'string' };
    }
  }

  // Rule 14: Remaining strings
  if (isStringType(type)) {
    return { category: 'content', cdfTypeHint: 'string' };
  }

  // Rule 15: Remaining booleans
  if (isBooleanType(type)) {
    return { category: 'design', cdfTypeHint: 'boolean' };
  }

  // Rule 16: Remaining numbers
  if (isNumberType(type)) {
    return { category: 'design', cdfTypeHint: 'string' };
  }

  // Rule 17: Complex/object/function/array types — no hint
  return undefined;
}

/**
 * Applies pre-classification to all props in a component definition.
 * - Leaves existing category values unchanged
 * - Sets category for content/design/state matches
 */
export function preClassifyComponent(component: RawComponentDefinition): RawComponentDefinition {
  const props = component.props.map((prop) => {
    const { domAttribute: _domAttribute, ...authorableProp } = prop;
    if (prop.category) return authorableProp;
    const result = preClassifyProp(prop);
    return result ? { ...authorableProp, category: result.category } : authorableProp;
  });

  return { ...component, props };
}
