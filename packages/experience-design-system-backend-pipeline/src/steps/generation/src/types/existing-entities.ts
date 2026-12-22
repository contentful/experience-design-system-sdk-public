import type { ComponentProps, ComponentSlotDefinition, DesignTokenProps } from 'contentful-management';

export interface FetchedContentfulEntities {
  components: ComponentProps[];
  tokens: DesignTokenProps[];
}

export type ExistingComponent = Pick<
  ComponentProps,
  'name' | 'description' | 'contentProperties' | 'designProperties'
> & {
  sys: Pick<ComponentProps['sys'], 'id' | 'version'>;
  nameKey: string;
  slots: ComponentSlotDefinition[];
};

export type ExistingToken = Pick<DesignTokenProps, 'name' | 'type'> & { sys: Pick<DesignTokenProps['sys'], 'id'> };

export interface ExistingContentfulEntities {
  components: ExistingComponent[];
  tokens: ExistingToken[];
}
