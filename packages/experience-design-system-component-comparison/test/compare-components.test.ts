import { describe, expect, it } from 'vitest';
import { compareComponents, type ComparedComponent } from '../src/index.js';

const proposed: ComparedComponent = {
  props: [
    { key: 'label', type: 'string', category: 'content', required: true },
    { key: 'size', type: "'sm' | 'lg'", category: 'content', required: false, allowedValues: ['sm', 'lg'] },
    { key: 'tone', type: 'string', category: 'design', required: false, tokens: ['t1', 't2'] },
    { key: 'icon', type: 'ReactNode', category: 'content', required: false },
  ],
  slots: [{ key: 'children', required: false, children: ['badge', 'icon'] }],
};

const current: ComparedComponent = {
  props: [
    { key: 'label', type: 'Symbol', category: 'content', required: false },
    { key: 'size', type: 'Symbol', category: 'content', allowedValues: ['sm', 'md'] },
    { key: 'tone', type: 'Symbol', category: 'content', required: false, tokens: ['t1'] },
    { key: 'href', type: 'Symbol', category: 'content', required: false },
  ],
  slots: [
    { key: 'children', required: true, children: ['badge', 'link'] },
    { key: 'footer', required: false, children: [] },
  ],
};

describe('compareComponents', () => {
  it('reports every difference between a proposed and a current component', () => {
    expect(compareComponents(proposed, current)).toEqual({
      props: {
        added: [{ key: 'icon', type: 'ReactNode', category: 'content', required: false }],
        removed: [{ key: 'href', type: 'Symbol', category: 'content', required: false }],
        matched: [
          {
            key: 'label',
            type: { proposed: 'string', current: 'Symbol' },
            required: { proposed: true, current: false },
          },
          {
            key: 'size',
            type: { proposed: "'sm' | 'lg'", current: 'Symbol' },
            allowedValues: { added: ['lg'], removed: ['md'] },
          },
          {
            key: 'tone',
            type: { proposed: 'string', current: 'Symbol' },
            category: { proposed: 'design', current: 'content' },
            tokens: { added: ['t2'], removed: [] },
          },
        ],
      },
      slots: {
        added: [],
        removed: [{ key: 'footer', required: false, children: [] }],
        matched: [
          {
            key: 'children',
            required: { proposed: false, current: true },
            children: { added: ['icon'], removed: ['link'] },
          },
        ],
      },
    });
  });

  it('reports nothing beyond types when both sides agree', () => {
    expect(compareComponents(proposed, proposed)).toEqual({
      props: {
        added: [],
        removed: [],
        matched: proposed.props.map(({ key, type }) => ({ key, type: { proposed: type, current: type } })),
      },
      slots: { added: [], removed: [], matched: [{ key: 'children' }] },
    });
  });

  it('compares only what both sides state, ignoring value order', () => {
    const result = compareComponents(
      {
        props: [{ key: 'size', type: 'a', category: 'design', allowedValues: ['b', 'a'] }],
        slots: [{ key: 's', children: ['x'] }],
      },
      {
        props: [{ key: 'size', type: 'b', required: true, allowedValues: ['a', 'b'], tokens: ['t'] }],
        slots: [{ key: 's', required: true }],
      },
    );
    expect(result.props.matched).toEqual([{ key: 'size', type: { proposed: 'a', current: 'b' } }]);
    expect(result.slots.matched).toEqual([{ key: 's' }]);
  });

  it('compares allowed values by structure', () => {
    const result = compareComponents(
      { props: [{ key: 'n', type: 'number', allowedValues: [1, { a: 1 }] }], slots: [] },
      { props: [{ key: 'n', type: 'Integer', allowedValues: ['1', { a: 1 }] }], slots: [] },
    );
    expect(result.props.matched[0]!.allowedValues).toEqual({ added: [1], removed: ['1'] });
  });

  it('keeps both of two current props that share a key, pairing the same category', () => {
    const result = compareComponents(
      { props: [{ key: 'x', type: 'string', category: 'design' }], slots: [] },
      {
        props: [
          { key: 'x', type: 'Symbol', category: 'content' },
          { key: 'x', type: 'Symbol', category: 'design' },
        ],
        slots: [],
      },
    );
    expect(result.props.matched).toEqual([{ key: 'x', type: { proposed: 'string', current: 'Symbol' } }]);
    expect(result.props.removed).toEqual([{ key: 'x', type: 'Symbol', category: 'content' }]);
  });
});
