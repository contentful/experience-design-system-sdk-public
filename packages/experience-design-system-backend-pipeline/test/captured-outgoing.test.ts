import { expect, it, vi } from 'vitest';
import { capturedOutgoingClosure } from '../src/source-evidence/captured-outgoing.js';

it('matches ordered fixed-point closure across backward edges, duplicate targets, cycles and unrelated branches', () => {
  let state = 12345;
  const random = () => (state = (state * 16807) % 2147483647);
  for (let fixture = 0; fixture < 30; fixture++) {
    const edges = Array.from({ length: 60 }, (_, ordinal) => ({
      ordinal,
      from: `f${random() % 20}`,
      targetFileId: `f${random() % 20}`,
    }));
    const seeds = new Set(['f0', 'f1']),
      reached = new Set(seeds),
      expected: string[] = [];
    for (let changed = true; changed; ) {
      changed = false;
      for (const edge of edges)
        if (reached.has(edge.from) && !reached.has(edge.targetFileId)) {
          reached.add(edge.targetFileId);
          expected.push(edge.targetFileId);
          changed = true;
        }
    }
    const outgoing = vi.fn((file: string, offset = 0) => {
      const matches = edges.filter((edge) => edge.from === file);
      const entries = matches.slice(offset, offset + 2).map(({ ordinal, targetFileId }) => ({
        ordinal,
        targetFileId,
        recordId: String(ordinal),
        outcome: 'resolved',
      }));
      return {
        offset,
        total: matches.length,
        entries,
        nextOffset: offset + entries.length < matches.length ? offset + entries.length : null,
      };
    });
    expect([...capturedOutgoingClosure({ outgoing }, seeds)]).toEqual(expected);
    expect(new Set(outgoing.mock.calls.map(([file]) => file))).toEqual(reached);
  }
});

it('stops traversing when cancelled between yielded targets', () => {
  const controller = new AbortController();
  const outgoing = vi.fn((file: string, offset = 0) => ({
    offset,
    total: 1,
    nextOffset: null,
    entries: [{ ordinal: Number(file), recordId: file, outcome: 'resolved', targetFileId: String(Number(file) + 1) }],
  }));
  const closure = capturedOutgoingClosure({ outgoing }, new Set(['0']), controller.signal);
  expect(closure.next().value).toBe('1');
  controller.abort(new Error('stop traversal'));
  expect(() => closure.next()).toThrow('stop traversal');
  expect(outgoing.mock.calls.map(([file]) => file)).toEqual(['0', '1']);
});
