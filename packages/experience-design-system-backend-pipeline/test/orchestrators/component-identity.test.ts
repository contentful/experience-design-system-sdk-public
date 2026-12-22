import { describe, expect, it, vi } from 'vitest';
import {
  loadRemoteEntities,
  replaceRemoteEntities,
} from '../../src/persistence/src/session/repositories/remote-entities.js';
import { spaceWithComponents } from '../helpers/space-entities.js';
import type { DatabaseSync } from 'node:sqlite';
import * as sessionDb from '../../src/persistence/src/session/repositories/db.js';
import { runGenerateComponentsSession } from '../../src/orchestrators/run-generate-components-session/run-generate-components-session.js';
import { buildCDF, type ServerPreviewResponse } from '@contentful/experience-design-system-types';
import {
  getOrCreateSession,
  loadCDFComponents,
  loadRawComponents,
  openPipelineDb,
  storeCDFComponents,
  storeRawComponents,
  seedCDFFromPreviewResponse,
  seedDefaultsFromChangedItems,
} from '../../src/persistence/src/session/repositories/db.js';
import { storeGenerationReviewDraft } from '../../src/persistence/src/session/repositories/generation-review-drafts.js';
import {
  alignComponentIds,
  bindRemoteComponents,
  resolveComponentIds,
} from '../../src/persistence/src/session/services/component-identity.js';
import { annotatePreview } from '../../src/steps/apply/src/helpers/annotate-preview.js';

vi.mock('../../src/agents/invoker/create-local-cli-agent-invoker.js', () => ({
  createLocalCliAgentInvoker: () => ({}),
}));
vi.mock('../../src/orchestrators/run-generate-components-session/helpers/resolve-generate-prompt.js', () => ({
  resolveGeneratePrompt: async () => ({}),
}));
vi.mock('../../src/orchestrators/run-generate-components-session/helpers/run-one-generate-component.js', () => ({
  runOneGenerateComponent: async (
    { db, sessionId }: { db: DatabaseSync; sessionId: string },
    component: { name: string; component_id: string },
  ) => {
    storeCDFComponents(db, sessionId, [
      {
        componentId: component.component_id,
        key: component.name,
        entry: {
          $type: 'component',
          $properties: {},
          ...(component.name.toLowerCase() === 'panel'
            ? {
                $slots: {
                  children: {
                    $allowedComponents: [
                      (
                        db
                          .prepare("SELECT name FROM raw_components WHERE session_id = ? AND lower(name) = 'card'")
                          .get(sessionId) as { name: string }
                      ).name,
                    ],
                  },
                },
              }
            : {}),
        },
      },
    ]);
    return { componentName: component.name, failed: false, renamedSlotsCount: 0 };
  },
}));

it.each([
  [['Card'], ['card'], ['card']],
  [['Card'], ['Card', 'card'], ['Card']],
  [['Card'], ['card', 'CARD'], ['Card']],
  [['Badge'], ['card'], ['Badge']],
  [['Card', 'card'], ['card'], ['Card', 'card']],
])('resolves %j against %j without ambiguous matches or collisions', (generated, existing, expected) => {
  expect([...resolveComponentIds(generated, existing).values()]).toEqual(expected);
});

it('aligns a retained review draft and its known references while preserving unknown references', () => {
  const db = openPipelineDb(':memory:');
  try {
    const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
    storeRawComponents(
      db,
      sessionId,
      ['Card', 'Panel'].map((name) => ({ name, source: name, framework: 'react', props: [], slots: [] })),
    );
    const panel = loadRawComponents(db, sessionId).find((component) => component.name === 'Panel')!;
    storeGenerationReviewDraft(db, sessionId, panel.component_id, {
      entry: { $type: 'component', $properties: {}, $slots: { invented: { $allowedComponents: ['Card', 'Missing'] } } },
      error: 'Unknown reference',
      agentOutput: 'example',
      allowedComponentNames: ['Card', 'Panel', 'Missing'],
    });
    replaceRemoteEntities(db, sessionId, spaceWithComponents(['card', 'panel']));
    bindRemoteComponents(
      db,
      sessionId,
      loadRawComponents(db, sessionId),
      loadRemoteEntities(db, sessionId)!.components,
    );
    alignComponentIds(db, sessionId, ['card', 'panel']);
    const retained = db
      .prepare('SELECT cdf_schema FROM raw_components WHERE session_id = ? AND name = ?')
      .get(sessionId, 'Panel') as { cdf_schema: string };
    expect(JSON.parse(retained.cdf_schema).allowedComponentNames).toEqual(['card', 'panel', 'Missing']);
    expect(loadCDFComponents(db, sessionId)[0]).toMatchObject({
      key: 'panel',
      entry: {
        $slots: { invented: { $allowedComponents: ['card', 'Missing'] } },
      },
    });
  } finally {
    db.close();
  }
});

