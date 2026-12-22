import type { ComponentExtractor } from '../../../types/component-extractor.js';
import {
  createReactCompilerPass,
  extractReactComponents,
  REACT_COMPONENT_FILE_PATTERN,
} from '../../../framework-adapters/react/extractor.js';
import {
  createVueTsxCompilerPass,
  extractVueTsxComponents,
  VUE_TSX_COMPONENT_FILE_PATTERN,
} from '../../../framework-adapters/vue-tsx/extractor.js';
import { isAngularSourceFile } from '../../../framework-adapters/angular/helpers/is-angular-source-file.js';

const loadOnFirstUse =
  (load: () => Promise<ComponentExtractor['extract']>): ComponentExtractor['extract'] =>
  async (...args) =>
    (await load())(...args);

export interface ExtractorFileGroup {
  extractor: ComponentExtractor;
  filePaths: string[];
}

export const extractorRegistry: readonly ComponentExtractor[] = [
  {
    name: 'stencil',
    fileFilter: (filePath) => /\.[jt]sx$/.test(filePath),
    extract: loadOnFirstUse(() =>
      import('../../../framework-adapters/stencil/extractor.js').then((module) => module.extractStencilComponents),
    ),
  },
  {
    name: 'react',
    fileFilter: (filePath) => /\.[jt]sx?$/.test(filePath) && !filePath.endsWith('.d.ts'),
    compilerPass: { componentFilePattern: REACT_COMPONENT_FILE_PATTERN, create: createReactCompilerPass },
    extract: extractReactComponents,
  },
  {
    name: 'vue-tsx',
    fileFilter: (filePath) => /\.[jt]sx?$/.test(filePath) && !filePath.endsWith('.d.ts'),
    sourceGate: /\bvue\b/,
    compilerPass: { componentFilePattern: VUE_TSX_COMPONENT_FILE_PATTERN, create: createVueTsxCompilerPass },
    extract: extractVueTsxComponents,
  },
  {
    name: 'vue',
    fileFilter: (filePath) => filePath.endsWith('.vue'),
    extract: loadOnFirstUse(() =>
      import('../../../framework-adapters/vue/extractor.js').then((module) => module.extractVueComponents),
    ),
  },
  {
    name: 'astro',
    fileFilter: (filePath) => filePath.endsWith('.astro'),
    extract: loadOnFirstUse(() =>
      import('../../../framework-adapters/astro/extractor.js').then((module) => module.extractAstroComponents),
    ),
  },
  {
    name: 'angular',
    fileFilter: isAngularSourceFile,
    extract: loadOnFirstUse(() =>
      import('../../../framework-adapters/angular/extract-angular-components.js').then(
        (module) => module.extractAngularComponents,
      ),
    ),
  },
  {
    name: 'web-components',
    fileFilter: (filePath) => /\.[jt]s$/.test(filePath) && !/\.[jt]sx$/.test(filePath) && !filePath.endsWith('.d.ts'),
    sourceGate: /\b(?:define|defineElement|defineCustomElement|compose|customElement)\b|@element\b/,
    extract: loadOnFirstUse(() =>
      import('../../../framework-adapters/web-components/extractor.js').then(
        (module) => module.extractWebComponentDefinitions,
      ),
    ),
  },
  {
    name: 'svelte',
    fileFilter: (filePath) => {
      if (!filePath.endsWith('.svelte')) return false;
      const filename = filePath.replace(/\\/g, '/').split('/').pop() ?? '';
      if (/^\+(page|layout|error)\.svelte$/.test(filename)) return false;
      return true;
    },
    extract: loadOnFirstUse(() =>
      import('../../../framework-adapters/svelte/extractor.js').then((module) => module.extractSvelteComponents),
    ),
  },
];

export function routeFilesToExtractors(
  filePaths: readonly string[],
  extractors: readonly ComponentExtractor[] = extractorRegistry,
): ExtractorFileGroup[] {
  const filesByExtractor = new Map<ComponentExtractor, string[]>();

  for (const extractor of extractors) {
    filesByExtractor.set(extractor, []);
  }

  for (const filePath of filePaths) {
    for (const extractor of extractors) {
      if (extractor.fileFilter(filePath)) {
        filesByExtractor.get(extractor)?.push(filePath);
      }
    }
  }

  return extractors
    .map((extractor) => ({
      extractor,
      filePaths: filesByExtractor.get(extractor) ?? [],
    }))
    .filter(({ filePaths: groupedFilePaths }) => groupedFilePaths.length > 0);
}
