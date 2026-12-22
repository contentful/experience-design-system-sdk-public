import type { FetchedContentfulEntities } from '../../src/steps/generation/src/types/existing-entities.js';

export const spaceWithComponents = (
  ids: readonly string[],
  names: Readonly<Record<string, string>> = {},
): FetchedContentfulEntities =>
  ({
    components: ids.map((id) => ({
      sys: { id, version: 1 },
      name: names[id] ?? id,
      description: '',
      contentProperties: [],
      designProperties: [],
    })),
    tokens: [],
  }) as unknown as FetchedContentfulEntities;
