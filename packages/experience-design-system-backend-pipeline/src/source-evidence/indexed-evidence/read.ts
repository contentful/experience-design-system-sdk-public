import { CapturedEvidenceView, readCapturedFileCatalog } from './captured-source-view.js';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { shellArgument } from '../../helpers/shell-argument.js';
import { deriveComponentId } from '../../persistence/src/session/helpers/components/derive-component-id.js';
import {
  loadSourceGraphFromRow,
  PROP_SOURCE_GRAPH_COLUMNS,
  type PropSourceGraphRow,
} from '../../persistence/src/session/repositories/source-type-graphs.js';
import {
  expandRepresentationCandidates,
  type StoredRepresentationCandidates,
  type StoredSourceDefaults,
} from '../../persistence/src/session/repositories/representation-candidates.js';
import type {
  EvidenceManifest,
  EvidenceReadBatchResult,
  EvidenceRecord,
  EvidenceValue,
  EvidenceRecordDescriptor,
  EvidenceEncodedPage,
} from './types.js';
import { EvidenceRecordIndex } from './record-index.js';
import { EVIDENCE_PAGE_BYTES, streamEvidenceEntries } from './stream-record.js';
import { SourceCoverage } from './source-coverage.js';
import { readPromptCatalog } from './prompt-catalog.js';
import {
  dispatchEvidenceReadBatch,
  dispatchEvidenceReadOperation,
  evidenceReaderUsage,
  parseEvidenceReadArguments,
  validateEvidenceReadBatch,
  validateEvidenceReadOperation,
} from './operations.js';

function validatePageArguments(offset: number, limit: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error('Expected nonnegative offset and positive page size');
}

