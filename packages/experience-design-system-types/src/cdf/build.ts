import { cloneJson, own } from '../property-contract/json-value.js';
import { repairTokenKinds } from './repair-token-kinds.js';
import { CDF_SCHEMA_URL } from './schema.js';
import type { CDFComponentEntry, CDFTokenEntry, CDFValidationError } from './types.js';
import { parseCDFComponents, validateCDF } from './validate.js';
import { validateImportPrerequisites } from '../property-contract/import-prerequisites.js';
import { validateRepresentationClosure } from './representation-validation.js';
import { modelBindingFamily } from './model-bindings.js';

export function stripUnsupportedSlotFields(entry: CDFComponentEntry): CDFComponentEntry {
  const result: CDFComponentEntry = {
    $type: entry.$type,
    $properties: Object.fromEntries(
      Object.entries(entry.$properties).map(([key, { $sourceInput: _sourceInput, ...definition }]) => [
        key,
        definition,
      ]),
    ),
  };
  if (entry.$description) result.$description = entry.$description;
  if (entry.$model) {
    const { sourceNodeId: _sourceNodeId, ...binding } = entry.$model;
    result.$model = binding;
  }
  if (entry.$slots !== undefined)
    result.$slots = Object.fromEntries(
      Object.entries(entry.$slots).map(([key, { $sourceInput: _sourceInput, ...definition }]) => {
        if (definition.$description === '') delete definition.$description;
        if (definition.$modelBinding) {
          const { sourceNodeId: _sourceNodeId, ...binding } = definition.$modelBinding;
          definition.$modelBinding = binding;
        }
        return [key, definition];
      }),
    );
  return cloneJson(result);
}

const COLLISION_LEAF_KEY = 'default';

/** A token path that is also the parent of other token paths cannot be both
 * in a nested tree, so the leaf moves to a `default` child (suffixed with `_`
 * until it is unique). */
function resolveTokenPathCollisions(
  tokens: Array<{ path: string; entry: CDFTokenEntry }>,
): Array<{ path: string; entry: CDFTokenEntry }> {
  const taken = new Set(tokens.map((token) => token.path));
  const parents = new Set<string>();
  for (const path of taken) {
    const segments = path.split('.');
    for (let i = 1; i < segments.length; i += 1) parents.add(segments.slice(0, i).join('.'));
  }
  return tokens.map((token) => {
    if (!parents.has(token.path)) return token;
    let key = COLLISION_LEAF_KEY;
    while (taken.has(`${token.path}.${key}`)) key += '_';
    const path = `${token.path}.${key}`;
    taken.add(path);
    return { path, entry: token.entry };
  });
}

/** A CDF document — the single file/wire payload for both components and
 * design tokens. There is no separate manifest envelope. */
export interface CDFDocument {
  $schema: typeof CDF_SCHEMA_URL;
  [key: string]: unknown;
}

/**
 * Every document that is saved, previewed or pushed is built here, so this is where a token property that has no kind is
 * given one: the API rejects it, and the preview does not notice. `onRepair` hears about each repair.
 */
export function buildCDF(
  components: Array<{ key: string; entry: CDFComponentEntry }>,
  tokens: Array<{ path: string; entry: CDFTokenEntry }>,
  opts: { deleteAll?: boolean; onRepair?: (message: string) => void } = {},
): CDFDocument | undefined {
  if (components.length === 0 && tokens.length === 0 && !opts.deleteAll) return undefined;

  components = expandCDFModelDependencies(components).map(({ key, entry }) => ({
    key,
    entry: repairTokenKinds(entry, key, tokens, opts.onRepair),
  }));
  const prerequisites = validateImportPrerequisites({ components, tokens });
  if (!prerequisites.valid)
    throw new Error(
      `Invalid CDF prerequisites: ${prerequisites.errors.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`,
    );
  const sourceIssues = validateRepresentationClosure(components);
  if (sourceIssues.length)
    throw new Error(`Invalid CDF: ${sourceIssues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`);
  const componentKeys = components.map((component) => component.key);
  const tokenPaths = tokens.map((token) => token.path);
  if (new Set(componentKeys).size !== componentKeys.length || new Set(tokenPaths).size !== tokenPaths.length)
    throw new Error('CDF path collision');
  if (componentKeys.some((key) => tokenPaths.includes(key))) throw new Error('CDF component/token path collision');
  const doc: CDFDocument = { $schema: CDF_SCHEMA_URL };
  for (const { key, entry } of components) {
    setAtPath(doc, key, stripUnsupportedSlotFields(entry));
  }
  for (const { path, entry } of resolveTokenPathCollisions(tokens)) {
    setAtPath(doc, path, cloneJson(entry));
  }
  assertValidDocument(doc);
  return doc;
}

