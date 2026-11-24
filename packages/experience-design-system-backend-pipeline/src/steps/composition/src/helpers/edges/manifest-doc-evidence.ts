import { dirname } from 'node:path';
import type { CandidateFile } from '../../../../shared/index.js';
import type { CompositionEdge } from './interchange-schema.js';

type ComponentRef = { name: string; sourcePath?: string };

function kebabToPascal(name: string): string {
  return name
    .split('-')
    .filter(Boolean)
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
    .join('');
}

function collectManifestEdges(files: Iterable<CandidateFile>, componentNames: ReadonlySet<string>): CompositionEdge[] {
  const edges: CompositionEdge[] = [];

  for (const file of files) {
    if (!file.path.endsWith('manifest.json')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.content);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const root = parsed as Record<string, unknown>;
    const component = root.component;
    const rawParentName =
      typeof component === 'object' &&
      component !== null &&
      typeof (component as Record<string, unknown>).name === 'string'
        ? ((component as Record<string, unknown>).name as string)
        : undefined;
    if (!rawParentName) continue;
    const parent = kebabToPascal(rawParentName);
    if (!componentNames.has(parent)) continue;

    const variantsMeta = root.variantsMeta;
    const propDefs =
      typeof variantsMeta === 'object' && variantsMeta !== null
        ? (variantsMeta as Record<string, unknown>).componentPropertyDefinitions
        : undefined;
    if (typeof propDefs !== 'object' || propDefs === null) continue;

    for (const [slot, def] of Object.entries(propDefs as Record<string, unknown>)) {
      if (typeof def !== 'object' || def === null) continue;
      const defObj = def as Record<string, unknown>;
      if (defObj.type !== 'SLOT') continue;
      const preferredValues = Array.isArray(defObj.preferredValues) ? defObj.preferredValues : [];
      for (const value of preferredValues) {
        if (typeof value !== 'object' || value === null) continue;
        const rawChildName = (value as Record<string, unknown>).name;
        if (typeof rawChildName !== 'string') continue;
        const child = kebabToPascal(rawChildName);
        if (!componentNames.has(child) || child === parent) continue;
        edges.push({
          parent,
          child,
          slot,
          provenance: 'manifest',
          source: {
            path: file.path,
            reference: `variantsMeta.componentPropertyDefinitions.${slot}`,
            text: JSON.stringify(def),
          },
        });
      }
    }
  }
  return edges;
}

const DOC_COMPOSITION_KEYWORDS = ['slot', 'child', 'children', 'compose', 'nested', 'contains', 'wraps'];
const BOLD_BACKTICK = /\*\*`([^`]+)`\*\*/g;

function collectAgentsDocEdges(
  files: Iterable<CandidateFile>,
  components: ComponentRef[],
  componentNames: ReadonlySet<string>,
): CompositionEdge[] {
  const edges: CompositionEdge[] = [];

  for (const file of files) {
    if (!file.path.endsWith('AGENTS.md')) continue;
    const docDir = dirname(file.path);
    const parent = components.find((c) => c.sourcePath && dirname(c.sourcePath) === docDir)?.name;
    if (!parent || !componentNames.has(parent)) continue;

    for (const [index, line] of file.content.split('\n').entries()) {
      const lower = line.toLowerCase();
      if (!DOC_COMPOSITION_KEYWORDS.some((kw) => lower.includes(kw))) continue;
      for (const match of line.matchAll(BOLD_BACKTICK)) {
        const raw = match[1];
        const candidate = componentNames.has(raw) ? raw : kebabToPascal(raw);
        if (!componentNames.has(candidate) || candidate === parent) continue;
        edges.push({
          parent,
          child: candidate,
          provenance: 'doc',
          source: { path: file.path, startLine: index + 1, endLine: index + 1, text: line },
        });
      }
    }
  }
  return edges;
}

export function collectManifestDocEdges(
  files: CandidateFile[],
  components: ComponentRef[],
  componentNames: ReadonlySet<string>,
): CompositionEdge[] {
  return collectManifestDocEdgesFromFiles(() => files, components, componentNames);
}

export function collectManifestDocEdgesFromFiles(
  files: () => Iterable<CandidateFile>,
  components: ComponentRef[],
  componentNames: ReadonlySet<string>,
): CompositionEdge[] {
  return [
    ...collectManifestEdges(files(), componentNames),
    ...collectAgentsDocEdges(files(), components, componentNames),
  ];
}
