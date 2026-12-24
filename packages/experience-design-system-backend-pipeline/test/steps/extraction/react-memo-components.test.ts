import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { extractReactComponents } from '../../../src/steps/extraction/src/framework-adapters/react/extractor.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

async function extract(files: Record<string, string>) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'memo-components-')));
  roots.push(root);
  const paths = Object.entries(files).map(([name, text]) => {
    writeFileSync(join(root, name), text);
    return join(root, name);
  });
  const { components } = await extractReactComponents(paths, undefined, { projectRoot: root });
  return components.map((component) => ({
    name: component.name,
    file: component.source.slice(root.length + 1),
    props: component.props.map((prop) => prop.name).sort(),
    slots: component.slots.map((slot) => slot.name),
  }));
}

it('extracts components wrapped in memo from the function they wrap', async () => {
  const components = await extract({
    'Inline.tsx': `import { memo } from 'react';
export const Inline = memo(function Inline({ tone }: { tone: string }) { return <i title={tone} />; });`,
    'Framed.tsx': `import React, { forwardRef, type ReactNode } from 'react';
export const Framed = React.memo(
  forwardRef<HTMLDivElement, { label: string; children?: ReactNode }>(function Framed({ label, children }, ref) {
    return <div ref={ref} title={label}>{children}</div>;
  }),
);`,
    'Badge.tsx': `import { memo } from 'react';
function Badge({ text }: { text: string }) { return <span>{text}</span>; }
export default memo(Badge);`,
  });
  expect(components.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { name: 'Badge', file: 'Badge.tsx', props: ['text'], slots: [] },
    { name: 'Framed', file: 'Framed.tsx', props: ['label'], slots: ['children'] },
    { name: 'Inline', file: 'Inline.tsx', props: ['tone'], slots: [] },
  ]);
}, 60_000);

it('does not extract a second component when memo wraps an imported one', async () => {
  const components = await extract({
    'Button.tsx': `export function Button({ label }: { label: string }) { return <button>{label}</button>; }`,
    'Fast.tsx': `import { memo } from 'react';
import { Button } from './Button';
export const FastButton = memo(Button);
export default memo(Button);`,
  });
  expect(components.map((component) => `${component.name}@${component.file}`)).toEqual(['Button@Button.tsx']);
}, 60_000);
