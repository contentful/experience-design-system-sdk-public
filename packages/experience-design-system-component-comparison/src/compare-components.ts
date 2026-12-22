export type PropCategory = 'content' | 'design' | 'state';

export interface ComparedProp {
  key: string;
  type: string;
  category?: PropCategory;
  required?: boolean;
  allowedValues?: readonly unknown[];
}

export interface ComparedSlot {
  key: string;
  required?: boolean;
  children: readonly string[];
}

export interface ComparedComponent {
  props: readonly ComparedProp[];
  slots: readonly ComparedSlot[];
}

export interface Change<T> {
  discovered: T;
  remote: T;
}

export interface PropDifference {
  key: string;
  type: Change<string>;
  category?: Change<PropCategory>;
  required?: Change<boolean>;
  allowedValues?: { added: unknown[]; removed: unknown[] };
}

export interface SlotDifference {
  key: string;
  required?: Change<boolean>;
  children?: { added: string[]; removed: string[] };
}

export interface ComponentDifferences {
  props: { added: ComparedProp[]; removed: ComparedProp[]; matched: PropDifference[] };
  slots: { added: ComparedSlot[]; removed: ComparedSlot[]; changed: SlotDifference[] };
}

function stated<T>(discovered: T | undefined, remote: T | undefined): Change<T> | undefined {
  return discovered === undefined || remote === undefined || discovered === remote ? undefined : { discovered, remote };
}

function setChange<T>(discovered: readonly T[], remote: readonly T[], key: (value: T) => string) {
  const remoteKeys = new Set(remote.map(key));
  const discoveredKeys = new Set(discovered.map(key));
  const added = discovered.filter((value) => !remoteKeys.has(key(value)));
  const removed = remote.filter((value) => !discoveredKeys.has(key(value)));
  return added.length || removed.length ? { added, removed } : undefined;
}

function pair<T extends { key: string }>(discovered: readonly T[], remote: readonly T[]) {
  const remoteByKey = new Map(remote.map((item) => [item.key, item]));
  const discoveredKeys = new Set(discovered.map((item) => item.key));
  return {
    added: discovered.filter((item) => !remoteByKey.has(item.key)),
    removed: remote.filter((item) => !discoveredKeys.has(item.key)),
    matched: discovered.flatMap((item) => {
      const other = remoteByKey.get(item.key);
      return other ? [[item, other] as const] : [];
    }),
  };
}

const without = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;

export function compareComponents(discovered: ComparedComponent, remote: ComparedComponent): ComponentDifferences {
  const props = pair(discovered.props, remote.props);
  const slots = pair(discovered.slots, remote.slots);
  return {
    props: {
      added: props.added,
      removed: props.removed,
      matched: props.matched.map(([mine, theirs]) =>
        without({
          key: mine.key,
          type: { discovered: mine.type, remote: theirs.type },
          category: stated(mine.category, theirs.category),
          required: stated(mine.required, theirs.required),
          allowedValues: setChange(mine.allowedValues ?? [], theirs.allowedValues ?? [], (value) =>
            JSON.stringify(value),
          ),
        }),
      ),
    },
    slots: {
      added: slots.added,
      removed: slots.removed,
      changed: slots.matched.flatMap(([mine, theirs]) => {
        const required = stated(mine.required, theirs.required);
        const children = setChange(mine.children, theirs.children, String);
        return required || children ? [without({ key: mine.key, required, children })] : [];
      }),
    },
  };
}
