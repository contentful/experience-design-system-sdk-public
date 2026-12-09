import { expect, it } from 'vitest';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import type { ServerPreviewResponse } from '@contentful/experience-design-system-types';
import { ApiClient } from '@contentful/experience-design-system-backend-pipeline';
import {
  buildBreakingRows,
  deriveBreakingChanges,
} from '../../../src/tui/import/steps/09-review/generate-review-step.js';
import { formatBreakingChange } from '../../../src/tui/import/steps/09-review/helpers/breaking-change-format.js';
import { vi } from 'vitest';
it('carries required-property and slot reasons through the real API sanitizer and wizard rows', async () => {
  const response = {
    components: {
      new: [],
      changed: [
        {
          current: {
            id: 'example',
            name: 'Example',
            contentProperties: [],
            designProperties: [],
            slots: ['constructor'],
            sourceDefinition: { $type: 'component', $properties: {} },
            targetDefinition: {
              name: 'Example',
              metadata: { arbitrary: { ['__proto__']: 'retained', sys: { custom: true } } },
            },
            fullProperties: {
              future: {
                type: 'Future',
                category: 'content',
                required: false,
                targetDefinition: { type: 'Future', extension: { $ref: 'opaque' } },
              },
            },
          },
          proposed: { $type: 'component', $properties: {}, $slots: { constructor: { $required: true } } },
          hasPendingDraftChanges: false,
          changeClassification: {
            classification: 'breaking',
            breakingChanges: [
              { propertyId: 'legacy', reason: 'added_required_no_default' },
              { propertyId: 'headline', reason: 'required_content_property_added' },
              { slotId: 'constructor', reason: 'slot_became_required' },
              { slotId: 'new', reason: 'slot_added_required' },
              { slotId: 'items', reason: 'slot_cardinality_narrowed' },
              { slotId: 'bad', propertyId: 'bad', reason: 'removed' },
            ],
          },
        },
      ],
      unchanged: [],
      removed: [],
    },
    tokens: { new: [], changed: [], unchanged: [], removed: [] },
    taxonomies: { new: [], changed: [], unchanged: [], removed: [] },
  };
  const fetch = vi.fn(
    async () =>
      new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } }),
  );
  vi.stubGlobal('fetch', fetch);
  try {
    const client = new ApiClient({
      host: 'https://api.example.com',
      spaceId: 'example',
      environmentId: 'example',
      cmaToken: 'example',
    });
    const preview = await client.previewImport({ $schema: 'https://contentful.com/schemas/cdf' } as never);
    expect(preview.components.changed[0]!.changeClassification?.classification).toBe('breaking');
    expect(preview.components.changed[0]!.current.fullProperties).toEqual(
      response.components.changed[0]!.current.fullProperties,
    );
    expect(preview.components.changed[0]!.current.sourceDefinition).toEqual(
      response.components.changed[0]!.current.sourceDefinition,
    );
    expect(preview.components.changed[0]!.current.targetDefinition).toEqual(
      response.components.changed[0]!.current.targetDefinition,
    );
    const rows = buildBreakingRows(deriveBreakingChanges(preview));
    expect(rows.map((row) => row.focusTarget)).toEqual([
      { kind: 'prop', name: 'legacy' },
      { kind: 'prop', name: 'headline' },
      { kind: 'slot', name: 'constructor' },
      { kind: 'slot', name: 'new' },
      { kind: 'slot', name: 'items' },
    ]);
    expect(rows.map((row) => row.label)).toEqual([
      'legacy — new required property',
      'headline — new required content property',
      'constructor — slot now required',
      'new — new required slot',
      'items — allowed child count narrowed',
    ]);
    const ui = render(<Text>{rows.map((row) => row.label).join('\n')}</Text>);
    try {
      expect(ui.lastFrame()).toContain('new required slot');
    } finally {
      ui.unmount();
    }
    const malformed = structuredClone(preview) as ServerPreviewResponse;
    malformed.components.changed[0]!.changeClassification!.breakingChanges = [];
    expect(buildBreakingRows(deriveBreakingChanges(malformed))[0]!.label).toBe('example — breaking');
    expect(formatBreakingChange({ slotId: '__proto__', reason: 'slot_added_required' })).toBe(
      '__proto__ — new required slot',
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it('prefers slotBreakingChanges from the real API sanitizer and falls back to breakingChanges', async () => {
  const changed = (changeClassification: Record<string, unknown>) => ({
    current: { id: 'example', name: 'Example', contentProperties: ['title'], designProperties: [], slots: ['body'] },
    proposed: { $type: 'component', $properties: {}, $slots: {} },
    hasPendingDraftChanges: false,
    changeClassification: {
      classification: 'breaking',
      breakingChanges: [
        { propertyId: 'title', reason: 'removed' },
        { slotId: 'body', reason: 'slot_allowed_components_narrowed' },
      ],
      ...changeClassification,
    },
  });
  const response = {
    components: {
      new: [],
      changed: [
        changed({
          slotBreakingChanges: [
            { slotId: 'body', reason: 'slot_cardinality_narrowed' },
            { slotId: 'body', reason: 'slot_renamed' },
          ],
        }),
        changed({}),
        changed({ slotBreakingChanges: 'invalid' }),
      ],
      unchanged: [],
      removed: [],
    },
    tokens: { new: [], changed: [], unchanged: [], removed: [] },
    taxonomies: { new: [], changed: [], unchanged: [], removed: [] },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } }),
    ),
  );
  try {
    const client = new ApiClient({
      host: 'https://api.example.com',
      spaceId: 'example',
      environmentId: 'example',
      cmaToken: 'example',
    });
    const preview = await client.previewImport({ $schema: 'https://contentful.com/schemas/cdf' } as never);
    expect(preview.components.changed.map((item) => item.changeClassification?.slotBreakingChanges)).toEqual([
      [{ slotId: 'body', reason: 'slot_cardinality_narrowed' }],
      undefined,
      undefined,
    ]);
    const labels = deriveBreakingChanges(preview).map((b) => buildBreakingRows([b]).map((row) => row.label));
    expect(labels).toEqual([
      ['title — removed', 'body — allowed child count narrowed'],
      ['title — removed', 'body — allowed components narrowed'],
      ['title — removed', 'body — allowed components narrowed'],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
