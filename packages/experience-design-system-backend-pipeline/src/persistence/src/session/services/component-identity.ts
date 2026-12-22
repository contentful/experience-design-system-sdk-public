import { createHash } from 'node:crypto';
import { readGenerationReviewDraft } from '../repositories/generation-review-drafts.js';
import { remoteComponentId, remoteSysId, remoteSysIdSql } from '../repositories/components.js';
import {
  exportKeySql,
  replaceRemoteBindings,
  type HeldBinding,
  type NameQualifier,
  type RemoteBinding,
} from '../repositories/remote-bindings.js';
import { withTransaction } from '../repositories/shared/with-transaction.js';
import type { ExistingComponent } from '../../../../steps/generation/src/types/existing-entities.js';
import type { DatabaseSync } from 'node:sqlite';

/** Exact matches win; ambiguous case matches and local collisions retain their generated IDs. */
export function resolveComponentIds(
  generatedIds: readonly string[],
  existingIds: readonly string[],
): Map<string, string> {
  const generated = [...new Set(generatedIds)];
  const existing = [...new Set(existingIds)];
  return new Map(
    generated.map((id) => {
      const matches = existing.filter((candidate) => candidate.toLowerCase() === id.toLowerCase());
      const collision = generated.some((candidate) => candidate !== id && candidate.toLowerCase() === id.toLowerCase());
      return [id, !existing.includes(id) && matches.length === 1 && !collision ? matches[0]! : id];
    }),
  );
}

export interface BindableComponent {
  component_id: string;
  name: string;
  source: string;
  props: ReadonlyArray<{ name: string }>;
  slots: ReadonlyArray<{ name: string }>;
}

export interface RemoteBindingPlan {
  bindings: RemoteBinding[];
  held: HeldBinding[];
}

interface Side {
  id: string;
  name: string;
  shape: ReadonlySet<string>;
}

type Score = readonly [exact: number, shape: number];

const shapeOf = (props: Iterable<string>, slots: Iterable<string>): Set<string> =>
  new Set([...[...props].map((name) => `p:${name}`), ...[...slots].map((name) => `s:${name}`)]);

