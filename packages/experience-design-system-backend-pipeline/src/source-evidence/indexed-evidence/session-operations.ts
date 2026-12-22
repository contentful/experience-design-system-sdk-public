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
