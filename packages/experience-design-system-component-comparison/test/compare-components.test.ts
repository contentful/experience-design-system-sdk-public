import { describe, expect, it } from 'vitest';
import { compareComponents, type ComparedComponent } from '../src/index.js';

const discovered: ComparedComponent = {
  props: [
    { key: 'label', type: 'string', category: 'content', required: true },
    { key: 'size', type: "'sm' | 'lg'", category: 'design', required: false, allowedValues: ['sm', 'lg'] },
    { key: 'tone', type: 'string', category: 'design', required: false },
    { key: 'icon', type: 'ReactNode', category: 'content', required: false },
  ],
  slots: [{ key: 'children', required: false, children: ['Badge', 'Icon'] }],
};

const remote: ComparedComponent = {
  props: [
    { key: 'label', type: 'Symbol', category: 'content', required: false },
    { key: 'size', type: 'Symbol', category: 'design', allowedValues: ['sm', 'md'] },
    { key: 'tone', type: 'Symbol', category: 'content', required: false },
    { key: 'href', type: 'Symbol', category: 'content', required: false },
  ],
  slots: [
    { key: 'children', required: true, children: ['Badge', 'Link'] },
    { key: 'footer', required: false, children: [] },
  ],
};

describe('compareComponents', () => {
  it('reports every difference between a discovered and a remote component', () => {
    expect(compareComponents(discovered, remote)).toEqual({
      props: {
        added: [{ key: 'icon', type: 'ReactNode', category: 'content', required: false }],
        removed: [{ key: 'href', type: 'Symbol', category: 'content', required: false }],
        matched: [
          {
            key: 'label',
            type: { discovered: 'string', remote: 'Symbol' },
            required: { discovered: true, remote: false },
          },
          {
            key: 'size',
            type: { discovered: "'sm' | 'lg'", remote: 'Symbol' },
            allowedValues: { added: ['lg'], removed: ['md'] },
          },
          {
            key: 'tone',
            type: { discovered: 'string', remote: 'Symbol' },
            category: { discovered: 'design', remote: 'content' },
          },
        ],
      },
      slots: {
        added: [],
        removed: [{ key: 'footer', required: false, children: [] }],
        changed: [
          {
            key: 'children',
            required: { discovered: false, remote: true },
            children: { added: ['Icon'], removed: ['Link'] },
          },
        ],
      },
    });
  });

  it('reports nothing beyond types when both sides agree', () => {
    expect(compareComponents(discovered, discovered)).toEqual({
      props: {
        added: [],
        removed: [],
        matched: discovered.props.map(({ key, type }) => ({ key, type: { discovered: type, remote: type } })),
      },
      slots: { added: [], removed: [], changed: [] },
    });
  });

  it('ignores requiredness and category one side does not state, and value order', () => {
    const result = compareComponents(
      { props: [{ key: 'size', type: 'a', category: 'design', allowedValues: ['b', 'a'] }], slots: [] },
      { props: [{ key: 'size', type: 'b', required: true, allowedValues: ['a', 'b'] }], slots: [] },
    );
    expect(result.props.matched).toEqual([{ key: 'size', type: { discovered: 'a', remote: 'b' } }]);
  });

  it('compares allowed values by structure', () => {
    const result = compareComponents(
      { props: [{ key: 'n', type: 'number', allowedValues: [1, { a: 1 }] }], slots: [] },
      { props: [{ key: 'n', type: 'Integer', allowedValues: ['1', { a: 1 }] }], slots: [] },
    );
    expect(result.props.matched[0]!.allowedValues).toEqual({ added: [1], removed: ['1'] });
  });
});
