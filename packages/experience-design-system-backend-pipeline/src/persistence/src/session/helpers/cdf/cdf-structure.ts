import type { CDFFieldDefinition, CDFPropertyDefinition } from '@contentful/experience-design-system-types';

type CdfStructure = Pick<CDFPropertyDefinition, '$items' | '$fields'>;

export function serializeCdfStructure(structure: {
  $items?: CDFFieldDefinition;
  $fields?: Record<string, CDFFieldDefinition>;
}): string | null {
  const stored: CdfStructure = {};
  if (structure.$items) stored.$items = structure.$items;
  if (structure.$fields) stored.$fields = structure.$fields;
  return Object.keys(stored).length > 0 ? JSON.stringify(stored) : null;
}

export function parseCdfStructure(column: string | null): CdfStructure {
  return column === null ? {} : (JSON.parse(column) as CdfStructure);
}
