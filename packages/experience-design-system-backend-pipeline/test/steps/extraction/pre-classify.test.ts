import { describe, expect, it } from 'vitest';
import { preClassifyComponent } from '../../../src/steps/extraction/src/helpers/pre-classify.js';
import { hasNoAuthoringSurface } from '../../../src/steps/extraction/src/helpers/quality/non-authorable-filter.js';
import type { RawComponentDefinition, RawPropDefinition } from '../../../src/steps/extraction/src/types/component.js';

const component = (props: RawPropDefinition[], usesCreateContext = false): RawComponentDefinition => ({
  name: 'Example',
  source: 'src/Example.tsx',
  framework: 'react',
  props,
  slots: [],
  usesCreateContext,
});

describe('preClassifyComponent', () => {
  it('keeps DOM, accessibility, callback, ref and polymorphic inputs for the agent', () => {
    const props: RawPropDefinition[] = [
      { name: 'className', type: 'string', required: false, domAttribute: true },
      { name: 'style', type: 'CSSProperties', required: false },
      { name: 'aria-label', type: 'string', required: false },
      { name: 'data-testid', type: 'string', required: false },
      { name: 'onDismiss', type: '() => void', required: false },
      { name: 'onChange', type: 'ChangeEventHandler<HTMLInputElement>', required: false },
      { name: 'ref', type: 'Ref<HTMLDivElement>', required: false },
      { name: 'setOpen', type: 'Dispatch<SetStateAction<boolean>>', required: false },
      { name: 'key', type: 'string', required: false },
      { name: 'as', type: 'ElementType', required: false },
      { name: 'sx', type: 'SxProps', required: false },
      { name: 'name', type: 'string', required: false, domAttribute: true },
    ];
    const classified = preClassifyComponent(component(props)).props;
    expect(classified.map((prop) => prop.name)).toEqual(props.map((prop) => prop.name));
    expect(classified.some((prop) => 'domAttribute' in prop)).toBe(false);
    expect(classified.find((prop) => prop.name === 'onDismiss')?.category).toBeUndefined();
  });

  it('keeps a category an earlier step set', () => {
    const [prop] = preClassifyComponent(
      component([{ name: 'title', type: 'string', required: true, category: 'design' }]),
    ).props;
    expect(prop?.category).toBe('design');
  });
});

describe('hasNoAuthoringSurface', () => {
  it('counts only data inputs when a context wrapper also takes callbacks', () => {
    const verdict = hasNoAuthoringSurface(
      component(
        [
          { name: 'locale', type: 'string', required: true },
          { name: 'onLocaleChange', type: '(locale: string) => void', required: false },
        ],
        true,
      ),
    );
    expect(verdict).toEqual({
      skip: true,
      reason: 'source uses createContext and component has a single non-handler prop',
    });
  });
});
