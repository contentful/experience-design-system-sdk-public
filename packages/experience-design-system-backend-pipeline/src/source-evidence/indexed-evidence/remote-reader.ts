import type { DatabaseSync } from 'node:sqlite';
import type { ComponentTypeContentProperty, ComponentTypeDesignProperty } from 'contentful-management';
import {
  compareComponents,
  type ComparedComponent,
  type ComparedProp,
  type PropCategory,
} from '@contentful/experience-design-system-component-comparison';
import { isRemoteComponentId, remoteComponentId } from '../../persistence/src/session/repositories/components.js';
import { loadRemoteComponent } from '../../persistence/src/session/repositories/remote-entities.js';
import { rankComponentsByName } from '../../orchestrators/run-generate-components-session/helpers/recommend-space-candidates.js';
import { simplifyNameForComparison } from '../../steps/generation/src/helpers/existing-entities/simplify-name-for-comparison.js';
import type { ExistingComponent } from '../../steps/generation/src/types/existing-entities.js';
import { allowedValuesByProp, closest, compact, componentLinks, type Row } from './session-rows.js';

type SpaceProperty = (ComponentTypeContentProperty | ComponentTypeDesignProperty) & {
  values?: unknown[];
  required?: boolean;
  allowedResources?: Array<{ value: string }>;
};

const TOKENS_FROM = `
FROM (
  SELECT path AS name, type, value, NULL AS token_id FROM raw_tokens WHERE session_id = :session
  UNION ALL
  SELECT name, type, NULL, token_id FROM remote_tokens WHERE session_id = :session
)`;

const TOKEN_PATHS_SQL = `
SELECT p.prop_name, COALESCE(t.token_id, p.path) AS token
FROM raw_prop_token_paths p
LEFT JOIN remote_tokens t ON t.session_id = p.session_id AND t.name = p.path
WHERE p.session_id = ? AND p.component_id = ? ORDER BY p.prop_name, p.position`;

const LABELS_SQL = `
SELECT v.value AS id, COALESCE(c.name, r.name, t.name) AS name
FROM json_each(?) v
LEFT JOIN raw_components c ON c.session_id = ? AND c.component_id = v.value
LEFT JOIN remote_components r ON r.session_id = ? AND r.component_id = v.value
LEFT JOIN remote_tokens t ON t.session_id = ? AND t.token_id = v.value`;

function group<T>(rows: ReadonlyArray<readonly [string, T]>): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const [key, value] of rows) groups.set(key, [...(groups.get(key) ?? []), value]);
  return groups;
}

function spaceProps(component: ExistingComponent): Array<{ category: 'content' | 'design'; property: SpaceProperty }> {
  return [
    ...component.contentProperties.map((property) => ({ category: 'content' as const, property })),
    ...component.designProperties.map((property) => ({ category: 'design' as const, property })),
  ];
}

const tokenIds = (property: SpaceProperty): string[] | undefined =>
  property.allowedResources?.map((resource) => remoteComponentId(resource.value));

function typedLike(value: string, current: readonly unknown[] | undefined): unknown {
  return current?.find((candidate) => typeof candidate !== 'string' && String(candidate) === value) ?? value;
}

function unrestrictedAgainstListed(
  proposed: ComparedComponent,
  current: ComparedComponent,
): [ComparedComponent, ComparedComponent] {
  const listed = (props: readonly ComparedProp[]) =>
    new Set(props.filter((prop) => prop.allowedValues).map((prop) => prop.key));
  const proposedLists = listed(proposed.props);
  const currentLists = listed(current.props);
  const unrestricted = (prop: ComparedProp, other: Set<string>) =>
    !prop.allowedValues && other.has(prop.key) ? { ...prop, allowedValues: [] } : prop;
  return [
    { ...proposed, props: proposed.props.map((prop) => unrestricted(prop, currentLists)) },
    {
      ...current,
      props: current.props.map((prop) => (prop.category === 'content' ? unrestricted(prop, proposedLists) : prop)),
    },
  ];
}

