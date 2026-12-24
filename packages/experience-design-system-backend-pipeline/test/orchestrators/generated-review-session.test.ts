import { newSession, statuses } from '../helpers/pipeline-db.js';
import { temporaryEnvironment } from '../../../../tools/test/temporary-environment.js';
import { storeGenerationReviewDraft } from '../../src/persistence/src/session/repositories/generation-review-drafts.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CDFComponentEntry } from '@contentful/experience-design-system-types';
import {
  openPipelineDb,
  storeCDFComponents,
  storeDTCGTokens,
  storeRawComponents,
  loadCDFComponents,
  replaceRemoteEntities,
} from '../../src/index.js';
import { spaceWithComponents } from '../helpers/space-entities.js';
import * as reviewApi from '../../src/orchestrators/review-generated-session/review-generated-session.js';
import {
  finalizeReviewSession,
  loadReviewSessionState,
} from '../../src/orchestrators/review-generated-session/review-generated-session.js';
import type { GeneratedReviewEntry as CdfReviewEntry } from '../../src/orchestrators/review-generated-session/types.js';
import { deriveComponentId } from '../../src/persistence/src/session/helpers/components/derive-component-id.js';

const raw = (name: string) => ({ name, source: `src/${name}.tsx`, framework: 'react' as const, props: [], slots: [] });
const entry: CDFComponentEntry = { $type: 'component', $properties: {} };
const idOf = (name: string) => deriveComponentId(name, `src/${name}.tsx`);
const ref = (key: string) => ({ componentId: idOf(key), key });
const review = (key: string, status: CdfReviewEntry['status']): CdfReviewEntry => ({ ...ref(key), entry, status });