export class IndexedEvidenceReader {
  private readonly manifest: EvidenceManifest;
  private readonly fd: number;
  private readonly captured?: CapturedEvidenceView;
  private readonly recordIndex?: EvidenceRecordIndex;
  constructor(
    private readonly directory: string,
    private readonly signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    this.manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as EvidenceManifest;
    if (this.manifest.version !== 1 && this.manifest.version !== 2) throw new Error('Unsupported evidence index');
    try {
      if (this.manifest.version === 2) this.recordIndex = new EvidenceRecordIndex(directory, 'read');
      if (this.manifest.version === 2 && this.manifest.capturedSource)
        this.captured = new CapturedEvidenceView(this.manifest.capturedSource, directory, signal);
      this.fd = openSync(join(directory, 'records.jsonl'), 'r');
    } catch (error) {
      this.recordIndex?.close();
      this.captured?.close();
      throw error;
    }
  }
  close(): void {
    try {
      this.captured?.close();
      closeSync(this.fd);
    } finally {
      this.recordIndex?.close();
    }
  }
  catalog(pointer: string, offset = 0, limit = 20) {
    this.captured?.assertCurrent();
    if (this.captured && (pointer === '/files' || /^\/components\/\d+\/definitions$/.test(pointer))) {
      const fields =
        pointer === '/files'
          ? undefined
          : this.fields(this.value(pointer.slice(0, -'/definitions'.length)), [
              'component_id',
              'componentId',
              'source',
              'sourcePath',
            ]);
      return readCapturedFileCatalog(
        this.captured.reader,
        pointer,
        fields
          ? {
              componentId: fields.component_id ?? fields.componentId,
              source: fields.source,
              sourcePath: fields.sourcePath,
            }
          : undefined,
        offset,
        limit,
        this.captured.reference.sourcePointer,
      );
    }
    return readPromptCatalog(
      this.directory,
      this.manifest.version === 2 ? this.manifest.catalog : undefined,
      pointer,
      offset,
      limit,
      this.signal,
    );
  }
  private location(id: string) {
    return (
      (this.manifest.version === 1 ? this.manifest.records[id] : this.recordIndex!.get(id)) ??
      this.captured?.location(id)
    );
  }
  private *entries(value: EvidenceValue, compatibility = false) {
    if (value === null || typeof value !== 'object') throw new Error('Expected an indexed record');
    const location = this.location(value.ref);
    if (!location) throw new Error('Unknown evidence record');
    try {
      if (this.captured && !this.recordIndex?.get(value.ref)) yield* this.captured.entries(value.ref);
      else yield* streamEvidenceEntries(this.fd, value.ref, location, this.signal);
    } catch (error) {
      if (!compatibility || !(error instanceof Error) || error.message !== 'Evidence entry exceeds bounded token size')
        throw error;
      for (const [key, entry] of Object.entries(this.record(value).entries)) yield { key, value: entry };
    }
  }
  private metadata(value: EvidenceValue) {
    if (value === null || typeof value !== 'object') throw new Error('Expected an indexed record');
    const location = this.location(value.ref);
    if (!location) throw new Error('Unknown evidence record');
    return location;
  }
  describeRecord(pointer: string): EvidenceRecordDescriptor {
    const value = this.value(pointer);
    const location = this.metadata(value);
    let count = 0;
    for (const _entry of this.entries(value)) count++;
    return { ...location, count, recordId: (value as { ref: string }).ref };
  }
  encodedRecord(pointer: string, maximumBytes = EVIDENCE_PAGE_BYTES): EvidenceRecord {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > EVIDENCE_PAGE_BYTES)
      throw new Error('Expected a positive record budget within the evidence page bound');
    const value = this.value(pointer);
    if (this.metadata(value).bytes > maximumBytes) throw new Error('Evidence record requires paging');
    return this.record(value);
  }
  encodedPage(pointer: string, offset = 0, limit = 20): EvidenceEncodedPage {
    validatePageArguments(offset, limit);
    const value = this.value(pointer);
    const location = this.metadata(value);
    const entries: EvidenceEncodedPage['entries'] = [];
    let remaining = EVIDENCE_PAGE_BYTES - 4096,
      ordinal = 0,
      exhausted = false;
    for (const entry of this.entries(value)) {
      if (ordinal++ < offset || entries.length >= limit || exhausted) continue;
      const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (bytes > remaining) {
        exhausted = true;
        continue;
      }
      remaining -= bytes;
      entries.push(entry);
    }
    return {
      recordId: (value as { ref: string }).ref,
      kind: location.kind,
      total: ordinal,
      offset,
      nextOffset: offset + entries.length < ordinal ? offset + entries.length : null,
      complete: offset === 0 && entries.length === ordinal,
      entries,
    };
  }
  private fields(value: EvidenceValue, keys: readonly string[]): Record<string, EvidenceValue> {
    if (this.metadata(value).kind !== 'object') throw new Error('Expected evidence object');
    const fields: Record<string, EvidenceValue> = {};
    for (const entry of this.entries(value))
      if (keys.includes(entry.key))
        Object.defineProperty(fields, entry.key, {
          value: entry.value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
    return fields;
  }
  private record(value: EvidenceValue): EvidenceRecord {
    if (value !== null && typeof value === 'object' && this.captured && !this.recordIndex?.get(value.ref))
      return this.captured.record(value.ref);
    const location = this.metadata(value);
    if (
      ![location.offset, location.bytes].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      location.offset + location.bytes > fstatSync(this.fd).size
    )
      throw new Error('Incomplete evidence record');
    const bytes = Buffer.alloc(location.bytes);
    let loaded = 0;
    while (loaded < bytes.length) {
      this.signal?.throwIfAborted();
      const count = readSync(this.fd, bytes, loaded, bytes.length - loaded, location.offset + loaded);
      if (!count) throw new Error('Incomplete evidence record');
      loaded += count;
    }
    if (createHash('sha256').update(bytes).digest('hex') !== (value as { ref: string }).ref)
      throw new Error('Changed evidence record');
    return JSON.parse(bytes.toString('utf8')) as EvidenceRecord;
  }
  private value(pointer: string, compatibility = false): EvidenceValue {
    if (/^@[a-f0-9]{64}$/.test(pointer)) return { ref: pointer.slice(1) };
    if (pointer !== '' && !pointer.startsWith('/')) throw new Error('Use a JSON Pointer or @recordId');
    let value = this.manifest.root;
    for (const encoded of pointer
      .slice(1)
      .split('/')
      .filter(() => pointer !== '')) {
      const key = encoded.replaceAll('~1', '/').replaceAll('~0', '~');
      const location = this.metadata(value);
      let found = false,
        selected: EvidenceValue = null;
      for (const entry of this.entries(value, compatibility))
        if (location.kind !== 'text' && entry.key === key) {
          found = true;
          selected = entry.value;
        }
      if (!found) throw new Error(`Evidence key not found: ${key}`);
      value = selected;
    }
    return value;
  }
  private expand(value: EvidenceValue, depth: number, budget?: { remaining: number }): unknown {
    if (value === null || typeof value !== 'object') {
      if (budget) budget.remaining -= Buffer.byteLength(JSON.stringify(value));
      return value;
    }
    if (!budget && depth === Infinity) {
      const record = this.record(value);
      if (record.kind === 'text') return record.entries.join('');
      if (record.kind === 'array') return record.entries.map((item) => this.expand(item, Infinity));
      return Object.fromEntries(
        Object.entries(record.entries).map(([key, item]) => [key, this.expand(item, Infinity)]),
      );
    }
    const location = this.metadata(value);
    const summary = () => ({ evidenceId: `@${value.ref}`, kind: location.kind, count: location.count, unread: true });
    if (depth === 0 || (budget && (location.bytes > budget.remaining || location.count > 4096))) {
      let count = 0;
      for (const _entry of this.entries(value)) {
        count++;
      }
      if (budget) budget.remaining -= 160;
      return { ...summary(), count };
    }
    const initial = budget?.remaining;
    const object: Record<string, unknown> = {};
    const array: unknown[] = [];
    let text = '';
    for (const entry of this.entries(value)) {
      if (budget && budget.remaining < 256) continue;
      if (location.kind === 'text') {
        text += String(entry.value);
        if (budget) budget.remaining -= Buffer.byteLength(JSON.stringify(entry.value));
      } else {
        const expanded = this.expand(entry.value, depth - 1, budget);
        if (location.kind === 'array') array.push(expanded);
        else
          Object.defineProperty(object, entry.key, {
            value: expanded,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        if (budget) budget.remaining -= Buffer.byteLength(JSON.stringify(entry.key)) + 4;
      }
    }
    if (budget && budget.remaining < 256) {
      budget.remaining = initial! - 160;
      return summary();
    }
    return location.kind === 'text' ? text : location.kind === 'array' ? array : object;
  }
  read(pointer: string, depth = 1): unknown {
    return this.expand(this.value(pointer), depth, { remaining: EVIDENCE_PAGE_BYTES - 4096 });
  }
  exact(pointer: string): unknown {
    return this.expand(this.value(pointer, true), Infinity);
  }
  list(pointer: string, offset = 0, limit = 20): unknown {
    validatePageArguments(offset, limit);
    const value = this.value(pointer);
    const location = this.metadata(value);
    const entries: Array<{ key: string; value: unknown }> = [];
    const budget = { remaining: EVIDENCE_PAGE_BYTES - Buffer.byteLength(JSON.stringify(pointer)) - 4096 };
    if (budget.remaining < 65536) throw new Error('Evidence pointer exceeds page budget');
    let ordinal = 0,
      exhausted = false;
    for (const entry of this.entries(value)) {
      if (ordinal++ < offset || entries.length >= limit || exhausted) continue;
      const cost = Buffer.byteLength(JSON.stringify(entry.key)) + 24;
      if (budget.remaining < cost + 512) {
        exhausted = true;
        continue;
      }
      budget.remaining -= cost;
      const expanded = this.expand(entry.value, location.kind === 'text' ? Infinity : 1, budget);
      if (budget.remaining < 0) {
        exhausted = true;
        continue;
      }
      entries.push({ key: entry.key, value: expanded });
    }
    return {
      pointer,
      kind: location.kind,
      total: ordinal,
      offset,
      nextOffset: offset + entries.length < ordinal ? offset + entries.length : null,
      complete: offset === 0 && entries.length === ordinal,
      entries,
    };
  }
  inputs(pointer: string, offset = 0, limit = 20): unknown {
    validatePageArguments(offset, limit);
    const candidates = this.value(`${pointer}/sourceCandidates`);
    if (this.metadata(candidates).kind !== 'array') throw new Error('Source candidates must be an array');
    const inputs: unknown[] = [];
    const budget = { remaining: EVIDENCE_PAGE_BYTES - 4096 };
    let ordinal = 0,
      exhausted = false;
    for (const candidate of this.entries(candidates)) {
      const i = ordinal++;
      if (i < offset || inputs.length >= limit || exhausted) continue;
      if (budget.remaining < 16384) {
        exhausted = true;
        continue;
      }
      const candidateBudget = { remaining: Math.min(128 * 1024, budget.remaining - 2048) };
      const entry = this.fields(candidate.value, [
        'name',
        'keyPath',
        'type',
        'declaredRequired',
        'sourceDefault',
        'projection',
        'facts',
      ]);
      const fields =
        entry.facts && typeof entry.facts === 'object'
          ? this.fields(entry.facts, [
              'origin',
              'certainty',
              'ambiguityReason',
              'sourceTypeText',
              'declaredRequired',
              'sourceDefault',
              'domain',
              'shapeNotes',
              'declarations',
              'sourceGraph',
            ])
          : {};
      const graphFields =
        fields.sourceGraph && typeof fields.sourceGraph === 'object'
          ? this.fields(fields.sourceGraph, ['rootId', 'coverage', 'gaps', 'omittedNodes', 'nodes'])
          : {};
      let root: EvidenceValue | undefined;
      if (graphFields.nodes && typeof graphFields.nodes === 'object') {
        if (this.metadata(graphFields.nodes).kind !== 'array') throw new Error('Invalid source graph nodes');
        for (const node of this.entries(graphFields.nodes)) {
          if (root === undefined && this.fields(node.value, ['id']).id === graphFields.rootId) root = node.value;
          else if (root !== undefined) this.fields(node.value, ['id']);
        }
      }
      const summary = (value: EvidenceValue): unknown =>
        this.expand(
          value,
          value && typeof value === 'object' && this.metadata(value).kind === 'text' ? 0 : 1,
          candidateBudget,
        );
      const result = {
        pointer: `${pointer}/sourceCandidates/${i}`,
        ...Object.fromEntries(
          ['name', 'keyPath', 'type', 'declaredRequired', 'sourceDefault', 'projection']
            .filter((key) => Object.hasOwn(entry, key))
            .map((key) => [key, summary(entry[key]!)]),
        ),
        facts: Object.fromEntries(
          [
            'origin',
            'certainty',
            'ambiguityReason',
            'sourceTypeText',
            'declaredRequired',
            'sourceDefault',
            'domain',
            'shapeNotes',
            'declarations',
          ]
            .filter((key) => Object.hasOwn(fields, key))
            .map((key) => [key, summary(fields[key]!)]),
        ),
        graph: Object.fromEntries(
          ['rootId', 'coverage', 'gaps', 'omittedNodes']
            .filter((key) => Object.hasOwn(graphFields, key))
            .map((key) => [key, this.expand(graphFields[key]!, 1, candidateBudget)]),
        ),
        rootNode: root ? this.expand(root, 2, candidateBudget) : { status: 'unavailable' },
      };
      const size = Buffer.byteLength(JSON.stringify(result)) + 1;
      if (size > budget.remaining) {
        exhausted = true;
        continue;
      }
      budget.remaining -= size;
      inputs.push(result);
    }
    return {
      total: ordinal,
      offset,
      nextOffset: offset + inputs.length < ordinal ? offset + inputs.length : null,
      inputs,
    };
  }
  component(pointer: string): unknown {
    const component = this.record(this.value(pointer));
    const root = this.record(this.manifest.root);
    if (component.kind !== 'object' || root.kind !== 'object') throw new Error('Expected component and task objects');
    const fields = component.entries;
    const componentId = fields.component_id ?? fields.componentId;
    const sourceKey = ['sourceInput', 'source', 'sharedSource'].find(
      (key) => root.entries[key] && typeof root.entries[key] === 'object',
    );
    const definitions: unknown[] = [];
    if (sourceKey) {
      const source = this.record(root.entries[sourceKey]!);
      const files =
        source.kind === 'object' && source.entries.files && typeof source.entries.files === 'object'
          ? this.record(source.entries.files)
          : undefined;
      if (files?.kind === 'array')
        files.entries.forEach((value, i) => {
          const file = this.record(value);
          if (file.kind !== 'object') return;
          const refs = file.entries.componentRefs
            ? (this.expand(file.entries.componentRefs, Infinity) as Array<{ componentId: string; roles: string[] }>)
            : [];
          const owner =
            typeof componentId === 'string' &&
            refs.some((ref) => ref.componentId === componentId && ref.roles.includes('definition'));
          if (
            owner ||
            [file.entries.path, file.entries.canonicalPath].some(
              (path) => typeof path === 'string' && [fields.source, fields.sourcePath].includes(path),
            )
          )
            definitions.push({ pointer: `/${sourceKey}/files/${i}`, file: this.expand(value, Infinity) });
        });
    }
    return {
      identity: { name: fields.name, source: fields.source, componentId },
      definitions,
      definitionStatus: definitions.length ? 'indexed' : 'not-captured',
      props: fields.props ? this.expand(fields.props, Infinity) : undefined,
      slots: fields.slots ? this.expand(fields.slots, Infinity) : undefined,
      sourceInputs: fields.sourceCandidates
        ? this.expand(fields.sourceCandidates, 0)
        : { status: 'withheld-or-unavailable' },
      componentFacts: fields.componentFacts
        ? this.expand(fields.componentFacts, 0)
        : { status: 'withheld-or-unavailable' },
    };
  }
  private *textChunks(value: EvidenceValue | undefined): Generator<string> {
    if (typeof value === 'string') {
      yield value;
      return;
    }
    if (value === undefined) return;
    if (value === null || typeof value !== 'object' || this.metadata(value).kind !== 'text')
      throw new Error('Expected captured source text');
    for (const entry of this.entries(value)) yield String(entry.value);
  }
  source(pointer: string, start: number, end: number, offset = 0): unknown {
    if (
      !Number.isSafeInteger(start) ||
      start < 1 ||
      !Number.isSafeInteger(end) ||
      end < start ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      throw new Error('Expected inclusive source lines and nonnegative offset');
    const file = this.fields(this.value(pointer), ['fileId', 'path', 'coverage', 'partial', 'content', 'ranges']);
    const covered: Array<{ startLine: number; endLine: number; text: string }> = [];
    const coverage = new SourceCoverage(start, end);
    const metadataBytes = Buffer.byteLength(
      JSON.stringify({
        fileId: file.fileId,
        path: file.path,
        coverage: file.coverage,
        partial: file.partial,
        requested: { start, end },
      }),
    );
    let remaining = Math.max(0, Math.floor((EVIDENCE_PAGE_BYTES - metadataBytes - 256 * 1024) / 6));
    let position = 0,
      nextOffset: number | null = null;

    const ranges = file.ranges && typeof file.ranges === 'object' ? this.entries(file.ranges) : [];
    try {
      for (const encoded of ranges) {
        const range = this.fields(encoded.value, ['startLine', 'endLine', 'displayStartLine', 'text']);
        if (typeof range.startLine !== 'number' || typeof range.endLine !== 'number')
          throw new Error('Invalid source range');
        const from = Math.max(start, range.startLine),
          to = Math.min(end, range.endLine);
        if (from > to) continue;
        coverage.add(from, to);
        const first =
          range.text !== undefined
            ? from - range.startLine + 1
            : Number(range.displayStartLine ?? 1) + from - range.startLine;
        const last = first + to - from;
        let line = 1,
          output = '',
          emittedLine = false,
          stopped = false;
        const accept = (text: string): void => {
          const segmentStart = position;
          position += text.length;
          if (stopped || segmentStart + text.length <= offset) return;
          const skip = Math.max(0, offset - segmentStart);
          const selected = text.slice(skip);
          const count = Math.min(remaining, selected.length);
          if (covered.length >= 512) {
            stopped = true;
            if (nextOffset === null) nextOffset = segmentStart + skip;
            return;
          }
          output += selected.slice(0, count);
          remaining -= count;
          if (count < selected.length) {
            stopped = true;
            if (nextOffset === null) nextOffset = segmentStart + skip + count;
          }
        };
        for (const chunk of this.textChunks(range.text ?? file.content)) {
          let cursor = 0;
          for (let i = 0; i <= chunk.length; i++)
            if (i === chunk.length || chunk[i] === '\n') {
              if (line >= first && line <= last) {
                if (!emittedLine && line > first) accept('\n');
                accept(chunk.slice(cursor, i));
                emittedLine = true;
              }
              if (i < chunk.length) {
                line++;
                emittedLine = false;
              }
              cursor = i + 1;
            }
        }
        if (position >= offset && covered.length < 512 && (output.length || (!stopped && position === offset)))
          covered.push({ startLine: from, endLine: to, text: output });
        if (covered.length >= 512 && nextOffset === null) nextOffset = position + 1;
        position++;
      }
      const { gaps, totalGaps } = coverage.finish();
      const coverageComplete = totalGaps === 0;
      if (nextOffset !== null && nextOffset >= position) nextOffset = null;
      return {
        fileId: file.fileId,
        path: file.path,
        coverage: file.coverage,
        partial: file.partial,
        requested: { start, end },
        ranges: covered,
        gaps,
        ...(totalGaps > gaps.length ? { gapsComplete: false, totalGaps } : {}),
        complete: coverageComplete && nextOffset === null,
        ...(offset || nextOffset !== null ? { offset, nextOffset, coverageComplete } : {}),
      };
    } finally {
      coverage.close();
    }
  }
  candidates(pointer: string, name: string): unknown {
    const captured = this.capturedView();
    const componentId = this.componentIdentity(pointer);
    const sessionId = captured.reference.binding.sessionId;
    const row = captured.db
      .prepare(
        `SELECT representation_candidates_json, source_defaults_json, ${PROP_SOURCE_GRAPH_COLUMNS} FROM raw_props WHERE session_id = ? AND component_id = ? AND name = ?`,
      )
      .get(sessionId, componentId, name) as
      | (PropSourceGraphRow & { representation_candidates_json: string | null; source_defaults_json: string | null })
      | undefined;
    if (!row) throw new Error('Expected one exact source input');
    if (row.representation_candidates_json === null && row.source_root_id === null)
      throw new Error(
        'Source graph unavailable for this input; re-run extraction if this session predates stored source graphs',
      );
    const reader = captured.reader;
    const graph =
      row.representation_candidates_json === null
        ? undefined
        : loadSourceGraphFromRow(captured.db, sessionId, row, {
            fileById: (fileId) => reader.fileById(fileId),
            bindLocation: (location) => reader.bindLocation(location),
          });
    if (!graph) throw new Error('Representation candidates were not stored for this input; re-run extraction');
    return expandRepresentationCandidates(
      JSON.parse(row.representation_candidates_json!) as StoredRepresentationCandidates,
      row.source_defaults_json === null ? null : (JSON.parse(row.source_defaults_json) as StoredSourceDefaults),
      componentId,
      name,
      graph,
    );
  }
  private capturedView() {
    if (!this.captured) throw new Error('Captured source evidence unavailable');
    this.captured.assertCurrent();
    return this.captured;
  }
  private capturedSource() {
    return this.capturedView().reader;
  }
  private componentIdentity(pointer: string): string {
    const fields = this.fields(this.value(pointer), ['component_id', 'componentId', 'name', 'source']);
    const id = fields.component_id ?? fields.componentId;
    if (typeof id === 'string') return id;
    if (typeof fields.name !== 'string' || typeof fields.source !== 'string')
      throw new Error('Expected component identity');
    return deriveComponentId(fields.name, fields.source);
  }
  componentUsages(pointer: string, offset = 0, limit = 20): unknown {
    const declaration = this.exact(`${pointer}/componentFacts/sourceObservations/componentDeclarationId`);
    if (typeof declaration !== 'string') throw new Error('Component declaration unavailable');
    return {
      componentDeclarationId: declaration,
      ...this.capturedSource().ownerEvidence(declaration, offset, limit, { includeUsages: true }),
    };
  }
  componentStories(pointer: string, offset = 0, limit = 20): unknown {
    return this.capturedSource().ownerEvidence(this.componentIdentity(pointer), offset, limit, {
      includeStories: true,
    });
  }
  componentFiles(pointer: string, offset = 0, limit = 20): unknown {
    return this.capturedSource().readOwner(this.componentIdentity(pointer), offset, limit);
  }
  propEvidence(pointer: string, name: string, offset = 0, limit = 20): unknown {
    const page = this.capturedSource().storyPropEvidence(this.componentIdentity(pointer), name, offset, limit);
    return {
      ...page,
      entries: page.entries.map((entry) => {
        const values = entry.entry === 'story' ? entry.args : entry.props;
        return {
          evidenceOrdinal: entry.evidenceOrdinal,
          entry: entry.entry,
          path: entry.path,
          title: entry.title,
          story: entry.entry === 'story' ? entry.exportName : entry.story,
          line: entry.line,
          value: (values as Record<string, unknown> | undefined)?.[name],
        };
      }),
    };
  }
  findSymbol(name: string, offset = 0, limit = 20): unknown {
    return this.capturedSource().findSymbol(name, offset, limit);
  }
  readLocation(ordinal: number): unknown {
    const reader = this.capturedSource();
    const row = reader.evidenceAt(ordinal);
    const location = (
      row.locationRef
        ? reader.readBoundedRecord(row.locationRef, 65536)
        : row.kind === 'usage'
          ? row.payload
          : { fileId: null, canonicalPath: row.payload.path, startLine: row.payload.line, endLine: row.payload.line }
    ) as { fileId?: string | null; canonicalPath?: string | null; startLine?: number | null; endLine?: number | null };
    const file = (location.fileId ? reader.fileById(location.fileId) : undefined) ?? row.file;
    const start = location.startLine ?? undefined;
    const result = {
      evidenceOrdinal: ordinal,
      evidenceKind: row.kind,
      path: file?.displayPath ?? location.canonicalPath ?? null,
      startLine: start ?? null,
      endLine: location.endLine ?? start ?? null,
      location,
    };
    if (!file || start === undefined || file.kind === 'unavailable')
      return { ...result, snippet: { status: 'unavailable' } };
    const last = Math.min(Math.max(location.endLine ?? start, start), start + 39);
    let text = '',
      truncated = false;
    for (let offset: number | null = 0; offset !== null && !truncated; ) {
      const page = reader.readFileChunks(file, offset, 20);
      for (const chunk of page.entries) {
        if (chunk.startLine > last) {
          offset = null;
          break;
        }
        chunk.text.split('\n').forEach((segment, index, parts) => {
          const line = chunk.startLine + index;
          if (line < start || line > last || truncated) return;
          text += segment + (index < parts.length - 1 && line < last ? '\n' : '');
          if (text.length > 16384) {
            text = text.slice(0, 16384);
            truncated = true;
          }
        });
      }
      if (offset !== null) offset = page.nextOffset;
    }
    return { ...result, snippet: { startLine: start, endLine: last, text, truncated } };
  }
}

export function readEvidenceBatch(directory: string, value: unknown): EvidenceReadBatchResult {
  const batch = validateEvidenceReadBatch(value);
  const reader = new IndexedEvidenceReader(directory);
  try {
    return dispatchEvidenceReadBatch(reader, batch);
  } finally {
    reader.close();
  }
}

export function runEvidenceReader(
  args: readonly string[],
  readInput: () => string = () => readFileSync(0, 'utf8'),
): unknown {
  const [directory, operation, ...values] = args;
  if (!directory) throw new Error('Missing immutable evidence directory');
  if (operation === 'batch') {
    if (args.length !== 2) throw new Error('Unexpected trailing arguments; batch takes one JSON envelope on stdin');
    return readEvidenceBatch(directory, JSON.parse(readInput()) as unknown);
  }
  if (operation === 'help') {
    if (args.length !== 2) throw new Error('Unexpected trailing arguments; help takes no arguments');
    return {
      usage: evidenceReaderUsage(
        [process.execPath, process.argv[1] ?? 'read.mjs', directory].map(shellArgument).join(' '),
      ),
    };
  }
  const request = validateEvidenceReadOperation(parseEvidenceReadArguments(operation, values));
  const reader = new IndexedEvidenceReader(directory);
  try {
    return dispatchEvidenceReadOperation(reader, request);
  } finally {
    reader.close();
  }
}