function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const key of a) if (b.has(key)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

const compare = (a: Score, b: Score): number => a[0] - b[0] || a[1] - b[1];

function best<T>(options: readonly T[], score: (option: T) => Score): { top: T[]; unique: boolean } {
  let top: T[] = [];
  let high: Score | undefined;
  for (const option of options) {
    const value = score(option);
    const order = high === undefined ? 1 : compare(value, high);
    if (order > 0) [top, high] = [[option], value];
    else if (order === 0) top.push(option);
  }
  return { top, unique: top.length === 1 };
}

function matchGroup(locals: Side[], remotes: Side[], plan: RemoteBindingPlan): void {
  if (locals.length === 1 && remotes.length === 1) {
    plan.bindings.push({ componentId: locals[0]!.id, remoteComponentId: remotes[0]!.id, basis: 'name' });
    return;
  }
  const score = (local: Side, remote: Side): Score => [
    local.name === remote.name ? 1 : 0,
    similarity(local.shape, remote.shape),
  ];
  const exactOnly = (local: Side, remote: Side): Score => [score(local, remote)[0], 0];
  let openLocals = [...locals];
  let openRemotes = [...remotes];
  for (;;) {
    const pairs = openLocals.flatMap((local) => {
      const choice = best(openRemotes, (remote) => score(local, remote));
      const remote = choice.top[0]!;
      const back = best(openLocals, (other) => score(other, remote));
      return choice.unique && back.unique && back.top[0] === local ? [{ local, remote }] : [];
    });
    if (pairs.length === 0) break;
    for (const { local, remote } of pairs) {
      const byName =
        best(openRemotes, (other) => exactOnly(local, other)).unique &&
        best(openLocals, (other) => exactOnly(other, remote)).unique;
      plan.bindings.push({ componentId: local.id, remoteComponentId: remote.id, basis: byName ? 'name' : 'shape' });
    }
    const bound = new Set(pairs.flatMap(({ local, remote }) => [local, remote]));
    openLocals = openLocals.filter((local) => !bound.has(local));
    openRemotes = openRemotes.filter((remote) => !bound.has(remote));
    if (openLocals.length === 0 || openRemotes.length === 0) return;
  }
  for (const local of openLocals) {
    const tied = new Set(best(openRemotes, (remote) => score(local, remote)).top);
    for (const remote of openRemotes)
      if (tied.has(remote) || best(openLocals, (other) => score(other, remote)).top.includes(local))
        plan.held.push({ componentId: local.id, remoteComponentId: remote.id });
  }
}

export interface QualifiableComponent {
  component_id: string;
  name: string;
  source: string;
}

const pascal = (text: string): string =>
  text
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join('');

function folders(component: QualifiableComponent): string[] {
  const dirs = component.source.split(/[\\/]/).slice(0, -1).filter(Boolean);
  while (dirs.length > 0 && dirs.at(-1)!.toLowerCase() === component.name.toLowerCase()) dirs.pop();
  return dirs;
}

const folderSuffix = (dirs: readonly string[], depth: number): string => pascal(dirs.slice(-depth).join('-'));

function folderQualifiers(group: readonly QualifiableComponent[]): Map<QualifiableComponent, string | undefined> {
  const all = group.map(folders);
  let shared = 0;
  while (all.every((dirs) => dirs.length > shared && dirs[shared] === all[0]![shared])) shared++;
  const dirs = new Map(group.map((component, index) => [component, all[index]!.slice(shared)]));
  const distinct = (component: QualifiableComponent): string | undefined => {
    const own = dirs.get(component)!;
    for (let depth = 1; depth <= own.length; depth++) {
      const suffix = folderSuffix(own, depth);
      if (suffix && group.every((other) => other === component || folderSuffix(dirs.get(other)!, depth) !== suffix))
        return suffix;
    }
    return undefined;
  };
  return new Map(group.map((component) => [component, distinct(component)]));
}

function parentQualifiers(
  open: readonly QualifiableComponent[],
  parentsOf: (componentId: string) => readonly string[],
): Map<QualifiableComponent, string | undefined> {
  const parents = new Map(open.map((component) => [component, [...new Set(parentsOf(component.component_id))].sort()]));
  return new Map(
    open.map((component) => {
      const shared = new Set(open.filter((other) => other !== component).flatMap((other) => parents.get(other)!));
      const own = parents.get(component)!;
      const parent = own.find((name) => !shared.has(name)) ?? own[0];
      return [component, parent === undefined ? undefined : pascal(parent) || undefined];
    }),
  );
}

function hashQualifier(componentId: string, isTaken: (qualifier: string) => boolean): string {
  const letters = [...createHash('sha256').update(componentId).digest('hex')]
    .map((digit) => String.fromCharCode(97 + parseInt(digit, 16)))
    .join('');
  let length = 6;
  while (length < letters.length && isTaken(letters[0]!.toUpperCase() + letters.slice(1, length))) length++;
  return letters[0]!.toUpperCase() + letters.slice(1, length);
}

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const byDepthThenId = (a: QualifiableComponent, b: QualifiableComponent): number =>
  a.source.split(/[\\/]/).length - b.source.split(/[\\/]/).length || compareIds(a.component_id, b.component_id);

const MAX_EXPORT_KEY_LENGTH = 64;

const remoteSide = (remote: ExistingComponent): Side => ({
  id: remoteComponentId(remote.sys.id),
  name: remote.sys.id,
  shape: shapeOf(
    [...remote.contentProperties, ...remote.designProperties].map((property) => property.id),
    remote.slots.map((slot) => slot.id),
  ),
});

const localSide = (local: BindableComponent): Side => ({
  id: local.component_id,
  name: local.name,
  shape: shapeOf(
    local.props.map((prop) => prop.name),
    local.slots.map((slot) => slot.name),
  ),
});

function previousKeys(
  component: QualifiableComponent,
  parentsOf: (componentId: string) => readonly string[],
): string[] {
  const room = MAX_EXPORT_KEY_LENGTH - component.name.length;
  const dirs = folders(component);
  const qualifiers = [
    ...dirs.map((_, index) => folderSuffix(dirs, index + 1).slice(0, room)),
    ...parentsOf(component.component_id).map((parent) => pascal(parent).slice(0, room)),
    hashQualifier(component.component_id, () => false),
  ];
  return [...new Set(qualifiers.filter(Boolean).map((qualifier) => (qualifier + component.name).toLowerCase()))];
}

interface Group {
  locals: Side[];
  remotes: Side[];
}

function previousKeyGroups(
  locals: readonly BindableComponent[],
  remotes: ReadonlyMap<string, Side[]>,
  parentsOf: (componentId: string) => readonly string[],
): Group[] {
  const groupOf = new Map<Side, Group>();
  for (const local of locals) {
    const matches = previousKeys(local, parentsOf).flatMap((key) => remotes.get(key) ?? []);
    if (matches.length === 0) continue;
    const group: Group = { locals: [localSide(local)], remotes: [] };
    for (const remote of matches) {
      const existing = groupOf.get(remote);
      if (existing === group) continue;
      if (existing) {
        group.locals.push(...existing.locals);
        group.remotes.push(...existing.remotes);
        for (const member of existing.remotes) groupOf.set(member, group);
      } else {
        group.remotes.push(remote);
        groupOf.set(remote, group);
      }
    }
  }
  return [...new Set(groupOf.values())];
}

export function planRemoteBindings(
  locals: readonly BindableComponent[],
  remotes: readonly ExistingComponent[],
  parentsOf: (componentId: string) => readonly string[] = () => [],
): RemoteBindingPlan {
  const plan: RemoteBindingPlan = { bindings: [], held: [] };
  const localNames = new Set(locals.map((local) => local.name.toLowerCase()));
  const unnamed = new Map<string, Side[]>();
  for (const remote of remotes) {
    const key = remote.sys.id.toLowerCase();
    if (!localNames.has(key)) unnamed.set(key, [...(unnamed.get(key) ?? []), remoteSide(remote)]);
  }
  const matched = new Set<string>();
  if (unnamed.size > 0)
    for (const group of previousKeyGroups(locals, unnamed, parentsOf)) {
      matchGroup(group.locals, group.remotes, plan);
      for (const side of [...group.locals, ...group.remotes]) matched.add(side.id);
    }
  const groups = new Map<string, Group>();
  for (const remote of remotes) {
    const side = remoteSide(remote);
    if (matched.has(side.id)) continue;
    const key = remote.sys.id.toLowerCase();
    const group = groups.get(key) ?? { locals: [], remotes: [] };
    group.remotes.push(side);
    groups.set(key, group);
  }
  for (const local of locals)
    if (!matched.has(local.component_id)) groups.get(local.name.toLowerCase())?.locals.push(localSide(local));
  for (const group of groups.values()) if (group.locals.length > 0) matchGroup(group.locals, group.remotes, plan);
  return plan;
}

export function planNameQualifiers(
  locals: readonly QualifiableComponent[],
  bindings: readonly RemoteBinding[],
  parentsOf: (componentId: string) => readonly string[],
  remoteIds: Iterable<string> = [],
): NameQualifier[] {
  const bound = new Map(bindings.map((binding) => [binding.componentId, remoteSysId(binding.remoteComponentId)]));
  const groups = new Map<string, QualifiableComponent[]>();
  for (const component of locals) {
    const key = bound.get(component.component_id) ?? component.name;
    const group = groups.get(key);
    if (group) group.push(component);
    else groups.set(key, [component]);
  }
  const taken = new Set([...groups.keys(), ...remoteIds].map((key) => key.toLowerCase()));
  const isTaken = (qualifier: string, key: string) => taken.has((qualifier + key).toLowerCase());
  const take = (qualifier: string, key: string) => taken.add((qualifier + key).toLowerCase());
  const qualifiers: NameQualifier[] = [];
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key)!.sort(byDepthThenId);
    if (group.length < 2) continue;
    const holder = group.find((component) => bound.has(component.component_id)) ?? group[0]!;
    let open = group.filter((component) => component !== holder);
    const folderTier = folderQualifiers(group);
    const tiers = [() => folderTier, () => parentQualifiers(open, parentsOf)];
    for (const tier of tiers) {
      if (open.length === 0) break;
      const room = MAX_EXPORT_KEY_LENGTH - key.length;
      const candidates = new Map(
        [...tier()].map(([component, qualifier]) => [component, qualifier?.slice(0, room) || undefined]),
      );
      const counts = new Map<string, number>();
      for (const component of open) {
        const qualifier = candidates.get(component)?.toLowerCase();
        if (qualifier !== undefined) counts.set(qualifier, (counts.get(qualifier) ?? 0) + 1);
      }
      open = open.filter((component) => {
        const qualifier = candidates.get(component);
        if (qualifier === undefined || counts.get(qualifier.toLowerCase()) !== 1 || isTaken(qualifier, key))
          return true;
        take(qualifier, key);
        qualifiers.push({ componentId: component.component_id, qualifier });
        return false;
      });
    }
    for (const component of open) {
      const qualifier = hashQualifier(component.component_id, (candidate) => isTaken(candidate, key));
      take(qualifier, key);
      qualifiers.push({ componentId: component.component_id, qualifier });
    }
  }
  return qualifiers.sort((a, b) => compareIds(a.componentId, b.componentId));
}