describe('the review session and the pipeline database', () => {
  const seed = (sessionId: string, names: string[]): void => {
    const db = openPipelineDb();
    try {
      storeRawComponents(db, sessionId, names.map(raw));
      storeCDFComponents(
        db,
        sessionId,
        names.map((key) => ({ ...ref(key), entry })),
      );
    } finally {
      db.close();
    }
  };

  const environment = temporaryEnvironment('review-session-', { EDS_PIPELINE_DB_PATH: 'pipeline.db' });
  beforeEach(async () => {
    await environment.open();
  });
  afterEach(async () => {
    await environment.close();
  });

  describe('loadReviewSessionState', () => {
    it('keeps failed generation visible even when no definition was committed', () => {
      const sessionId = newSession();
      const result = loadReviewSessionState({
        extractSessionId: sessionId,
        generationIssues: [{ componentName: 'Button', error: 'Unknown slot' }],
      });
      expect(result.error).toBeNull();
      expect(result.entries).toEqual([
        {
          componentId: deriveComponentId('Button', 'generated'),
          key: 'Button',
          entry,
          status: 'needs-review',
          generationError: 'Unknown slot',
        },
      ]);
    });

    it('flags an existing definition once and leaves unaffected components alone', () => {
      const sessionId = newSession();
      seed(sessionId, ['Button', 'Card']);
      const result = loadReviewSessionState({
        extractSessionId: sessionId,
        generationIssues: [{ componentName: 'Button', error: 'Unknown slot' }],
      });
      expect(result.entries).toHaveLength(2);
      expect(result.entries[0]?.generationError).toBe('Unknown slot');
      expect(result.entries[1]?.generationError).toBeUndefined();
    });

    it('loads the generated definitions, every one waiting for review', () => {
      const sessionId = newSession();
      seed(sessionId, ['Button', 'Card']);

      const result = loadReviewSessionState({ extractSessionId: sessionId });

      expect(result.error).toBeNull();
      expect(result.entries.map((e) => [e.key, e.status])).toEqual([
        ['Button', 'needs-review'],
        ['Card', 'needs-review'],
      ]);
    });

    it('reports an error and nothing else when there are no generated definitions', () => {
      const sessionId = newSession();

      const result = loadReviewSessionState({ extractSessionId: sessionId });

      expect(result).toMatchObject({
        entries: [],
        tokens: [],
        error: 'No generated definitions found for this session. Try re-running generate.',
      });
    });

    it('reads the tokens from the extraction session when no token session is given', () => {
      const sessionId = newSession();
      seed(sessionId, ['Button']);
      const db = openPipelineDb();
      storeDTCGTokens(db, sessionId, [], [{ path: 'color.brand', $type: 'color', $value: '#06f' }]);
      db.close();

      const result = loadReviewSessionState({ extractSessionId: sessionId });

      expect(result.tokens).toEqual([{ path: 'color.brand', kind: 'color' }]);
    });

    it('reads the tokens from the token session when one is given, as when tokens were reused', () => {
      const extractId = newSession();
      const tokenId = newSession();
      seed(extractId, ['Button']);
      const db = openPipelineDb();
      storeDTCGTokens(db, extractId, [], [{ path: 'color.own', $type: 'color', $value: '#000' }]);
      storeDTCGTokens(db, tokenId, [], [{ path: 'color.reused', $type: 'color', $value: '#fff' }]);
      db.close();

      const result = loadReviewSessionState({
        extractSessionId: extractId,
        tokenSessionId: tokenId,
      });

      expect(result.tokens).toEqual([{ path: 'color.reused', kind: 'color' }]);
    });

    it('falls back to the extraction session when the token session is null', () => {
      const sessionId = newSession();
      seed(sessionId, ['Button']);
      const db = openPipelineDb();
      storeDTCGTokens(db, sessionId, [], [{ path: 'color.brand', $type: 'color', $value: '#06f' }]);
      db.close();

      const result = loadReviewSessionState({
        extractSessionId: sessionId,
        tokenSessionId: null,
      });

      expect(result.tokens).toEqual([{ path: 'color.brand', kind: 'color' }]);
    });

    it('returns persisted slot cycles even when no definitions were generated', () => {
      const sessionId = newSession();
      const result = loadReviewSessionState({ extractSessionId: sessionId });
      expect(result.slotCycles).toEqual([]);
      expect(result.error).not.toBeNull();
    });
  });

  describe('finalizeReviewSession', () => {
    it('marks rejected and still-unresolved components rejected in the database, and leaves accepted ones alone', () => {
      const sessionId = newSession();
      seed(sessionId, ['Accepted', 'Rejected', 'Unresolved', 'Reviewed']);
      const db = openPipelineDb();
      db.prepare(`UPDATE raw_components SET status = 'generated' WHERE session_id = ?`).run(sessionId);
      db.close();

      const counts = finalizeReviewSession(sessionId, [
        review('Accepted', 'accepted'),
        review('Rejected', 'rejected'),
        review('Unresolved', 'needs-review'),
        review('Reviewed', 'reviewed'),
      ]);

      expect(statuses(sessionId)).toEqual({
        Accepted: 'generated',
        Rejected: 'generate-rejected',
        Unresolved: 'generate-rejected',
        Reviewed: 'generated',
      });
      expect(counts).toEqual({ accepted: 1, rejected: 1, unresolved: 1 });
    });

    it('only touches the session it was given', () => {
      const mine = newSession();
      const other = newSession();
      seed(mine, ['Button']);
      seed(other, ['Button']);
      const db = openPipelineDb();
      db.prepare(`UPDATE raw_components SET status = 'generated'`).run();
      db.close();

      finalizeReviewSession(mine, [review('Button', 'rejected')]);

      expect(statuses(mine)).toEqual({ Button: 'generate-rejected' });
      expect(statuses(other)).toEqual({ Button: 'generated' });
    });

    it('counts without touching the database when everything is accepted', () => {
      const counts = finalizeReviewSession('no-such-session', [review('A', 'accepted'), review('B', 'accepted')]);

      expect(counts).toEqual({ accepted: 2, rejected: 0, unresolved: 0 });
    });
  });

  it('loads a persisted warning and the final proposal without a handoff, then preserves manual repair on reload', () => {
    const sessionId = newSession();
    seed(sessionId, ['Button']);
    const draft = {
      ...entry,
      $properties: { variant: { $type: 'string' as const, $category: 'design' as const, $values: [] } },
      $slots: { invented: { $description: 'Proposed slot' } },
    };
    const db = openPipelineDb();
    try {
      const row = db.prepare('SELECT component_id FROM raw_components WHERE session_id = ?').get(sessionId) as {
        component_id: string;
      };
      storeGenerationReviewDraft(db, sessionId, row.component_id, {
        entry: draft,
        error: 'Empty finite values',
        agentOutput: 'example output',
      });
    } finally {
      db.close();
    }
    const loaded = loadReviewSessionState({ extractSessionId: sessionId });
    expect(loaded.entries[0]).toMatchObject({ entry: draft });
    expect(loaded.entries[0]?.generationError).toContain('$properties/variant/$values');
    const repaired = {
      ...draft,
      $properties: { variant: { ...draft.$properties.variant, $values: ['primary', 'secondary'] } },
    };
    reviewApi.saveGeneratedReviewDraft(sessionId, ref('Button'), JSON.stringify(repaired));
    expect(loadReviewSessionState({ extractSessionId: sessionId }).entries[0]?.entry).toEqual(repaired);
    expect(loadReviewSessionState({ extractSessionId: sessionId }).entries[0]?.generationError).toContain('invented');
  });

  it('clears a resolved generation warning even when the original handoff still contains it', () => {
    const sessionId = newSession();
    seed(sessionId, ['Button']);
    const db = openPipelineDb();
    try {
      const row = db.prepare('SELECT component_id FROM raw_components WHERE session_id = ?').get(sessionId) as {
        component_id: string;
      };
      storeGenerationReviewDraft(db, sessionId, row.component_id, {
        entry: { ...entry, $slots: { invented: {} } },
        error: 'Unknown slot',
        agentOutput: '',
      });
    } finally {
      db.close();
    }
    const options = {
      extractSessionId: sessionId,
      generationIssues: [{ componentName: 'Button', error: 'Unknown slot' }],
    };
    expect(loadReviewSessionState(options).entries[0]?.generationError).toBeTruthy();
    const initial = loadReviewSessionState(options).entries;
    const edited = initial.map((component) => ({ ...component, entry }));
    expect(reviewApi.refreshGeneratedReviewWarnings(sessionId, edited)[0]?.generationError).toBeUndefined();
    expect(reviewApi.refreshGeneratedReviewWarnings(sessionId, initial)[0]?.generationError).toContain('invented');
    reviewApi.saveGeneratedReviewDraft(sessionId, ref('Button'), JSON.stringify(entry));
    expect(loadReviewSessionState(options).entries[0]?.generationError).toBeUndefined();
    reviewApi.saveGeneratedReviewDraft(
      sessionId,
      ref('Button'),
      JSON.stringify({ ...entry, $slots: { invented: {} } }),
    );
    expect(loadReviewSessionState(options).entries[0]?.generationError).toContain('invented');
  });

  it.each([
    ['Rejected', false, ['Button', 'External']],
    ['External', true, ['Button', 'External']],
    ['Rejected', false, undefined],
    ['Button', true, undefined],
  ])('revalidates references to %s against the generation allowlist', (reference, allowed, allowedNames) => {
    const sessionId = newSession();
    const db = openPipelineDb();
    try {
      storeRawComponents(db, sessionId, [
        { ...raw('Button'), slots: [{ name: 'children', isDefault: true }] },
        raw('Rejected'),
      ]);
      db.prepare("UPDATE raw_components SET status = 'rejected' WHERE session_id = ? AND name = ?").run(
        sessionId,
        'Rejected',
      );
      const row = db
        .prepare('SELECT component_id FROM raw_components WHERE session_id = ? AND name = ?')
        .get(sessionId, 'Button') as { component_id: string };
      storeGenerationReviewDraft(db, sessionId, row.component_id, {
        entry: { ...entry, $slots: { children: { $allowedComponents: [reference] } } },
        error: 'Original validation error',
        agentOutput: '',
        ...(allowedNames ? { allowedComponentNames: allowedNames } : {}),
      });
    } finally {
      db.close();
    }
    const button = loadReviewSessionState({ extractSessionId: sessionId }).entries.find((c) => c.key === 'Button');
    if (allowed) expect(button?.generationError).toBeUndefined();
    else expect(button?.generationError).toContain('Rejected');
  });

  describe('review edits and metadata', () => {
    it('marks a slot child that names no component as unresolved, in the editor and after a save', () => {
      const sessionId = newSession();
      seed(sessionId, ['Button', 'Card']);
      const typo = { ...entry, $slots: { children: { $allowedComponents: ['Buton'] } } };
      const card = (value: CDFComponentEntry): CdfReviewEntry => ({ ...ref('Card'), entry: value, status: 'accepted' });
      const warning = (value: CDFComponentEntry) =>
        reviewApi.refreshGeneratedReviewWarnings(sessionId, [card(value)])[0]?.generationError;
      expect(warning(typo)).toContain('Unresolved $allowedComponents reference(s): Buton');
      reviewApi.saveGeneratedReviewComponent(sessionId, ref('Card'), typo);
      const reloaded = loadReviewSessionState({ extractSessionId: sessionId }).entries.find((c) => c.key === 'Card');
      expect(reloaded?.generationError).toContain('Buton');
      const fixed = { ...entry, $slots: { children: { $allowedComponents: ['Button'] } } };
      expect(warning(fixed)).toBeUndefined();
    });

    it('flags a slot child naming a scope-rejected component and accepts one naming a space component', () => {
      const sessionId = newSession();
      seed(sessionId, ['Card', 'Dropped']);
      const db = openPipelineDb();
      try {
        db.prepare("UPDATE raw_components SET status = 'rejected' WHERE session_id = ? AND name = ?").run(
          sessionId,
          'Dropped',
        );
        replaceRemoteEntities(db, sessionId, spaceWithComponents(['hero-id']));
      } finally {
        db.close();
      }
      const warning = (child: string) =>
        reviewApi.refreshGeneratedReviewWarnings(sessionId, [
          {
            ...ref('Card'),
            entry: { ...entry, $slots: { children: { $allowedComponents: [child] } } },
            status: 'accepted',
          },
        ])[0]?.generationError;
      expect(warning('Dropped')).toContain('Unresolved $allowedComponents reference(s): Dropped');
      expect(warning('hero-id')).toBeUndefined();
    });

    it('parses and persists a draft through the backend, preserving other components', () => {
      const sessionId = newSession();
      seed(sessionId, ['Button', 'Card']);
      const edited = { ...entry, $description: 'Updated' };
      expect(reviewApi.saveGeneratedReviewDraft(sessionId, ref('Button'), JSON.stringify({ Button: edited }))).toEqual(
        edited,
      );
      const db = openPipelineDb();
      try {
        expect(loadCDFComponents(db, sessionId).find((item) => item.key === 'Button')?.entry.$description).toBe(
          'Updated',
        );
        expect(
          loadCDFComponents(db, sessionId).find((item) => item.key === 'Card')?.entry.$description,
        ).toBeUndefined();
      } finally {
        db.close();
      }
    });

    it('rejects an invalid draft without changing the stored definition', () => {
      const sessionId = newSession();
      seed(sessionId, ['Button']);
      expect(() => reviewApi.saveGeneratedReviewDraft(sessionId, ref('Button'), '{"$type":"token"}')).toThrow(
        'Invalid CDF entry',
      );
      const result = loadReviewSessionState({ extractSessionId: sessionId });
      expect(result.entries[0]?.entry).toEqual(entry);
    });

    it('returns missing metadata as null without exposing a database handle', () => {
      expect(reviewApi.loadGeneratedReviewMetadata(newSession(), idOf('Missing'))).toEqual({
        metadata: null,
        rationale: null,
      });
    });

    it('reviews, edits and finalizes two same-name components separately', () => {
      const sessionId = newSession();
      const sources = ['src/Button.tsx', 'src/legacy/Button.tsx'];
      const db = openPipelineDb();
      try {
        storeRawComponents(
          db,
          sessionId,
          sources.map((source) => ({ ...raw('Button'), source })),
        );
        storeCDFComponents(
          db,
          sessionId,
          sources.map((source) => ({ componentId: deriveComponentId('Button', source), key: 'Button', entry })),
        );
      } finally {
        db.close();
      }
      const [primary, legacy] = loadReviewSessionState({ extractSessionId: sessionId }).entries;
      expect([primary?.componentId, legacy?.componentId]).toEqual(
        sources.map((source) => deriveComponentId('Button', source)),
      );

      reviewApi.saveGeneratedReviewDraft(sessionId, legacy!, JSON.stringify({ ...entry, $description: 'Legacy' }));
      finalizeReviewSession(sessionId, [
        { ...primary!, status: 'accepted' },
        { ...legacy!, status: 'rejected' },
      ]);

      const check = openPipelineDb();
      try {
        expect(loadCDFComponents(check, sessionId).map((row) => [row.componentId, row.entry.$description])).toEqual([
          [primary!.componentId, undefined],
        ]);
        expect(
          check
            .prepare('SELECT component_id, status, description FROM raw_components WHERE session_id = ? ORDER BY rowid')
            .all(sessionId)
            .map((row) => ({ ...row })),
        ).toEqual([
          { component_id: primary!.componentId, status: 'generated', description: null },
          { component_id: legacy!.componentId, status: 'generate-rejected', description: 'Legacy' },
        ]);
      } finally {
        check.close();
      }
    });

    it('refreshes and persists cycles while excluding rejected components', () => {
      const sessionId = newSession();
      const a = {
        ...review('A', 'accepted'),
        entry: { ...entry, $slots: { children: { $allowedComponents: ['B'] } } },
      };
      const b = {
        ...review('B', 'accepted'),
        entry: { ...entry, $slots: { children: { $allowedComponents: ['A'] } } },
      };
      const cycles = reviewApi.refreshGeneratedReviewCycles(sessionId, [a, b]);
      expect(cycles).toHaveLength(1);
      expect(cycles[0]?.suggestedBreak).not.toBeNull();
      expect(loadReviewSessionState({ extractSessionId: sessionId }).slotCycles).toEqual(cycles);
      expect(reviewApi.refreshGeneratedReviewCycles(sessionId, [a, { ...b, status: 'rejected' }])).toEqual([]);
      expect(loadReviewSessionState({ extractSessionId: sessionId }).slotCycles).toEqual([]);
    });
  });
});