describe('one persisted component ID', () => {
  it('persists one ID for generation, slots, review edits and resumed scope', async () => {
    const db = openPipelineDb(':memory:');
    const open = vi.spyOn(sessionDb, 'openPipelineDb').mockReturnValue(db);
    const close = vi.spyOn(db, 'close').mockImplementation(() => {});
    try {
      const { sessionId } = getOrCreateSession(db, 'new', undefined, { command: 'analyze extract' });
      storeRawComponents(
        db,
        sessionId,
        ['Card', 'Panel', 'Badge', 'Rejected'].map((name) => ({
          name,
          source: `src/${name}.tsx`,
          framework: 'react',
          props: [{ name: 'label', type: 'string', required: false }],
          slots: [],
        })),
      );
      const joinIds = loadRawComponents(db, sessionId).map((c) => c.component_id);
      const acceptedIds = loadRawComponents(db, sessionId)
        .filter((c) => c.name !== 'Rejected')
        .map((c) => c.component_id);
      const generate = () =>
        runGenerateComponentsSession({
          sessionId,
          acceptedIds,
          agent: 'codex',
          promptOverrides: [],
        });
      replaceRemoteEntities(db, sessionId, spaceWithComponents(['card', 'panel']));
      const document = () => buildCDF(loadCDFComponents(db, sessionId), []);
      expect((await generate()).results.map((r) => r.componentName)).toEqual(['Card', 'Panel', 'Badge']);
      expect(Object.keys(document()!).filter((key) => key !== '$schema')).toEqual(['card', 'panel', 'Badge']);
      expect(document()).toHaveProperty('panel.$slots.children.$allowedComponents', ['card']);
      expect(loadRawComponents(db, sessionId).map((c) => c.component_id)).toEqual(joinIds);
      const remote = {
        id: 'card',
        name: 'Card display name',
        contentProperties: ['label'],
        designProperties: [],
        slots: [],
        fullProperties: { label: { type: 'Symbol', category: 'content', required: false, default: 'Example' } },
      };
      expect(seedCDFFromPreviewResponse(db, sessionId, [remote])).toBe(1);
      expect(seedDefaultsFromChangedItems(db, sessionId, [{ current: remote, proposed: {} }])).toBe(1);
      expect(document()).toHaveProperty('card.$properties.label.$default', 'Example');
      storeCDFComponents(db, sessionId, [
        {
          componentId: joinIds[1]!,
          key: 'panel',
          entry: {
            $type: 'component',
            $properties: {},
            $slots: { children: { $allowedComponents: ['card'] } },
          },
        },
      ]);
      expect(document()).toHaveProperty('panel.$slots.children.$allowedComponents', ['card']);
      expect((await generate()).results.map((r) => r.componentName)).toEqual(['Card', 'Panel', 'Badge']);
      expect(loadRawComponents(db, sessionId).map((c) => c.name)).toEqual(['Card', 'Panel', 'Badge', 'Rejected']);
      expect(document()).toHaveProperty('panel.$slots.children.$allowedComponents', ['card']);
    } finally {
      open.mockRestore();
      close.mockRestore();
      db.close();
    }
  });

  it('uses IDs rather than display names for changed and removed preview annotations', () => {
    const summary = (id: string) => ({
      id,
      name: `${id} display name`,
      contentProperties: [],
      designProperties: [],
      slots: [],
    });
    const preview: ServerPreviewResponse = {
      components: {
        new: [],
        unchanged: [],
        changed: [
          {
            current: summary('card'),
            proposed: { $type: 'component', $properties: {} },
            hasPendingDraftChanges: false,
          },
        ],
        removed: [summary('panel')],
      },
      tokens: { new: [], changed: [], removed: [], unchanged: [] },
      taxonomies: { new: [], changed: [], removed: [], unchanged: [] },
    };
    expect([...annotatePreview(preview, ['card', 'panel', 'Badge'])]).toEqual([
      ['card', 'changed'],
      ['panel', 'removed'],
      ['Badge', 'new'],
    ]);
  });
});
