import { describe, expect, it } from 'vitest';
import type { MapTokenPropCall } from '../../../../../agents/types/tool-calls.js';
import {
  openPipelineDb,
  getOrCreateSession,
  loadRawComponents,
  storeRawComponents,
} from '../../../../../persistence/src/session/repositories/db.js';
import {
  loadRemoteEntities,
  replaceRemoteEntities,
} from '../../../../../persistence/src/session/repositories/remote-entities.js';
import { bindRemoteComponents } from '../../../../../persistence/src/session/services/component-identity.js';
import { spaceWithComponents } from '../../../../../../test/helpers/space-entities.js';
import { applyMapTokenPropCalls } from '../../../src/controller/map-tokens/apply-map-token-prop-calls.js';
import type { RawComponentDefinition } from '../../../../extraction/src/types/component.js';

function seedComponentWithTokenProp(
  db: ReturnType<typeof openPipelineDb>,
  sessionId: string,
  componentName: string,
  propName: string,
  tokenKind: string,
  sources = ['src/x.tsx'],
) {
  storeRawComponents(
    db,
    sessionId,
    sources.map(
      (source): RawComponentDefinition => ({
        name: componentName,
        source,
        framework: 'react',
        props: [{ name: propName, type: 'string', required: false }],
        slots: [],
      }),
    ),
  );
  db.prepare("UPDATE raw_components SET status = 'generated' WHERE session_id = ?").run(sessionId);
  db.prepare(
    `UPDATE raw_props SET cdf_type = 'token', cdf_category = 'design', cdf_token_kind = ?
      WHERE session_id = ? AND name = ?`,
  ).run(tokenKind, sessionId, propName);
  const ids = (
    db.prepare('SELECT component_id FROM raw_components WHERE session_id = ? ORDER BY rowid').all(sessionId) as Array<{
      component_id: string;
    }>
  ).map((row) => row.component_id);
  return ids[0]!;
}

function seedToken(db: ReturnType<typeof openPipelineDb>, sessionId: string, path: string, type: string) {
  db.prepare(
    `INSERT INTO raw_tokens (session_id, path, type, value)
     VALUES (?, ?, ?, '')`,
  ).run(sessionId, path, type);
}

describe('applyMapTokenPropCalls', () => {
  it('finds a bound component by the space id it exports under', () => {
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, undefined, undefined, { command: 'map tokens' });
      seedComponentWithTokenProp(db, sessionId, 'Button', 'color', 'color');
      seedToken(db, sessionId, 'colors.brand.primary', 'color');
      replaceRemoteEntities(db, sessionId, spaceWithComponents(['button']));
      bindRemoteComponents(
        db,
        sessionId,
        loadRawComponents(db, sessionId),
        loadRemoteEntities(db, sessionId)!.components,
      );

      const calls: MapTokenPropCall[] = [
        { tool: 'map_token_prop', component: 'button', prop: 'color', token_allowed: ['colors.brand.primary'] },
      ];
      expect(applyMapTokenPropCalls(db, sessionId, calls, [])).toMatchObject({ applied: 1, warnings: [] });
    } finally {
      db.close();
    }
  });

  it('applies each call to the one same-name component that exports under its key', () => {
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, undefined, undefined, { command: 'map tokens' });
      seedComponentWithTokenProp(db, sessionId, 'Button', 'color', 'color', [
        'src/legacy/Button.tsx',
        'src/Button.tsx',
        'src/forms/Button.tsx',
      ]);
      const id = (source: string) =>
        (
          db
            .prepare('SELECT component_id FROM raw_components WHERE session_id = ? AND source = ?')
            .get(sessionId, source) as { component_id: string }
        ).component_id;
      const plain = id('src/Button.tsx');
      const forms = id('src/forms/Button.tsx');
      db.prepare("UPDATE raw_components SET status = 'generate-rejected' WHERE session_id = ? AND source = ?").run(
        sessionId,
        'src/legacy/Button.tsx',
      );
      seedToken(db, sessionId, 'colors.brand.primary', 'color');
      seedToken(db, sessionId, 'colors.brand.secondary', 'color');
      bindRemoteComponents(
        db,
        sessionId,
        loadRawComponents(db, sessionId).filter((component) => component.source !== 'src/legacy/Button.tsx'),
        [],
      );

      const calls: MapTokenPropCall[] = [
        { tool: 'map_token_prop', component: 'Button', prop: 'color', token_allowed: ['colors.brand.primary'] },
        { tool: 'map_token_prop', component: 'FormsButton', prop: 'color', token_allowed: ['colors.brand.secondary'] },
      ];
      expect(applyMapTokenPropCalls(db, sessionId, calls, [])).toMatchObject({ applied: 2, warnings: [] });
      expect(
        db
          .prepare('SELECT component_id, path FROM raw_prop_token_paths WHERE session_id = ? ORDER BY path')
          .all(sessionId)
          .map((row) => ({ ...row })),
      ).toEqual([
        { component_id: plain, path: 'colors.brand.primary' },
        { component_id: forms, path: 'colors.brand.secondary' },
      ]);
    } finally {
      db.close();
    }
  });

  it('writes allowed token paths for a valid call', () => {
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, undefined, undefined, { command: 'map tokens' });
      const componentId = seedComponentWithTokenProp(db, sessionId, 'Button', 'color', 'color');
      seedToken(db, sessionId, 'colors.brand.primary', 'color');

      const calls: MapTokenPropCall[] = [
        { tool: 'map_token_prop', component: 'Button', prop: 'color', token_allowed: ['colors.brand.primary'] },
      ];
      const result = applyMapTokenPropCalls(db, sessionId, calls, []);
      expect(result.applied).toBe(1);
      expect(result.warnings).toEqual([]);

      const paths = db
        .prepare(
          `SELECT path FROM raw_prop_token_paths
            WHERE session_id = ? AND component_id = ? AND prop_name = ?
            ORDER BY position`,
        )
        .all(sessionId, componentId, 'color') as Array<{ path: string }>;
      expect(paths.map((p) => p.path)).toEqual(['colors.brand.primary']);
    } finally {
      db.close();
    }
  });

  it('skips when the token kind does not match the prop kind', () => {
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, undefined, undefined, { command: 'map tokens' });
      seedComponentWithTokenProp(db, sessionId, 'Button', 'color', 'color');
      seedToken(db, sessionId, 'spacing.md', 'dimension');

      const calls: MapTokenPropCall[] = [
        { tool: 'map_token_prop', component: 'Button', prop: 'color', token_allowed: ['spacing.md'] },
      ];
      const result = applyMapTokenPropCalls(db, sessionId, calls, []);
      expect(result.applied).toBe(0);
      expect(result.warnings.some((w) => w.includes('dropped'))).toBe(true);
    } finally {
      db.close();
    }
  });

  it('skips unknown components with a warning', () => {
    const db = openPipelineDb(':memory:');
    try {
      const { sessionId } = getOrCreateSession(db, undefined, undefined, { command: 'map tokens' });
      const calls: MapTokenPropCall[] = [
        { tool: 'map_token_prop', component: 'Nope', prop: 'color', token_allowed: ['colors.brand.primary'] },
      ];
      const result = applyMapTokenPropCalls(db, sessionId, calls, []);
      expect(result.applied).toBe(0);
      expect(result.warnings[0]).toContain("unknown component 'Nope'");
    } finally {
      db.close();
    }
  });
});
