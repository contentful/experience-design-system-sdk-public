import { createHash, type BinaryLike, type Encoding } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Project } from 'ts-morph';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureNativeSource } from '../../../../../src/steps/extraction/src/candidates/native-source.js';
import { collectInputOutput } from '../../../../../src/steps/extraction/src/component-facts/collect-input-output.js';
import { SourceObservationReader } from '../../../../../src/steps/extraction/src/component-facts/source-observation-reader.js';
import { DEFAULT_COMPONENT_OBSERVATION_LIMITS } from '../../../../../src/steps/extraction/src/component-facts/collect-component-source-observations.js';
import type { ComponentSourceObservationCollection } from '../../../../../src/steps/extraction/src/types/component-source-observations.js';

const hashInputs = vi.hoisted(() => [] as unknown[]);
vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>();
  return {
    ...crypto,
    createHash: (...args: Parameters<typeof crypto.createHash>) => {
      const hash = crypto.createHash(...args);
      const update = hash.update.bind(hash);
      hash.update = (data: BinaryLike, encoding?: Encoding) => {
        hashInputs.push(data);
        return typeof data === 'string' && encoding !== undefined ? update(data, encoding) : update(data);
      };
      return hash;
    },
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  hashInputs.length = 0;
});

function fixture(text: string) {
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { strict: true, noLib: true } });
  const source = project.createSourceFile('/example/Panel.tsx', text);
  return { project, source };
}

function inputOutput(text: string, maxObservations = 1024, signal?: AbortSignal) {
  const { project, source } = fixture(text);
  const collection: ComponentSourceObservationCollection = {
    schemaVersion: 1,
    componentDeclarationId: '',
    selectedSourcePaths: [],
    repositoryRoot: null,
    observations: [],
    coverage: 'complete-within-declared-bound',
    limits: { ...DEFAULT_COMPONENT_OBSERVATION_LIMITS, maxObservations },
    used: {
      maxNodes: 0,
      maxDepth: 0,
      maxReferences: 0,
      maxDeclarations: 0,
      maxSignatures: 0,
      maxObservations: 0,
      maxManifestReads: 0,
    },
    omissions: [],
  };
  return collectInputOutput(
    source.getFunctionOrThrow('Panel').compilerNode,
    new SourceObservationReader(
      project.getTypeChecker().compilerObject,
      project.getProgram().compilerObject,
      collection,
    ),
    signal,
  );
}

