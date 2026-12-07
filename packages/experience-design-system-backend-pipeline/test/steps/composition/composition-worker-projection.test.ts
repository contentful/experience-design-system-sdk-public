import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveComposition } from '../../../src/orchestrators/run-extract-and-compose-session/helpers/resolve-composition.js';
import { readCompositionFiles } from '../../../src/orchestrators/run-extract-and-compose-session/helpers/read-composition-files.js';
import { runSourceAnalysis } from '../../../src/source-analysis/run.js';
import type { SourceAnalysisTasks } from '../../../src/source-analysis/types.js';
import { collectSourceCallSiteEvidence } from '../../../src/steps/composition/src/helpers/edges/source-call-site-evidence.js';
import { collectManifestDocEdges } from '../../../src/steps/composition/src/helpers/edges/manifest-doc-evidence.js';
import { resolveMapping } from '../../../src/steps/composition/src/helpers/edges/resolve-mapping.js';
import type { RawComponentDefinition } from '../../../src/steps/extraction/src/types/component.js';
import type { SourceReferenceIndex } from '../../../src/steps/extraction/src/types/source-references.js';
import { deriveComponentId } from '../../../src/persistence/src/session/helpers/components/derive-component-id.js';
import { captureSourceEvidence } from '../../../src/steps/extraction/source-evidence/capture.js';
import { extractReactComponents } from '../../../src/steps/extraction/src/framework-adapters/react/extractor.js';
import { SourceCapture } from '../../../src/steps/extraction/source-evidence/types.js';

vi.mock('../../../src/source-analysis/run.js', async () => {
  const { collectSourceCallSiteEvidence } =
    await import('../../../src/steps/composition/src/helpers/edges/source-call-site-evidence.js');
  const { collectManifestDocEdges } =
    await import('../../../src/steps/composition/src/helpers/edges/manifest-doc-evidence.js');
  return {
    runSourceAnalysis: vi.fn(
      async (
        _kind: string,
        input: SourceAnalysisTasks['composition']['input'],
        options?: { onActivity?: (activity: string) => void },
      ) => {
        options?.onActivity?.('Reading declared relationships from manifests and documentation…');
        return {
          extraEdges: collectManifestDocEdges(
            input.files,
            input.components,
            new Set(input.components.map(({ name }) => name)),
          ),
          sourceCallSites: collectSourceCallSiteEvidence(input.files, input.components),
        };
      },
    ),
  };
});