export function expandCDFModelDependencies<T extends { key: string; entry: CDFComponentEntry }>(
  components: T[],
  availableComponents: readonly { key: string; entry: CDFComponentEntry }[] = components,
): Array<T | { key: string; entry: CDFComponentEntry }> {
  const keys = new Map<string, T | { key: string; entry: CDFComponentEntry }>();
  for (const component of components) {
    if (keys.has(component.key)) throw new Error('Selected component key collision');
    keys.set(component.key, component);
  }
  const inserted = new Set<string>();
  for (const component of components)
    for (const plan of Object.values(component.entry.$representationPlans ?? {})) {
      const models = new Map(plan.models.map((model) => [model.key, model]));
      if (models.size !== plan.models.length) throw new Error('Duplicate representation dependency');
      const pending = [...(plan.attachment?.definition.$allowedComponents ?? [])];
      const visited = new Set<string>();
      while (pending.length) {
        const key = pending.pop()!;
        if (visited.has(key)) continue;
        visited.add(key);
        const model = models.get(key);
        if (
          !model ||
          model.entry.$model?.planId !== plan.id ||
          model.entry.$model.componentId !== plan.identity.componentId ||
          model.entry.$model.propertyId !== plan.identity.propertyId
        )
          throw new Error('Unreachable or cross-owner representation model');
        const existing = keys.get(key);
        if (inserted.has(key) || (existing && JSON.stringify(existing.entry) !== JSON.stringify(model.entry)))
          throw new Error('Representation dependency key collision');
        if (!existing) {
          keys.set(key, { key, entry: cloneJson(model.entry) });
          inserted.add(key);
        }
        for (const slot of Object.values(model.entry.$slots ?? {})) pending.push(...(slot.$allowedComponents ?? []));
      }
      if (visited.size !== plan.models.length) throw new Error('Orphan representation model dependency');
    }
  const available = new Map(availableComponents.map((component) => [component.key, component]));
  const pending = [...keys.values()];
  for (const component of pending)
    for (const slot of Object.values(component.entry.$slots ?? {})) {
      if (!slot.$modelBinding) continue;
      for (const key of slot.$allowedComponents ?? []) {
        const model = keys.get(key) ?? available.get(key);
        if (!model?.entry.$model || modelBindingFamily(model.entry.$model) !== modelBindingFamily(slot.$modelBinding))
          throw new Error('Missing or cross-family model dependency');
        if (!keys.has(key)) {
          const dependency = { key, entry: cloneJson(model.entry) };
          keys.set(key, dependency);
          pending.push(dependency);
        }
      }
    }
  return [...keys.values()];
}

/**
 * Filters a CDF document down to a selected subset of component keys and
 * token paths, preserving the group nesting each dotted path implies.
 */
