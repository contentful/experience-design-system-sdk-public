export const CONTENT_NAME_EXCEPTIONS = new Set([
  'label',
  'title',
  'description',
  'text',
  'caption',
  'message',
  'placeholder',
  'tooltip',
  'heading',
  'subheading',
  'body',
  'summary',
  'excerpt',
]);

const REACT_NODE_EXACT_PATTERNS = ['ReactNode', 'React.ReactNode', 'ReactElement', 'React.ReactElement', 'JSX.Element'];

function normalizeReactNodeType(typeText: string): string {
  return typeText
    .replace(/\s+/g, ' ')
    .trim()
    .split('|')
    .map((part) => part.trim())
    .filter((part) => part !== 'null' && part !== 'undefined')
    .join(' | ');
}

export function isReactNodeType(typeText: string): boolean {
  const stripped = normalizeReactNodeType(typeText);

  if (REACT_NODE_EXACT_PATTERNS.includes(stripped)) {
    return true;
  }

  if (isArrayReactNodeType(typeText)) {
    return true;
  }

  return false;
}

export function isArrayReactNodeType(typeText: string): boolean {
  const stripped = normalizeReactNodeType(typeText);

  for (const pattern of REACT_NODE_EXACT_PATTERNS) {
    if (stripped === `${pattern}[]`) {
      return true;
    }
  }

  for (const pattern of REACT_NODE_EXACT_PATTERNS) {
    if (stripped === `Array<${pattern}>`) {
      return true;
    }
  }

  return false;
}

export function shouldBeSlot(propName: string, typeText: string): boolean {
  if (!isReactNodeType(typeText)) {
    return false;
  }

  if (isArrayReactNodeType(typeText)) {
    return true;
  }

  if (CONTENT_NAME_EXCEPTIONS.has(propName)) {
    return false;
  }

  return true;
}
