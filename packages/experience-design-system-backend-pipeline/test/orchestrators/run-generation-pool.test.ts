import { describe, expect, it, vi } from 'vitest';
import {
  linkGroups,
  runGenerationPool,
  type WaitTurn,
} from '../../src/orchestrators/run-generate-components-session/helpers/run-generation-pool.js';

type Link = readonly [parent: string, child: string];

const groups = (ids: string[], links: Link[]) =>
  linkGroups(ids, links).map((group) => ({
    members: group.members.map((index) => ids[index]),
    children: group.children,
  }));

describe('grouping linked components', () => {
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

describe('running the generation pool', () => {
  type Wait = (child: string) => WaitTurn;
  const start = <R>(
    ids: string[],
    links: Link[],
    concurrency: number,
    worker: (id: string, wait: Wait) => Promise<R>,
    warmUp = false,
  ) =>
    runGenerationPool(ids, linkGroups(ids, links), { concurrency, warmUp }, (id, _index, wait) =>
      worker(id, (child) => wait(ids.indexOf(child))),
    );
  const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

  it('starts a parent before its child ends and returns results in input order', async () => {
    const events: string[] = [];
    const results = await start(['Page', 'Card'], [['Page', 'Card']], 10, async (id) => {
      events.push(`start ${id}`);
      await tick();
      events.push(`end ${id}`);
      return id;
    });
    expect(events.indexOf('start Page')).toBeLessThan(events.indexOf('end Card'));
    expect(results).toEqual(['Page', 'Card']);
  });

  it('frees the slot of a suspended parent and resumes it after the child settles', async () => {
    const events: string[] = [];
    let releaseCard!: () => void;
    const card = new Promise<void>((resolve) => (releaseCard = resolve));
    let turn: WaitTurn | undefined;
    await start(['Page', 'Card', 'Other'], [['Page', 'Card']], 2, async (id, wait) => {
      events.push(`start ${id}`);
      if (id === 'Card') await card;
      if (id === 'Other') releaseCard();
      if (id === 'Page') {
        turn = wait('Card');
        if (turn.state === 'suspended') await turn.resumed;
        events.push('resume Page');
      }
      events.push(`end ${id}`);
    });
    expect(turn?.state).toBe('suspended');
    expect(events).toEqual([
      'start Card',
      'start Page',
      'start Other',
      'end Other',
      'end Card',
      'resume Page',
      'end Page',
    ]);
  });

  it('answers a settled child at once and releases waiters on a held or failed child', async () => {
    const turns: string[] = [];
    let releaseCard!: () => void;
    const card = new Promise<void>((resolve) => (releaseCard = resolve));
    const results = await start(['Page', 'Card', 'Late'], [['Page', 'Card']], 10, async (id, wait) => {
      if (id === 'Card') {
        await card;
        return 'held';
      }
      if (id === 'Page') {
        const turn = wait('Card');
        turns.push(turn.state);
        releaseCard();
        if (turn.state === 'suspended') await turn.resumed;
        return 'page';
      }
      await card;
      await tick();
      turns.push(wait('Card').state);
      return 'late';
    });
    expect(results).toEqual(['page', 'held', 'late']);
    expect(turns).toEqual(['suspended', 'settled']);
  });

  it('answers a cycle instead of suspending', async () => {
    const turns: Record<string, string> = {};
    let releaseItem!: () => void;
    const item = new Promise<void>((resolve) => (releaseItem = resolve));
    await start(
      ['Menu', 'Item', 'Page', 'Nav'],
      [
        ['Menu', 'Item'],
        ['Item', 'Menu'],
        ['Page', 'Nav'],
      ],
      10,
      async (id, wait) => {
        if (id === 'Menu') turns.Menu = wait('Item').state;
        if (id === 'Nav') {
          await tick();
          turns.Nav = wait('Page').state;
          releaseItem();
        }
        if (id === 'Page') {
          const turn = wait('Nav');
          turns.Page = turn.state;
          if (turn.state === 'suspended') await turn.resumed;
        }
        if (id === 'Item') await item;
      },
    );
    expect(turns).toEqual({ Menu: 'cycle', Page: 'suspended', Nav: 'cycle' });
  });

  it('with a warm-up, starts nothing else until the first component completes', async () => {
    const events: string[] = [];
    await start(
      ['A', 'B', 'C'],
      [],
      10,
      async (id) => {
        events.push(`start ${id}`);
        await tick();
        events.push(`end ${id}`);
      },
      true,
    );
    expect(events.slice(0, 3)).toEqual(['start A', 'end A', 'start B']);
    expect(events.indexOf('start C')).toBeLessThan(events.indexOf('end B'));
  });

  it('releases the pool when the warm-up suspends on a wait', async () => {
    const events: string[] = [];
    await start(
      ['A', 'B'],
      [],
      10,
      async (id, wait) => {
        events.push(`start ${id}`);
        if (id === 'A') {
          const turn = wait('B');
          if (turn.state === 'suspended') await turn.resumed;
        } else await tick();
        events.push(`end ${id}`);
      },
      true,
    );
    expect(events).toEqual(['start A', 'start B', 'end B', 'end A']);
  });

  it('drains the pool after a warm-up that fails', async () => {
    const started: string[] = [];
    const results = await start(
      ['A', 'B', 'C'],
      [],
      10,
      async (id) => {
        started.push(id);
        await tick();
        return id === 'A' ? 'failed' : 'ok';
      },
      true,
    );
    expect(started).toEqual(['A', 'B', 'C']);
    expect(results).toEqual(['failed', 'ok', 'ok']);
  });

  it('drains the pool after a warm-up that times out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const started: string[] = [];
      const pending = start(
        ['A', 'B', 'C'],
        [],
        10,
        async (id) => {
          started.push(id);
          if (id === 'A') await new Promise((resolve) => setTimeout(resolve, 300_000));
          return id === 'A' ? 'timed-out' : 'ok';
        },
        true,
      );
      await vi.advanceTimersByTimeAsync(299_999);
      expect(started).toEqual(['A']);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual(['timed-out', 'ok', 'ok']);
      expect(started).toEqual(['A', 'B', 'C']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs a single component without holding anything', async () => {
    expect(await start(['A'], [], 10, async (id) => id, true)).toEqual(['A']);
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
      await tick();
      active--;
    });
    expect(peak).toBe(2);
    expect(started.slice(0, 2)).toEqual(['Deep', 'Middle']);
  });

  it('rejects the run when a worker throws', async () => {
    const failing = start(['Page', 'Card'], [['Page', 'Card']], 10, async (id, wait) => {
      if (id === 'Card') throw new Error('child broke');
      const turn = wait('Card');
      if (turn.state === 'suspended') await turn.resumed;
    });
    await expect(failing).rejects.toThrow('child broke');
  });

  it('returns nothing for no components', async () => {
    expect(await start([], [], 10, async () => 1)).toEqual([]);
  });
});
