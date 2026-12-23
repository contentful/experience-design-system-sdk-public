import type { SourceGraphNode } from './property-model.js';

type SourcePath = NonNullable<SourceGraphNode['path']>;

const segmentLabel = ({ kind, key }: SourcePath[number]): string => {
  if (kind === 'field') return `.${key}`;
  if (kind === 'union' || kind === 'intersection') return `[${kind}:${key}]`;
  return `[${key}]`;
};

export const modelLabel = (ownerKey: string, propertyKey: string, pathBelowProperty: SourcePath = []): string =>
  `${ownerKey}.${propertyKey}${pathBelowProperty.map(segmentLabel).join('')}`;