function sessionParents(db: DatabaseSync, sessionId: string): Map<string, string[]> {
  const rows = db
    .prepare(
      `SELECT DISTINCT l.child_id, COALESCE(p.name, ${remoteSysIdSql('l.parent_id')}) AS name
       FROM component_links l
       LEFT JOIN raw_components p ON p.session_id = l.session_id AND p.component_id = l.parent_id
       WHERE l.session_id = ? AND l.decided_by = 'host' AND l.parent_id <> l.child_id`,
    )
    .all(sessionId) as Array<{ child_id: string; name: string }>;
  const parents = new Map<string, string[]>();
  for (const { child_id, name } of rows) {
    const list = parents.get(child_id);
    if (list) list.push(name);
    else parents.set(child_id, [name]);
  }
  return parents;
}

export interface ExportNamePlan extends RemoteBindingPlan {
  qualifiers: NameQualifier[];
  exportKeys: Map<string, string>;
}

export function bindRemoteComponents(
  db: DatabaseSync,
  sessionId: string,
  locals: readonly BindableComponent[],
  remotes: readonly ExistingComponent[],
): ExportNamePlan {
  let parents: Map<string, string[]> | undefined;
  const parentsOf = (componentId: string): readonly string[] => {
    parents ??= sessionParents(db, sessionId);
    return parents.get(componentId) ?? [];
  };
  const plan = planRemoteBindings(locals, remotes, parentsOf);
  const qualifiers = planNameQualifiers(
    locals,
    plan.bindings,
    parentsOf,
    remotes.map((remote) => remote.sys.id),
  );
  replaceRemoteBindings(db, sessionId, plan.bindings, plan.held, qualifiers);
  const exportKeys = new Map(
    (
      db
        .prepare(`SELECT c.component_id, ${exportKeySql('c')} AS key FROM raw_components c WHERE c.session_id = ?`)
        .all(sessionId) as Array<{ component_id: string; key: string }>
    ).map((row) => [row.component_id, row.key]),
  );
  return { ...plan, qualifiers, exportKeys };
}