function record(name: string, value: unknown) {
  const directory = process.env['SOURCE_OPERATION_PARITY_DIR'];
  if (directory) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${name}.json`), JSON.stringify(value, null, 2));
  }
}

describe('native source snapshot reuse', () => {
  it('hashes each immutable source file once and reads each declaration range once per capture', () => {
    const { source } = fixture(
      'type Data = { label: string; count: number; mode: "a" | "b"; pair: [string, number] };',
    );
    const declaration = source.getTypeAliasOrThrow('Data');
    const type = declaration.getType();
    const text = source.getFullText();
    const expectedHash = createHash('sha256').update(text).digest('hex');
    hashInputs.length = 0;
    const startLine = vi.spyOn(declaration, 'getStartLineNumber');
    const result = captureNativeSource(type, declaration, true, ['data']);
    record('native', result);
    expect(result.graph.nodes.length).toBeGreaterThan(5);
    expect(
      result.graph.nodes.flatMap((node) => node.declarations).every((location) => location.textHash === expectedHash),
    ).toBe(true);
    expect(hashInputs.filter((input) => input === text)).toHaveLength(1);
    expect(startLine).toHaveBeenCalledTimes(1);
    const field = result.graph.nodes[0]!.fields![0]!;
    const child = result.graph.nodes.find((node) => node.id === field.nodeId)!;
    expect(field.declarations![0]).toEqual(child.declarations[0]);
    expect(field.declarations![0]).not.toBe(child.declarations[0]);
  });

  it('keeps source identity separate for imported declarations in the same capture', () => {
    const { project, source } = fixture('type Props = { data: import("./Data").Data };');
    const imported = project.createSourceFile(
      '/example/Data.ts',
      'export type Data = { label: string; count: number };',
    );
    const declaration = source.getTypeAliasOrThrow('Props');
    const type = declaration.getType();
    hashInputs.length = 0;
    const result = captureNativeSource(type, declaration, true, ['props']);
    const files = new Set(
      result.graph.nodes.flatMap((node) => node.declarations.map((location) => location.canonicalPath)),
    );
    expect(files).toEqual(new Set(['/example/Panel.tsx', '/example/Data.ts']));
    record('native-imported', result);
    for (const text of [source.getFullText(), imported.getFullText()])
      expect(hashInputs.filter((input) => input === text)).toHaveLength(1);
  });

  it('refreshes hashes, ranges and graph identities after a source mutation and on new calls', () => {
    const { source } = fixture('type Data = { label: string };');
    const first = source.getTypeAliasOrThrow('Data');
    const before = captureNativeSource(first.getType(), first, true, ['data']);
    const same = captureNativeSource(first.getType(), first, true, ['data']);
    expect(same).toEqual(before);
    source.replaceWithText('\n\ntype Data = { label: number; count: boolean };');
    const second = source.getTypeAliasOrThrow('Data');
    const after = captureNativeSource(second.getType(), second, true, ['data']);
    expect(after.graph.rootId).not.toBe(before.graph.rootId);
    expect(after.graph.nodes[0]!.declarations[0]).toMatchObject({
      startLine: 3,
      textHash: createHash('sha256').update(source.getFullText()).digest('hex'),
    });
    expect(after.graph.nodes.some((node) => node.kind === 'number')).toBe(true);
    record('native-mutation', { before, same, after });
  });

  it('preserves recursive graphs, nullable declarations and bounded incomplete outputs', () => {
    const { source } = fixture(
      'type Link = { next?: Link | null; data: { value: string | number }; callback: () => void };',
    );
    const declaration = source.getTypeAliasOrThrow('Link');
    const result = captureNativeSource(declaration.getType(), declaration, false, ['link']);
    expect(result.graph.nodes.some((node) => node.kind === 'reference')).toBe(true);
    expect(result.graph.nodes.some((node) => node.kind === 'function' && node.coverage === 'partial')).toBe(true);
    record('native-recursive', result);
  });
});

describe('input/output witness key reuse', () => {
  it('keeps exact duplicate witnesses once and checks bounds before duplicate admission', () => {
    const location = SourceObservationReader.prototype.location;
    vi.spyOn(SourceObservationReader.prototype, 'location').mockImplementation(function (
      this: SourceObservationReader,
      node,
    ) {
      return { ...location.call(this, node), startLine: 1, endLine: 1, startOffset: 0, endOffset: 0 };
    });
    const text = 'type Props = { label: string }; function Panel(props: Props) { return [props.label, props.label]; }';
    const complete = inputOutput(text);
    expect(complete.witnesses).toHaveLength(1);
    expect(complete.coverage).toBe('complete-within-declared-bound');
    const bounded = inputOutput(text, 1);
    expect(bounded.witnesses).toHaveLength(1);
    expect(bounded.omissions.some((omission) => omission.reason === 'output-witness-bound')).toBe(true);
    record('witness-duplicates', { complete, bounded });
  });

  it('propagates witness serialization errors unchanged', () => {
    const stringify = JSON.stringify;
    vi.spyOn(JSON, 'stringify').mockImplementation((value, ...args) => {
      if (value && typeof value === 'object' && 'inputName' in value && 'id' in value)
        throw new TypeError('witness serialization failed');
      return stringify(value, ...args);
    });
    expect(() =>
      inputOutput('type Props = { label: string }; function Panel(props: Props) { return props.label; }'),
    ).toThrow('witness serialization failed');
  });

  it('serializes a unique witness once instead of rescanning prior witnesses', () => {
    const names = Array.from({ length: 20 }, (_, index) => `value${index}`);
    const text = `type Props = { ${names.map((name) => `${name}: string`).join(';')} }; function Panel(props: Props) { return [${names.map((name) => `props.${name}`).join(',')}]; }`;
    const stringify = JSON.stringify;
    let witnessSerializations = 0;
    vi.spyOn(JSON, 'stringify').mockImplementation((value, ...args) => {
      if (value && typeof value === 'object' && 'inputName' in value && 'id' in value && value.id === '')
        witnessSerializations++;
      return stringify(value, ...args);
    });
    const result = inputOutput(text);
    record('witnesses', result);
    expect(result.witnesses).toHaveLength(names.length);
    expect(result.witnesses.map((witness) => witness.inputName)).toEqual(names);
    expect(result.used.witnesses).toBe(names.length);
    expect(witnessSerializations).toBe(names.length);
  });

  it('preserves duplicate elimination, witness order, limits and cancelled output', () => {
    const text =
      'type Props = { label: string; other: string }; function read(value: string) { return value; } function Panel(props: Props) { const value = read(props.label); return [value, value, props.other]; }';
    const complete = inputOutput(text);
    const keys = complete.witnesses.map((witness) => JSON.stringify({ ...witness, id: '' }));
    expect(new Set(keys).size).toBe(keys.length);
    expect(complete.witnesses.every((witness, index) => witness.id.endsWith(`:output:${index}`))).toBe(true);
    const bounded = inputOutput(text, 1);
    expect(bounded.witnesses).toHaveLength(1);
    expect(bounded.coverage).toBe('partial');
    expect(bounded.omissions.some((omission) => omission.reason === 'output-witness-bound')).toBe(true);
    const cancelled = inputOutput(text, 1024, AbortSignal.abort());
    expect(cancelled.witnesses).toEqual([]);
    expect(cancelled.omissions.some((omission) => omission.reason === 'collection-cancelled')).toBe(true);
    const empty = inputOutput('function Panel() { return "constant"; }');
    expect(empty.witnesses).toEqual([]);
    expect(inputOutput(text)).toEqual(complete);
    record('witness-boundaries', { complete, bounded, cancelled, empty });
  });
});
