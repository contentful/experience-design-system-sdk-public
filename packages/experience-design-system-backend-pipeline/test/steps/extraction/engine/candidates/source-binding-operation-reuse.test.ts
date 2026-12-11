import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindCompilerReadsToCapture,
  bindSourceCandidatesToCapture,
  bindSourceClosureToCapture,
  canonicalSourceFactPath,
} from '../../../../../src/steps/extraction/src/candidates/bind-source-candidates.js';
import type { SourceFactLocation } from '../../../../../src/steps/extraction/src/candidates/types.js';
import type { RawComponentDefinition } from '../../../../../src/steps/extraction/src/types/component.js';
import type { SourceClosureEvidence } from '../../../../../src/steps/extraction/source-closure/source-evidence.js';

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});
function location(canonicalPath: string, textHash: string | null = 'exact'): SourceFactLocation {
  return {
    fileId: null,
    canonicalPath,
    textHash,
    startLine: 1,
    endLine: 1,
    startOffset: 0,
    endOffset: 4,
    binding: 'unverified',
  };
}
function closure(loc: SourceFactLocation): SourceClosureEvidence {
  return {
    schemaVersion: 1,
    semantics: 'lexical-source',
    captureBinding: null,
    rootId: 'root',
    status: 'available',
    reason: null,
    coverage: 'complete-within-declared-bound',
    binding: 'unverified',
    nodes: [{ id: 'root', location: loc, observationIds: [], edges: [], ends: [] }],
    groups: [],
    summaries: [],
    reads: [],
    omissions: [{ reason: 'example', location: loc, count: 1 }],
    maxIterations: 64,
  };
}
function component(loc: SourceFactLocation): RawComponentDefinition {
  return {
    name: 'Panel',
    source: loc.canonicalPath!,
    framework: 'react',
    props: [],
    slots: [],
    componentFacts: {
      schemaVersion: 1,
      members: Array.from({ length: 40 }, (_, index) => ({
        name: `Item${index}`,
        certainty: 'certain',
        location: loc,
      })),
      sourceClosure: closure(loc),
    },
  };
}
function directory() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'source-binding-reuse-')));
  directories.push(root);
  return root;
}
function record(name: string, value: unknown) {
  const directory = process.env['SOURCE_OPERATION_PARITY_DIR'];
  if (directory) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${name}.json`), JSON.stringify(value, null, 2));
  }
}

describe('canonical source binding operation reuse', () => {
  it('resolves a repeated path once across component locations and nested closures', () => {
    const root = directory();
    const file = join(root, 'Panel.tsx');
    writeFileSync(file, 'text');
    const native = vi.spyOn(realpathSync, 'native');
    const input = [component(location(file)), component(location(file))];
    const result = bindSourceCandidatesToCapture(input, [{ canonicalPath: file, textHash: 'exact' }]);
    expect(
      result.every((item) => item.componentFacts!.members!.every((member) => member.location!.binding === 'verified')),
    ).toBe(true);
    expect(result.every((item) => item.componentFacts!.sourceClosure!.binding === 'verified')).toBe(true);
    expect(native).toHaveBeenCalledTimes(1);
    expect(input[0]!.componentFacts!.members![0]!.location!.binding).toBe('unverified');
  });

  it('refreshes symlink resolution between binding operations and preserves missing suffixes', () => {
    const root = directory();
    const first = join(root, 'first');
    const second = join(root, 'second');
    mkdirSync(first);
    mkdirSync(second);
    const alias = join(root, 'alias');
    symlinkSync(first, alias);
    const path = join(alias, 'missing', 'Panel.tsx');
    const captured = [{ canonicalPath: join(first, 'missing', 'Panel.tsx'), textHash: 'exact' }];
    expect(
      bindSourceCandidatesToCapture([component(location(path))], captured)[0]!.componentFacts!.sourceClosure!.binding,
    ).toBe('verified');
    unlinkSync(alias);
    symlinkSync(second, alias);
    expect(
      bindSourceCandidatesToCapture([component(location(path))], captured)[0]!.componentFacts!.sourceClosure!.binding,
    ).toBe('unavailable');
    expect(canonicalSourceFactPath(path)).toBe(join(second, 'missing', 'Panel.tsx'));
  });

  it.each([
    { locationHash: 'exact', capturedHash: 'exact', expected: 'verified' },
    { locationHash: 'changed', capturedHash: 'exact', expected: 'changed' },
    { locationHash: 'exact', capturedHash: null, expected: 'unverified' },
    { locationHash: null, capturedHash: 'exact', expected: 'unavailable' },
  ])('preserves $expected bindings and filesystem failure fallback', ({ locationHash, capturedHash, expected }) => {
    const loc = location('/example/missing/Panel.tsx', locationHash);
    vi.spyOn(realpathSync, 'native').mockImplementation(() => {
      throw new Error('filesystem unavailable');
    });
    const files = [{ canonicalPath: loc.canonicalPath!, textHash: capturedHash }];
    const candidates = bindSourceCandidatesToCapture([component(loc)], files);
    const boundClosure = bindSourceClosureToCapture(closure(loc), files);
    expect(candidates[0]!.componentFacts!.members![0]!.location!.binding).toBe(expected);
    expect(boundClosure.nodes[0]!.location.binding).toBe(expected);
    record(`binding-${expected}`, { candidates, boundClosure });
  });

  it('resolves repeated compiler reads once and refreshes on later calls', () => {
    const path = '/example/Panel.tsx';
    const native = vi.spyOn(realpathSync, 'native').mockImplementation((value) => String(value));
    const diagnostics = {
      schemaVersion: 1 as const,
      projects: [],
      modules: [],
      references: [],
      used: {},
      coverage: 'complete-within-declared-bound' as const,
      limits: {},
      reads: Array.from({ length: 20 }, () => ({
        path,
        kind: 'compiler' as const,
        outcome: 'read' as const,
        textHash: 'exact',
        byteLength: 4,
        reason: null,
      })),
    };
    const files = [{ canonicalPath: path, textHash: 'exact' }];
    const result = bindCompilerReadsToCapture(diagnostics, files);
    record('binding-reads', result);
    expect(result!.reads!.every((read) => read.binding === 'verified')).toBe(true);
    expect(native).toHaveBeenCalledTimes(1);
    bindCompilerReadsToCapture(diagnostics, files);
    expect(native).toHaveBeenCalledTimes(2);
    expect(bindCompilerReadsToCapture(undefined, files)).toBeUndefined();
  });
});