export function alignComponentIds(db: DatabaseSync, sessionId: string, existingIds: readonly string[]): void {
  const components = db
    .prepare(
      `SELECT c.name, c.component_id, c.cdf_schema, ${exportKeySql('c')} AS key FROM raw_components c WHERE c.session_id = ?`,
    )
    .all(sessionId) as {
    name: string;
    component_id: string;
    cdf_schema: string | null;
    key: string;
  }[];
  const keys = new Map<string, string | null>();
  for (const { name, key } of components) keys.set(name, keys.has(name) ? null : key);
  const resolveReference = (name: string): string => {
    const key = keys.get(name);
    if (key !== undefined) return key ?? name;
    return resolveComponentIds([name], existingIds).get(name)!;
  };
  const updateDraft = db.prepare('UPDATE raw_components SET cdf_schema = ? WHERE session_id = ? AND component_id = ?');
  withTransaction(db, () => {
    for (const component of components) {
      const draft = readGenerationReviewDraft(component.cdf_schema);
      if (!draft) continue;
      for (const slot of Object.values(draft.entry.$slots ?? {})) {
        if (Array.isArray(slot.$allowedComponents))
          slot.$allowedComponents = slot.$allowedComponents.map((name) =>
            typeof name === 'string' ? resolveReference(name) : name,
          );
      }
      if (draft.allowedComponentNames)
        draft.allowedComponentNames = [...new Set(draft.allowedComponentNames.map(resolveReference))];
      updateDraft.run(JSON.stringify(draft), sessionId, component.component_id);
    }
  });
}
