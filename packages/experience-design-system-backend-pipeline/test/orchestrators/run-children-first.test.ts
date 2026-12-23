import { describe, expect, it } from 'vitest';
import {
  childrenFirstGroups,
  runChildrenFirst,
} from '../../src/orchestrators/run-generate-components-session/helpers/run-children-first.js';

type Link = readonly [parent: string, child: string];

const groups = (ids: string[], links: Link[]) =>
  childrenFirstGroups(ids, links).map((group) => ({
    members: group.members.map((index) => ids[index]),
    children: group.children,
  }));

describe('ordering components children first', () => {
  it('puts each link of a chain after the one it holds', () => {
    expect(
      groups(
        ['Page', 'Card', 'Item'],
        [
          ['Page', 'Card'],
          ['Card', 'Item'],
        ],
      ),
    ).toEqual([
      { members: ['Item'], children: [] },
      { members: ['Card'], children: [0] },
      { members: ['Page'], children: [1] },
    ]);
  });

  it('runs both sides of a diamond before its top and after its bottom', () => {
    const order = groups(
      ['Top', 'Left', 'Right', 'Bottom'],
      [
        ['Top', 'Left'],
        ['Top', 'Right'],
        ['Left', 'Bottom'],
        ['Right', 'Bottom'],
      ],
    );
    expect(order[0]).toEqual({ members: ['Bottom'], children: [] });
    expect(
      order
        .slice(1, 3)
        .map((group) => group.members[0])
        .sort(),
    ).toEqual(['Left', 'Right']);
    expect(order[3]).toEqual({ members: ['Top'], children: [1, 2] });
  });

  it('keeps a cycle together as one group after what it holds', () => {
    expect(
      groups(
        ['Menu', 'Item', 'Icon', 'Nav'],
        [
          ['Menu', 'Item'],
          ['Item', 'Menu'],
          ['Item', 'Icon'],
          ['Nav', 'Menu'],
          ['Icon', 'Icon'],
        ],
      ),
    ).toEqual([
      { members: ['Icon'], children: [] },
      { members: ['Menu', 'Item'], children: [0] },
      { members: ['Nav'], children: [1] },
    ]);
  });

  it('ignores links to components outside the run', () => {
    expect(groups(['Card'], [['Card', 'remote:card']])).toEqual([{ members: ['Card'], children: [] }]);
  });
});

describe('running components children first', () => {
  const start = <R>(ids: string[], links: Link[], concurrency: number, worker: (id: string) => Promise<R>) =>
    runChildrenFirst(ids, childrenFirstGroups(ids, links), concurrency, worker);

  const run = async (ids: string[], links: Link[], concurrency: number, fail: string[] = []) => {
    const events: string[] = [];
    const results = await start(ids, links, concurrency, async (id) => {
      events.push(`start ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
      events.push(`end ${id}`);
      return fail.includes(id) ? `${id} failed` : id;
    });
    return { events, results };
  };

  it('starts a parent only after all its children end and returns results in input order', async () => {
    const { events, results } = await run(
      ['Page', 'Card', 'Item', 'Badge'],
      [
        ['Page', 'Card'],
        ['Card', 'Item'],
        ['Card', 'Badge'],
      ],
      10,
    );
    expect(results).toEqual(['Page', 'Card', 'Item', 'Badge']);
    expect(events.indexOf('start Card')).toBeGreaterThan(events.indexOf('end Item'));
    expect(events.indexOf('start Card')).toBeGreaterThan(events.indexOf('end Badge'));
    expect(events.indexOf('start Page')).toBeGreaterThan(events.indexOf('end Card'));
  });

  it('starts a parent as soon as its own children end, without waiting for unrelated components', async () => {
    const events: string[] = [];
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => (releaseSlow = resolve));
    const results = await start(['Parent', 'Child', 'Slow'], [['Parent', 'Child']], 10, async (id) => {
      events.push(`start ${id}`);
      if (id === 'Slow') await slow;
      else await new Promise((resolve) => setTimeout(resolve, 1));
      if (id === 'Parent') releaseSlow();
      events.push(`end ${id}`);
      return id;
    });
    expect(results).toEqual(['Parent', 'Child', 'Slow']);
    expect(events.indexOf('start Parent')).toBeLessThan(events.indexOf('end Slow'));
  });

  it('releases the parent of a child that fails', async () => {
    const { events, results } = await run(['Page', 'Card'], [['Page', 'Card']], 10, ['Card']);
    expect(results).toEqual(['Page', 'Card failed']);
    expect(events).toEqual(['start Card', 'end Card', 'start Page', 'end Page']);
  });

  it('starts the members of a cycle together', async () => {
    const { events } = await run(
      ['Menu', 'Item'],
      [
        ['Menu', 'Item'],
        ['Item', 'Menu'],
      ],
      10,
    );
    expect(events.slice(0, 2).sort()).toEqual(['start Item', 'start Menu']);
  });

  it('keeps to the concurrency and starts the child with the longest chain above it first', async () => {
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const links: Link[] = [
      ['Top', 'Middle'],
      ['Middle', 'Deep'],
    ];
    await start(['A', 'B', 'C', 'Top', 'Middle', 'Deep'], links, 2, async (id) => {
      started.push(id);
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
    });
    expect(peak).toBe(2);
    expect(started[0]).toBe('Deep');
  });

  it('rejects when a worker throws', async () => {
    const failing = start(['A'], [], 1, async () => {
      throw new Error('boom');
    });
    await expect(failing).rejects.toThrow('boom');
  });

  it('rejects the run without starting the parent when a child throws', async () => {
    const started: string[] = [];
    const failing = start(['Page', 'Card'], [['Page', 'Card']], 10, async (id) => {
      started.push(id);
      if (id === 'Card') throw new Error('child broke');
      return id;
    });
    await expect(failing).rejects.toThrow('child broke');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toEqual(['Card']);
  });

  it('returns nothing for no components', async () => {
    expect(await start([], [], 10, async () => 1)).toEqual([]);
  });
});