export function buildFilteredCDF(
  fullDocument: CDFDocument,
  selectedComponentKeys: Set<string>,
  selectedTokenPaths: Set<string>,
): CDFDocument | undefined {
  const selected = new Set<string>([...selectedComponentKeys, ...selectedTokenPaths]);
  if (selected.size === 0) return undefined;
  assertValidDocument(fullDocument);
  const full = parseCDFComponents(fullDocument);
  const prerequisites = validateImportPrerequisites(full);
  if (!prerequisites.valid)
    throw new Error(`Invalid CDF prerequisites: ${prerequisites.errors.map((issue) => issue.message).join('; ')}`);

  const filtered: CDFDocument = { $schema: CDF_SCHEMA_URL };
  for (const dottedPath of selected) {
    const value = getAtPath(fullDocument, dottedPath);
    if (value !== undefined) {
      const component = full.components.find(({ key }) => key === dottedPath);
      setAtPath(filtered, dottedPath, component ? stripUnsupportedSlotFields(component.entry) : cloneJson(value));
    }
  }
  const roots: Array<{ key: string; entry: CDFComponentEntry }> = [];
  for (const key of selectedComponentKeys) {
    const entry = getAtPath(fullDocument, key);
    if (entry && typeof entry === 'object' && (entry as CDFComponentEntry).$type === 'component')
      roots.push({ key, entry: entry as CDFComponentEntry });
  }
  const expanded = expandCDFModelDependencies(roots, full.components);
  for (const dependency of expanded)
    if (!selected.has(dependency.key))
      setAtPath(filtered, dependency.key, stripUnsupportedSlotFields(dependency.entry));
  const included = new Set(expanded.map((component) => component.key));
  for (const edge of prerequisites.plan.edges) {
    if (edge.owner.kind !== 'Component' || !included.has(edge.owner.value)) continue;
    if (edge.dependency.kind === 'DesignToken' && !selectedTokenPaths.has(edge.dependency.value))
      throw new Error(`Filtered CDF omits required DesignToken ${edge.dependency.value}`);
    if (edge.dependency.kind === 'Component' && !included.has(edge.dependency.value))
      throw new Error(`Filtered CDF omits required Component ${edge.dependency.value}`);
  }
  for (const key of [...selected, ...included]) {
    const segments = key.split('.');
    for (let length = 1; length < segments.length; length++) {
      const parent = segments.slice(0, length).join('.');
      const source = getAtPath(fullDocument, parent);
      const target = getAtPath(filtered, parent);
      if (source && target && typeof source === 'object' && typeof target === 'object' && own(source, '$description'))
        Object.defineProperty(target, '$description', {
          value: cloneJson((source as Record<string, unknown>).$description),
          enumerable: true,
          writable: true,
          configurable: true,
        });
    }
  }
  if (Object.keys(filtered).length <= 1) return undefined;
  assertValidDocument(filtered);
  return filtered;
}

function assertValidDocument(document: CDFDocument): void {
  const validation = validateCDF(document);
  if (!validation.valid)
    throw new Error(`Invalid CDF: ${validation.errors.map(({ path, message }) => `${path}: ${message}`).join('; ')}`);
}

/**
 * Document-local pre-flight for `$allowedComponents` references: every entry
 * must resolve to another component in the same document, or be left for the
 * server to resolve against the target environment (this function has no
 * network access, so it cannot tell "doesn't exist anywhere" from "exists
 * only in the target env" — it only flags names absent from `components`).
 *
 * Mirrors the error shape `previewImport`/`applyImport` return for the
 * equivalent server-side check, so callers can route both through the same
 * `path`/`message` handling — just without a round-trip when the typo is
 * local to the document itself. The `manifest:` path prefix below is a wire
 * contract with the server's own error shape — keep it as-is even though the
 * rest of this module no longer says "manifest".
 */
export function validateSlotReferences(
  components: Array<{ key: string; entry: CDFComponentEntry }>,
  existingNames: ReadonlySet<string> = new Set(),
): CDFValidationError[] {
  const componentKeys = new Set(components.map((c) => c.key));

  const errors: CDFValidationError[] = [];
  for (const { key, entry } of components) {
    const slots = entry.$slots ?? {};
    for (const [slotKey, slot] of Object.entries(slots)) {
      const allowed = slot?.$allowedComponents ?? [];
      const unresolved = allowed.filter((name) => !componentKeys.has(name) && !existingNames.has(name));
      if (unresolved.length === 0) continue;
      errors.push({
        path: `manifest:components/${key}/$slots/${slotKey}/$allowedComponents`,
        message:
          `Unresolved $allowedComponents reference(s): ${unresolved.join(', ')}. ` +
          `Not found in this document — if not an existing Component in the target ` +
          `environment either, the server will reject this on preview/apply.`,
      });
    }
  }
  return errors;
}

function setAtPath(root: Record<string, unknown>, dottedPath: string, value: unknown): void {
  const segments = dottedPath.split('.');
  if (segments.some((segment) => !segment)) throw new Error('Invalid CDF path');
  let cursor = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    const next = Object.hasOwn(cursor, segment) ? cursor[segment] : undefined;
    if (next !== undefined && (typeof next !== 'object' || next === null || own(next, '$type')))
      throw new Error('CDF group/leaf path collision');
    if (next === undefined) {
      Object.defineProperty(cursor, segment, {
        value: Object.create(null),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }
  if (own(cursor, segments[segments.length - 1])) throw new Error('CDF path collision');
  Object.defineProperty(cursor, segments[segments.length - 1], {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function getAtPath(root: Record<string, unknown>, dottedPath: string): unknown {
  const segments = dottedPath.split('.');
  let cursor: unknown = root;
  for (const segment of segments) {
    if (typeof cursor !== 'object' || cursor === null) return undefined;
    if (!Object.hasOwn(cursor, segment)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}
