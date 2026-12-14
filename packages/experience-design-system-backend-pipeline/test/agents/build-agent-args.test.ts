import { describe, expect, it } from 'vitest';
import { buildArgs } from '../../src/agents/helpers/build-agent-args.js';

describe('buildArgs', () => {
  it('grants Claude read access to each readable directory without consuming the prompt', () => {
    const args = buildArgs('claude', 'Generate Card', undefined, false, false, undefined, ['/runs/import-1']);

    expect(args.slice(0, 2)).toEqual(['--print', '--add-dir=/runs/import-1']);
    expect(args.at(-1)).toBe('Generate Card');
  });
});
