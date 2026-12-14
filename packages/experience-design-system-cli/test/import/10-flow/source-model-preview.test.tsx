import { PALETTE } from '../../../src/tui/theme.js';
import { expect, it } from 'vitest';
import type { ComponentTypeSummary } from '@contentful/experience-design-system-types';
import { CDFComponentSchema } from '@contentful/experience-design-system-types';
import { computeComponentDiffLines } from '../../../src/tui/import/steps/10-flow/support/preview-diff.js';
const current: ComponentTypeSummary = {
  id: 'example',
  name: 'Example',
  contentProperties: ['data'],
  designProperties: [],
  slots: ['constructor'],
  fullProperties: { data: { type: 'record', category: 'content', required: false } },
  fullSlots: JSON.parse('{"constructor":{"required":false,"definition":{"$required":false}}}'),
};
it('keeps omitted proposed properties and slots unknown while explicit empty dictionaries remove them', () => {
  const unknown = computeComponentDiffLines(current, { key: 'Example' });
  expect(unknown.map((line) => line.text)).toEqual(['? proposed properties unknown', '? proposed slots unknown']);
  expect(unknown.every((line) => line.color === PALETTE.warning)).toBe(true);
  const empty = computeComponentDiffLines(current, { definition: { $type: 'component', $properties: {}, $slots: {} } });
  expect(empty.map((line) => line.text)).toEqual(['- data: record, content, optional', '- slot: constructor']);
});
it.each(['direct', 'wrapped'])('treats omitted optional slots in a complete %s definition as known empty', (shape) => {
  const definition = { $type: 'component', $properties: {} };
  expect(CDFComponentSchema.safeParse(definition).success).toBe(true);
  const proposed = shape === 'direct' ? definition : { definition };
  expect(computeComponentDiffLines(current, proposed).map((line) => line.text)).toEqual([
    '- data: record, content, optional',
    '- slot: constructor',
  ]);
});
