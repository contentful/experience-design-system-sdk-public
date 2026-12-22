import {
  EVIDENCE_OPERATIONS,
  page,
  positivePage,
  readOperationRegistry,
  type ReadOperationSpecs,
} from './operations.js';
import type { SessionEvidenceReader } from './session-reader.js';
import type { SessionReadOperation } from './types.js';

const componentId = { type: 'string', nonEmpty: 'Expected component id' } as const;

export const SESSION_OPERATIONS: ReadOperationSpecs<SessionEvidenceReader, SessionReadOperation> = {
  component: {
    params: { componentId },
    argv: ['componentId'],
    doc: 'read one component by id: its extracted row, props with allowed values, slots, child links and the pointer to its definition file.',
    run: (session, request) => session.component(request.componentId),
  },
  signals: {
    params: {
      componentId,
      category: { type: 'string', nonEmpty: 'Expected signal category', optional: true },
      ...page,
    },
    argv: ['componentId', 'offset', 'limit'],
    check: positivePage,
    doc: 'page the open and resolved signals of one component and of the files it defines or supplies. Pass an @ pointer to read; module-* file signals carry [fromPath, specifier] instead, because module outcomes have no stored record yet, and reference signals carry null.',
    run: (session, request) => session.signals(request.componentId, request.category, request.offset!, request.limit!),
  },
  tree: {
    params: {
      componentId,
      direction: { type: 'choice', values: ['down', 'up', 'both'], default: 'down' },
      depth: { type: 'integer', optional: true },
    },
    argv: ['componentId'],
    check: ({ depth }) => {
      if (depth === 0) throw new Error('Depth must be positive');
    },
    doc: 'read the lineage of one component in one call: children down, parents up, cycles marked, open signal counts per node.',
    run: (session, request) => session.tree(request.componentId, request.direction!, request.depth),
  },
  files: {
    params: { componentId, ...page },
    argv: ['componentId', 'offset', 'limit'],
    check: positivePage,
    doc: 'page the captured files of one component with its roles in each file.',
    run: (session, request) => session.files(request.componentId, request.offset!, request.limit!),
  },
  file: {
    params: { path: { type: 'string', nonEmpty: 'Expected file path' }, ...page },
    argv: ['path', 'offset', 'limit'],
    check: positivePage,
    doc: 'page the components in one file, with that file and its signals.',
    run: (session, request) => session.file(request.path, request.offset!, request.limit!),
  },
  remote_names: {
    params: { ...page },
    argv: ['offset', 'limit'],
    check: positivePage,
    doc: 'page the space components in fetch order, as remote: id and name.',
    run: (session, request) => session.remote().names(request.offset!, request.limit!),
  },
  remote_similar: {
    params: { name: { type: 'string', nonEmpty: 'Expected component name' }, limit: { type: 'integer', default: 5 } },
    argv: ['name', 'limit'],
    check: positivePage,
    doc: 'rank space components by name: likely matches (at most 2 character edits on the comparison key) first, then shared words, then edits; default top 5.',
    run: (session, request) => session.remote().similar(request.name, request.limit!),
  },
  remote: {
    params: { remote: { type: 'string', nonEmpty: 'Expected remote: id or space component name' } },
    argv: ['remote'],
    doc: 'read one space component by remote: id or name: props with content allowed values or design tokens, slots and slot children.',
    run: (session, request) => session.remote().component(request.remote),
  },
  remote_diff: {
    params: { componentId, remoteId: { type: 'string', nonEmpty: 'Expected remote: id' } },
    argv: ['componentId', 'remoteId'],
    doc: 'list the differences between one discovered component (proposed) and one space component (current): props only here (added) or only in the space (removed), category, required, content allowed values, design tokens, slots, and slot children by bound id. Types are shown side by side, not judged. Slot required is stated only after generation. Not compared: description, display names, defaults and fallbacks, design-prop validations, slot size bounds, viewports and componentTree. This is evidence, not the publish verdict.',
    run: (session, request) => session.remote().diff(request.componentId, request.remoteId),
  },
  tokens: {
    params: { ...page },
    argv: ['offset', 'limit'],
    check: positivePage,
    doc: 'page discovered and space tokens once per name (discovered path = space name).',
    run: (session, request) => session.remote().tokens(request.offset!, request.limit!),
  },
  read: {
    ...EVIDENCE_OPERATIONS.read,
    run: (session, request) => EVIDENCE_OPERATIONS.read.run(session.evidence(), request),
  },
  exact: {
    ...EVIDENCE_OPERATIONS.exact,
    run: (session, request) => EVIDENCE_OPERATIONS.exact.run(session.evidence(), request),
  },
  list: {
    ...EVIDENCE_OPERATIONS.list,
    run: (session, request) => EVIDENCE_OPERATIONS.list.run(session.evidence(), request),
  },
};

export const SESSION_READ_REGISTRY = readOperationRegistry(SESSION_OPERATIONS, { unknownOperationNeedsPointer: false });
