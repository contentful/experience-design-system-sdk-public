import {
  EVIDENCE_OPERATIONS,
  includeStories,
  page,
  positivePage,
  readOperationRegistry,
  sourceInputName,
  storyPage,
  type ReadOperationSpecs,
} from './operations.js';
import { SOURCE_PAGE_CODE_UNITS, type SessionEvidenceReader } from './session-reader.js';
import type { SessionReadOperation } from './types.js';

const componentId = { type: 'string', nonEmpty: 'Expected component id' } as const;

export const SESSION_OPERATIONS: ReadOperationSpecs<SessionEvidenceReader, SessionReadOperation> = {
  component: {
    params: { componentId },
    argv: ['componentId'],
    doc: 'read one component by id: its extracted row, the remote: id of the space component it is bound to, props with allowed values, slots, child links and the pointer to its definition file.',
    run: (session, request) => session.component(request.componentId),
  },
  validate: {
    params: { componentId, draft: { type: 'string', nonEmpty: 'Expected draft tool-call lines' } },
    argv: ['componentId', 'draft'],
    restLines: true,
    doc: "run the host's write-time check on a draft without saving it. Pass each tool-call line of the draft as its own single-quoted argument (write ' as '\\''). Prints valid with the warnings the host would log, or the errors it would send back.",
    run: (session, request) => session.validate(request.componentId, request.draft),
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
    doc: 'read the lineage of one component in one call: children down, parents up, cycles marked, and per node the open signal count and whether its findings exist.',
    run: (session, request) => {
      const { root: _root, ...tree } = session.tree(request.componentId, request.direction!, request.depth);
      return tree;
    },
  },
  findings: {
    params: { componentId },
    argv: ['componentId'],
    doc: "read what generation decided for one component once it is generated: its description, each prop's CDF type, category, token kind, structure, required and values, each slot's required and description, the reasons, and the slot links it chose. findings is false until the component is generated, and stays false when it failed or is held for review. pending is true while it is still being generated in this run.",
    run: (session, request) => session.findings(request.componentId),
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
  source: {
    params: {
      componentId,
      start: { type: 'integer', optional: true },
      end: { type: 'integer', optional: true },
      column: { type: 'integer', optional: true },
    },
    argv: ['componentId', 'start', 'end'],
    check: ({ start, end }) => {
      if (start === 0 || (end !== undefined && end < (start ?? 1)))
        throw new Error('Expected an inclusive positive source line range');
    },
    doc: `read inclusive source lines of the definition file of one component, with the file's line count; START and END default to the whole file. Output is paged at ${SOURCE_PAGE_CODE_UNITS} code units: continue with START=nextStart, the same END and --column nextColumn when present, until nextStart is null.`,
    run: (session, request) => session.source(request.componentId, request.start, request.end, request.column),
  },
  candidates: {
    params: { componentId, name: sourceInputName },
    argv: ['componentId', 'name'],
    doc: 'read the representation alternatives stored at extraction for one input of one component.',
    run: (session, request) => session.candidates(request.componentId, request.name),
  },
  model: {
    params: { componentId, name: sourceInputName },
    argv: ['componentId', 'name'],
    doc: 'read the model plan of one input of one component whose stored candidates offer a component model (a record with a field a native record cannot hold): the plan id and root slot, each model component with its fields and slots (one per owner, never shared), and where each source node lands. A saved selection applies its renames and edits. An input that native holds has no model.',
    run: (session, request) => session.model(request.componentId, request.name),
  },
  component_stories: {
    params: { componentId, includeStories, ...page },
    argv: ['componentId', 'includeStories', 'offset', 'limit'],
    check: storyPage,
    doc: EVIDENCE_OPERATIONS.component_stories.doc,
    run: (session, request) => session.componentStories(request.componentId, request.offset!, request.limit!),
  },
  prop_evidence: {
    params: { componentId, name: sourceInputName, includeStories, ...page },
    argv: ['componentId', 'name', 'includeStories', 'offset', 'limit'],
    check: storyPage,
    doc: EVIDENCE_OPERATIONS.prop_evidence.doc,
    run: (session, request) => session.propEvidence(request.componentId, request.name, request.offset!, request.limit!),
  },
  read_location: {
    ...EVIDENCE_OPERATIONS.read_location,
    run: (session, request) => session.readLocation(request.ordinal),
  },
  find_symbol: {
    ...EVIDENCE_OPERATIONS.find_symbol,
    run: (session, request) => session.findSymbol(request.name, request.offset!, request.limit!),
  },
  imports: {
    params: { componentId, ...page },
    argv: ['componentId', 'offset', 'limit'],
    check: positivePage,
    doc: 'page the imports of the definition file of one component: outcome, the @ pointer to the import record and the imported file.',
    run: (session, request) => session.imports(request.componentId, request.offset!, request.limit!),
  },
  importers: {
    params: { componentId, ...page },
    argv: ['componentId', 'offset', 'limit'],
    check: positivePage,
    doc: 'page the files that import the definition file of one component, with the @ pointer to each import record.',
    run: (session, request) => session.importers(request.componentId, request.offset!, request.limit!),
  },
  component_usages: {
    params: {
      componentId,
      references: { type: 'choice', values: ['renders', 'all'], default: 'renders' },
      includeStories,
      ...page,
    },
    argv: ['componentId', 'offset', 'limit'],
    check: positivePage,
    doc: 'page the render sites of one component in the captured source: one row per JSX element or direct call. Usages in story files are left out; request them with --include-stories true. --all adds every other reference to it: its declaration, imports, re-exports, types, assignments and value references such as component: Button or the tag name of a JSX element. Each has its reference kind (jsx, call, value, import, reexport, type or assignment; the declaration is a value), path and lines, with an evidenceOrdinal for read_location. binding appears only when the location is not verified.',
    run: (session, request) =>
      session.componentUsages(
        request.componentId,
        request.references!,
        request.includeStories!,
        request.offset!,
        request.limit!,
      ),
  },
  omissions: {
    params: { componentId, ...page },
    argv: ['componentId', 'offset', 'limit'],
    check: positivePage,
    doc: 'page the props of one component that extraction proved are not editor fields: the proof kind and each use (a guarded call or a hand-off to an intrinsic handler) with its file and startLine/endLine to pass to source. A use whose file is not in the capture shows file status not-captured and has no lines. A runtime-callback proof omits only the editor field; keep the source input and its wiring. An unreadable proof shows status invalid.',
    run: (session, request) => session.omissions(request.componentId, request.offset!, request.limit!),
  },
};

export const MAX_READ_OPERATIONS = 8;
export const READ_SEPARATOR = '+';

export const SESSION_READ_REGISTRY = readOperationRegistry(SESSION_OPERATIONS, {
  unknownOperationNeedsPointer: false,
  several: `join operations with ${READ_SEPARATOR}`,
});

export const sessionOperationUsageLines = (command: string, work: boolean): string[] => [
  ...(work
    ? [
        `${command} work: your assignment and the reads every call needs (component, source page 1, and omissions when a prop has a proof).`,
      ]
    : []),
  `${command} OP ARGS ${READ_SEPARATOR} OP ARGS: run up to ${MAX_READ_OPERATIONS} operations in one command${work ? ' (work counts its reads)' : ''}, with ${READ_SEPARATOR} as a word of its own between them. Prints one JSON line per operation: {"op","args","result"} or {"op","args","error"}. Single-quote an argument with spaces or JSON, and write ' inside it as \\u0027.`,
];