describe('composition worker evidence projection', () => {
  let projectRoot: string;
  let sourceFiles: string[];
  let baselineComponents: RawComponentDefinition[];
  let baselineCapture: SourceCapture;
  let components: RawComponentDefinition[];
  let sourceCapture: SourceCapture;

  beforeAll(async () => {
    projectRoot = await realpath(await mkdtemp(join(tmpdir(), 'composition-worker-')));
    const definitions = [
      {
        name: 'Button',
        content: 'export function Button({ label }: { label: string }) { return <button>{label}</button>; }',
      },
      {
        name: 'Card',
        content: [
          "import { Button as Action } from './Button';",
          'export function Card({ title }: { title: string }) {',
          '  const dormant = () => <Action label="Continue" />;',
          '  let Dynamic = Action; Dynamic = () => null;',
          '  return <div>{title}<Dynamic /><Ghost /></div>;',
          '}',
        ].join('\n'),
      },
    ];
    sourceFiles = definitions.map(({ name }) => join(projectRoot, name + '.tsx'));
    await Promise.all(definitions.map(({ content }, index) => writeFile(sourceFiles[index]!, content)));
    const extracted = await extractReactComponents(sourceFiles, undefined, { projectRoot });
    baselineComponents = extracted.components;
    baselineCapture = await captureSourceEvidence({
      projectRoot,
      filePaths: sourceFiles,
      compilerSources: extracted.compilerSources,
      inventory: extracted.sourceInventory,
      components: baselineComponents.map((component) => ({
        componentId: deriveComponentId(component.name, component.source),
        name: component.name,
        sourcePath: component.sourcePath ?? component.source,
      })),
    });
  });

  beforeEach(() => {
    components = structuredClone(baselineComponents);
    sourceCapture = structuredClone(baselineCapture);
    vi.mocked(runSourceAnalysis).mockClear();
  });

  afterAll(async () => {
    await rm(projectRoot, { recursive: true, force: true });
  });

  async function compareCompleteOutput() {
    const files = await readCompositionFiles(components, sourceFiles, sourceCapture);
    const expectedCallSites = collectSourceCallSiteEvidence(files, components);
    const expectedEdges = collectManifestDocEdges(files, components, new Set(components.map(({ name }) => name)));
    const expected = await resolveMapping({
      components,
      extraEdges: expectedEdges,
      sourceCallSiteEvidence: expectedCallSites.accepted,
      sourceCallSiteRejections: expectedCallSites.rejected,
      sourceCallSiteCoverage: expectedCallSites.coverage,
    });
    const before = structuredClone(components);
    const result = await resolveComposition({ components, sourceFiles, sourceCapture });
    expect(result.components).toEqual(expected.components);
    expect(result.sourceComposition).toEqual(expected.sourceComposition);
    expect(result.sourceCallSiteEvidence).toEqual(expected.sourceCallSiteEvidence);
    expect(result.sourceCallSiteRejections).toEqual(expected.sourceCallSiteRejections);
    expect(result.sourceCallSiteCoverage).toEqual(expected.sourceCallSiteCoverage);
    expect(result.conflicts).toEqual(expected.conflicts);
    expect(result.warnings).toEqual(expected.warnings.map((warning) => 'composition — ' + warning));
    expect(components).toEqual(before);
    const input = vi.mocked(runSourceAnalysis).mock.calls[0]![1] as SourceAnalysisTasks['composition']['input'];
    expect(input.files).toEqual(files);
    return { input, result };
  }

  it('sends only identities and complete shared reference indexes while retaining all output evidence', async () => {
    const { input, result } = await compareCompleteOutput();
    for (const [index, projected] of input.components.entries()) {
      const original = components[index]!;
      expect(Object.keys(projected).sort()).toEqual(['componentFacts', 'name', 'source', 'sourcePath']);
      expect(Object.keys(projected.componentFacts!)).toEqual(['sourceObservations']);
      expect(Object.keys(projected.componentFacts!.sourceObservations!)).toEqual(['referenceIndex']);
      expect(projected.componentFacts!.sourceObservations!.referenceIndex).toBe(
        original.componentFacts!.sourceObservations!.referenceIndex,
      );
      expect(projected.componentFacts!.sourceObservations!.referenceIndex).toEqual(
        original.componentFacts!.sourceObservations!.referenceIndex,
      );
    }
    expect(result.sourceCallSiteEvidence).toEqual(
      expect.arrayContaining([expect.objectContaining({ child: 'Button', execution: 'lexical-reference' })]),
    );
    expect(result.sourceCallSiteCoverage?.coverage).toBe('partial');
    expect(JSON.stringify(input).length).toBeLessThan(JSON.stringify({ files: input.files, components }).length);
  });

  it.each(['absent', 'invalid', 'unsupported', 'null'] as const)(
    'retains unknown caller coverage for an %s index',
    async (kind) => {
      for (const component of components) {
        if (kind === 'absent') delete component.componentFacts!.sourceObservations!.referenceIndex;
        else
          component.componentFacts!.sourceObservations!.referenceIndex = (kind === 'invalid'
            ? { schemaVersion: 1 }
            : { schemaVersion: 99 }) as unknown as SourceReferenceIndex;
      }
      const { result } = await compareCompleteOutput();
      expect(result.sourceCallSiteEvidence).toEqual([]);
      expect(result.sourceCallSiteCoverage?.components.every(({ outcome }) => outcome === 'unknown')).toBe(true);
    },
  );

  it('retains explicit caller gaps instead of inferring caller absence', async () => {
    const card = components.find(({ name }) => name === 'Card')!;
    const index = card.componentFacts!.sourceObservations!.referenceIndex!;
    index.coverage = 'partial';
    index.omissions.push({ reason: 'caller-source-unavailable', location: null, count: 1 });
    const { input, result } = await compareCompleteOutput();
    const projected = input.components.find(({ name }) => name === 'Card')!;
    expect(projected.componentFacts!.sourceObservations!.referenceIndex).toEqual(index);
    expect(result.sourceCallSiteCoverage?.components.find(({ name }) => name === 'Card')?.outcome).toBe('unknown');
  });

  it('keeps returned authoring fields and mutable sidecars detached from caller input', async () => {
    components[0]!.slots = [{ name: 'main', isDefault: true, allowedComponents: ['Card'] }];
    components[0]!.reviewReasons = ['source observation'];
    const before = structuredClone(components);
    const { result } = await compareCompleteOutput();
    const returned = result.components[0]!;
    returned.props[0]!.description = 'returned edit';
    returned.slots[0]!.allowedComponents!.push('Missing');
    returned.reviewReasons!.push('returned review edit');
    returned.sourceCandidates![0]!.facts!.sourceGraph!.nodes[0]!.typeText = 'changed returned type';
    returned.componentFacts!.sourceObservations!.referenceIndex!.files.pop();
    expect(components).toEqual(before);
    expect(returned.sourceCandidates).not.toBe(components[0]!.sourceCandidates);
    expect(returned.componentFacts).not.toBe(components[0]!.componentFacts);
  });

  it('keeps changed source binding and unbound rejections exact', async () => {
    const file = sourceCapture.files.find((file) => file.canonicalPath.endsWith('/Button.tsx'))!;
    if (file.captured.kind !== 'full') throw new Error('Expected full captured source');
    file.captured.text += '\n// changed captured bytes';
    const { result } = await compareCompleteOutput();
    expect(result.sourceCallSiteEvidence).toEqual([]);
    expect(result.sourceCallSiteRejections).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: 'unbound-component' })]),
    );
    expect(result.sourceCallSiteCoverage?.components.find(({ name }) => name === 'Button')?.outcome).toBe('unknown');
  });

  it('binds captured canonical paths without changing declared source aliases', async () => {
    for (const component of components) component.sourcePath = join(projectRoot, 'alias', component.name + '.tsx');
    const before = structuredClone(components);
    const result = await resolveComposition({ components, sourceFiles, sourceCapture });
    const input = vi.mocked(runSourceAnalysis).mock.calls[0]![1] as SourceAnalysisTasks['composition']['input'];
    expect(input.components.map(({ sourcePath }) => sourcePath)).toEqual(
      baselineComponents.map(({ sourcePath }) => sourcePath),
    );
    expect(result.sourceCallSiteEvidence).toEqual(
      expect.arrayContaining([expect.objectContaining({ child: 'Button' })]),
    );
    expect(components).toEqual(before);
    expect(result.components).toEqual(before);
  });

  it('retains unavailable component entries and full supplied files', async () => {
    components.push({
      name: 'Missing',
      source: join(projectRoot, 'Missing.tsx'),
      framework: 'react',
      props: [],
      slots: [],
    });
    const { input, result } = await compareCompleteOutput();
    expect(input.components.at(-1)).toEqual({ name: 'Missing', source: join(projectRoot, 'Missing.tsx') });
    expect(result.sourceCallSiteCoverage?.components.at(-1)).toMatchObject({ name: 'Missing', outcome: 'unknown' });
  });

  it('does not dispatch when already cancelled or finish after cancellation during analysis', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      resolveComposition({ components, sourceFiles, sourceCapture, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(runSourceAnalysis).not.toHaveBeenCalled();
    const pending = new AbortController();
    await expect(
      resolveComposition({
        components,
        sourceFiles,
        sourceCapture,
        signal: pending.signal,
        onProgress: (event) => {
          if (event.activity === 'Reading declared relationships from manifests and documentation…') pending.abort();
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