export class RemoteReader {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sessionId: string,
    private readonly unknownComponent: (id: string) => Error,
  ) {}

  names(offset: number, limit: number): unknown {
    const total = Number(
      (this.db.prepare('SELECT count(*) AS n FROM remote_components WHERE session_id = ?').get(this.sessionId) as Row)
        .n,
    );
    const entries = this.db
      .prepare(
        'SELECT component_id AS id, name FROM remote_components WHERE session_id = ? ORDER BY position LIMIT ? OFFSET ?',
      )
      .all(this.sessionId, limit, offset);
    return { total, offset, nextOffset: offset + entries.length < total ? offset + entries.length : null, entries };
  }

  similar(name: string, limit: number): unknown {
    return {
      name,
      nameKey: simplifyNameForComparison(name),
      entries: rankComponentsByName(this.nameRows(), name)
        .slice(0, limit)
        .map(({ component, edits, sharedWords }) => ({ id: component.id, name: component.name, edits, sharedWords })),
    };
  }

  component(idOrName: string): unknown {
    const id = this.resolve(idOrName);
    const component = loadRemoteComponent(this.db, this.sessionId, id)!;
    const children = this.children(id);
    return {
      id,
      name: component.name,
      description: component.description,
      version: component.sys.version,
      props: spaceProps(component).map(({ category, property }) => {
        const { values, allowedResources: _resources, ...rest } = property;
        return {
          category,
          ...rest,
          ...(values ? { allowedValues: values } : {}),
          ...(tokenIds(property) ? { tokens: this.labels(tokenIds(property)!) } : {}),
        };
      }),
      slots: component.slots.map(({ allowedResources: _resources, ...slot }) => ({
        ...slot,
        children: this.labels(children.get(slot.id)?.map((child) => child.key) ?? []),
      })),
    };
  }

  diff(componentId: string, remoteId: string): unknown {
    const row = this.db
      .prepare('SELECT status FROM raw_components WHERE session_id = ? AND component_id = ?')
      .get(this.sessionId, componentId) as { status: string } | undefined;
    if (!row) throw this.unknownComponent(componentId);
    const space = loadRemoteComponent(this.db, this.sessionId, remoteId);
    if (!space) throw this.unknownRemote(remoteId);
    const current = this.current(remoteId, space);
    const differences = compareComponents(
      ...unrestrictedAgainstListed(this.proposed(componentId, row.status === 'generated', current), current),
    );
    return {
      componentId,
      remoteId,
      props: {
        ...differences.props,
        matched: differences.props.matched.map((prop) =>
          prop.tokens
            ? { ...prop, tokens: { added: this.labels(prop.tokens.added), removed: this.labels(prop.tokens.removed) } }
            : prop,
        ),
      },
      slots: {
        ...differences.slots,
        matched: differences.slots.matched.map((slot) =>
          slot.children
            ? {
                ...slot,
                children: { added: this.labels(slot.children.added), removed: this.labels(slot.children.removed) },
              }
            : slot,
        ),
      },
    };
  }

  tokens(offset: number, limit: number): unknown {
    const parameters = { session: this.sessionId };
    const total = Number((this.db.prepare(`SELECT count(DISTINCT name) AS n ${TOKENS_FROM}`).get(parameters) as Row).n);
    const entries = (
      this.db
        .prepare(
          `SELECT name,
            json_group_array(json_object('type', type, 'value', value)) FILTER (WHERE token_id IS NULL) AS discovered,
            json_group_array(json_object('id', token_id, 'type', type)) FILTER (WHERE token_id IS NOT NULL) AS remote
          ${TOKENS_FROM} GROUP BY name ORDER BY name LIMIT :limit OFFSET :offset`,
        )
        .all({ ...parameters, limit, offset }) as Array<{
        name: string;
        discovered: string | null;
        remote: string | null;
      }>
    ).map((row) => {
      const discovered = (row.discovered ? JSON.parse(row.discovered) : []) as Row[];
      const remote = (row.remote ? JSON.parse(row.remote) : []) as Row[];
      return compact({ name: row.name, discovered: discovered[0], remote: remote.length ? remote : undefined });
    });
    return { total, offset, nextOffset: offset + entries.length < total ? offset + entries.length : null, entries };
  }

  private current(remoteId: string, space: ExistingComponent): ComparedComponent {
    const children = this.children(remoteId);
    return {
      props: spaceProps(space).map(({ category, property }) => ({
        key: property.id,
        type: property.type,
        category,
        ...(property.required === undefined ? {} : { required: property.required }),
        ...(category === 'content'
          ? property.values && { allowedValues: property.values }
          : { tokens: tokenIds(property) ?? [] }),
      })),
      slots: space.slots.map((slot) => ({
        key: slot.id,
        required: slot.required,
        children: children.get(slot.id)?.map((child) => child.key) ?? [],
      })),
    };
  }

  private proposed(componentId: string, classified: boolean, current: ComparedComponent): ComparedComponent {
    const allowed = allowedValuesByProp(this.db, this.sessionId, componentId);
    const tokens = group(
      (
        this.db.prepare(TOKEN_PATHS_SQL).all(this.sessionId, componentId) as Array<{ prop_name: string; token: string }>
      ).map((row) => [row.prop_name, row.token] as const),
    );
    const currentValues = new Map(current.props.map((prop) => [prop.key, prop.allowedValues]));
    const children = this.children(componentId);
    const props = this.db
      .prepare(
        'SELECT name, type, category, required FROM raw_props WHERE session_id = ? AND component_id = ? ORDER BY position',
      )
      .all(this.sessionId, componentId) as Array<{
      name: string;
      type: string;
      category: PropCategory | null;
      required: number;
    }>;
    const slots = this.db
      .prepare('SELECT name, required FROM raw_slots WHERE session_id = ? AND component_id = ? ORDER BY position')
      .all(this.sessionId, componentId) as Array<{ name: string; required: number }>;
    return {
      props: props.map(
        (prop): ComparedProp => ({
          key: prop.name,
          type: prop.type,
          ...(prop.category ? { category: prop.category } : {}),
          required: prop.required === 1,
          ...(allowed.has(prop.name) && {
            allowedValues: allowed.get(prop.name)!.map((value) => typedLike(value, currentValues.get(prop.name))),
          }),
          ...(tokens.has(prop.name) ? { tokens: tokens.get(prop.name)! } : {}),
        }),
      ),
      slots: slots.map((slot) => ({
        key: slot.name,
        ...(classified ? { required: slot.required === 1 } : {}),
        children: children.get(slot.name)?.map((child) => child.key) ?? [],
      })),
    };
  }

  private children(parentId: string): Map<string, Array<{ key: string }>> {
    return group(
      componentLinks(this.db, this.sessionId, parentId)
        .filter((link) => link.kind === 'slot')
        .map((link) => [link.slot_name, { key: link.bound_to ?? link.child_id }] as const),
    );
  }

  private labels(ids: readonly string[]): Array<{ id: string; name?: string }> {
    if (ids.length === 0) return [];
    const { sessionId } = this;
    const names = new Map(
      (
        this.db.prepare(LABELS_SQL).all(JSON.stringify(ids), sessionId, sessionId, sessionId) as Array<{
          id: string;
          name: string | null;
        }>
      ).map((row) => [row.id, row.name]),
    );
    return ids.map((id) => (names.get(id) ? { id, name: names.get(id)! } : { id }));
  }

  private nameRows(): Array<{ id: string; name: string; nameKey: string }> {
    return this.db
      .prepare('SELECT component_id AS id, name, name_key AS nameKey FROM remote_components WHERE session_id = ?')
      .all(this.sessionId) as Array<{ id: string; name: string; nameKey: string }>;
  }

  private resolve(idOrName: string): string {
    if (isRemoteComponentId(idOrName)) {
      if (
        this.db
          .prepare('SELECT 1 FROM remote_components WHERE session_id = ? AND component_id = ?')
          .get(this.sessionId, idOrName)
      )
        return idOrName;
      throw this.unknownRemote(idOrName);
    }
    const matches = this.db
      .prepare(
        'SELECT component_id AS id, name FROM remote_components WHERE session_id = ? AND name_key = ? ORDER BY position',
      )
      .all(this.sessionId, simplifyNameForComparison(idOrName)) as Array<{ id: string; name: string }>;
    const exact = matches.filter((match) => match.name === idOrName);
    const chosen = exact.length ? exact : matches;
    if (chosen.length === 1) return chosen[0]!.id;
    if (chosen.length > 1)
      throw new Error(
        `Ambiguous space component name: ${idOrName}. Matches: ${chosen.map((match) => `${match.id} (${match.name})`).join(', ')}`,
      );
    throw this.unknownRemote(idOrName);
  }

  private unknownRemote(key: string): Error {
    const byId = isRemoteComponentId(key);
    const candidates = this.nameRows().map((row) => ({
      key: byId ? row.id : row.nameKey,
      label: `${row.id} (${row.name})`,
    }));
    return new Error(
      candidates.length
        ? `Unknown space component: ${key}. Closest: ${closest(byId ? key : simplifyNameForComparison(key), candidates)}`
        : `Unknown space component: ${key}. This session has no space components`,
    );
  }
}
