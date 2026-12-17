import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectSourceCallSiteEvidence } from '../../../src/steps/composition/src/helpers/edges/source-call-site-evidence.js';
import { extractReactComponents } from '../../../src/steps/extraction/src/framework-adapters/react/extractor.js';

let projectRoot: string | undefined;
afterEach(async () => {
  if (projectRoot) await rm(projectRoot, { recursive: true, force: true });
});

async function collect(sources: Record<string, string>) {
  projectRoot = await realpath(await mkdtemp(join(tmpdir(), 'call-site-rejections-')));
  const paths = Object.keys(sources).map((name) => join(projectRoot!, name));
  await Promise.all(paths.map((path, index) => writeFile(path, Object.values(sources)[index]!)));
  const { components } = await extractReactComponents(paths, undefined, { projectRoot });
  const files = await Promise.all(paths.map(async (path) => ({ path, content: await readFile(path, 'utf8') })));
  return collectSourceCallSiteEvidence(files, components);
}

describe('source call-site rejections', () => {
  it('categorizes unresolved targets and keeps the compiler reasons', async () => {
    const result = await collect({
      'ext.d.ts': [
        'export declare const External: (props: { a?: string }) => null;',
        'export declare function createIcon(path: string): (props: { size?: number }) => null;',
      ].join('\n'),
      'icons.tsx': "import { createIcon } from './ext';\nexport const Arrow = createIcon('m0');",
      'Card.tsx': [
        "import { External } from './ext';",
        "import { Arrow } from './icons';",
        'export function Card({ components, tagName }: { components?: { Link?: any }; tagName: "p" | "span" }) {',
        "  const Link = components?.Link ?? 'a';",
        '  const Tag = tagName;',
        '  return <div><External /><Arrow /><Link /><Tag /></div>;',
        '}',
      ].join('\n'),
    });
    expect(result.rejected.map(({ candidate, reason }) => [candidate, reason])).toEqual([
      ['External', 'external-module'],
      ['Arrow', 'factory-no-body'],
      ['Link', 'injected-or-dynamic'],
      ['Tag', 'polymorphic-local'],
    ]);
    expect(
      result.rejected.every(({ compilerReasons }) => compilerReasons?.includes('target-unsupported-or-no-body')),
    ).toBe(true);
  });

  it('drops a rejection whose location is accepted through another component index', async () => {
    const result = await collect({
      'Panel.tsx':
        "import { forwardRef } from 'react';\nexport const Panel = forwardRef<HTMLDivElement, { id: string }>(function Panel(props, ref) { return <div ref={ref} />; });",
      'Bar.tsx': 'import { Panel } from \'./Panel\';\nexport function Bar() { return <Panel id="a" />; }',
    });
    expect(result.accepted.map(({ parent, child }) => [parent, child])).toEqual([['Bar', 'Panel']]);
    expect(result.rejected).toEqual([]);
  });
});
