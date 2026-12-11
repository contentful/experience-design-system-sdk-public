import { describe, expect, it } from 'vitest';
import {
  buildOwnerInventoryEvidence,
  OWNER_EVIDENCE_CHANNELS,
} from '../../src/agents/prompts/helpers/owner-inventory-evidence.js';
import type { ComponentEvidenceEntry } from '../../src/agents/prompts/helpers/build-component-evidence.js';
const owner = {
  name: 'Panel',
  source: '/src/Panel.tsx',
  sourcePath: '/src/Panel.tsx',
  component_id: 'panel',
  framework: 'react' as const,
  props: [{ name: 'label', type: 'string', required: false }],
  slots: [],
};
const missing: ComponentEvidenceEntry = {
  componentName: 'Panel',
  sourcePath: '/src/Panel.tsx',
  status: 'unavailable',
  facts: null,
};
describe('selected owner evidence inventory', () => {
  it('covers every displaced evidence responsibility without making an inclusion decision', () => {
    const manifest = buildOwnerInventoryEvidence(owner, missing, 0, 'sourceInput', 'a'.repeat(64));
    expect(manifest.channels.map((channel) => channel.channel)).toEqual(OWNER_EVIDENCE_CHANNELS);
    expect(manifest.owner).toEqual({ name: 'Panel', source: '/src/Panel.tsx', componentId: 'panel' });
    expect(manifest).not.toHaveProperty('included');
    expect(manifest).not.toHaveProperty('importable');
    expect(manifest.channels.find((channel) => channel.channel === 'purpose')?.status).toBe('unavailable');
  });
  it('preserves partial coverage without deciding inclusion or exclusion', () => {
    const evidence = {
      ...missing,
      status: 'available',
      facts: {
        schemaVersion: 2,
        sourceObservations: { coverage: 'partial' },
        requiresParent: [{ parent: 'ContextOwner', reason: 'context-throws' }],
      },
    } as unknown as ComponentEvidenceEntry;
    const manifest = buildOwnerInventoryEvidence(owner, evidence, 0, 'sourceInput', null);
    expect(manifest.coverage.observations).toBe('partial');
    expect(manifest.channels.find((channel) => channel.channel === 'purpose')?.status).toBe('partial');
    expect(manifest.channels.find((channel) => channel.channel === 'dependencies')?.status).toBe('partial');
  });
  it('points to captured dependencies and complete input graphs instead of copying them', () => {
    const manifest = buildOwnerInventoryEvidence(owner, missing, 3, 'sourceInput', null);
    expect(manifest.channels.find((channel) => channel.channel === 'inputs')?.reads).toContainEqual({
      operation: 'read',
      pointer: '/components/3/sourceCandidates',
    });
    expect(manifest.channels.find((channel) => channel.channel === 'dependencies')?.reads).toContainEqual({
      operation: 'read',
      pointer: '/componentEvidence/3/facts/sourceClosure',
    });
    expect(manifest.channels.find((channel) => channel.channel === 'purpose')?.reads).toContainEqual({
      operation: 'catalog',
      pointer: '/components/3/definitions',
    });
    expect(JSON.stringify(manifest)).not.toContain('"type":"string"');
  });
  it('binds manifest identity to source and exact owner while remaining deterministic', () => {
    const first = buildOwnerInventoryEvidence(owner, missing, 0, 'sourceInput', 'a'.repeat(64));
    expect(buildOwnerInventoryEvidence(owner, missing, 0, 'sourceInput', 'a'.repeat(64))).toEqual(first);
    expect(
      buildOwnerInventoryEvidence({ ...owner, component_id: 'other' }, missing, 0, 'sourceInput', 'a'.repeat(64))
        .digest,
    ).not.toBe(first.digest);
    expect(buildOwnerInventoryEvidence(owner, missing, 0, 'sourceInput', 'b'.repeat(64)).digest).not.toBe(first.digest);
  });
  it('preserves alternate owner identity and source-root pointers', () => {
    const manifest = buildOwnerInventoryEvidence(
      { ...owner, component_id: undefined, componentId: 'alternate' },
      missing,
      0,
      'source',
      null,
    );
    expect(manifest.owner.componentId).toBe('alternate');
    expect(manifest.channels.find((channel) => channel.channel === 'composition')?.reads).toContainEqual({
      operation: 'read',
      pointer: '/source/observations',
    });
  });
});
