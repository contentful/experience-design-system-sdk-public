import { createRequire } from 'node:module';
import { basename, dirname } from 'node:path';
import ts from 'typescript';

type Snapshot = { getText(start: number, end: number): string; getLength(): number };
type Read = (fileName: string, settings: { target?: number }, snapshot: Snapshot, ...rest: unknown[]) => unknown;
type Registry = Record<'createOrUpdateSourceFile' | 'acquireDocument', Read>;

const libDirectory = dirname(ts.sys.getExecutingFilePath());
const tsMorph = createRequire(import.meta.url).resolve('ts-morph');
const { DocumentRegistry } = createRequire(tsMorph)('@ts-morph/common') as {
  DocumentRegistry: { prototype: Registry };
};
const parsed = new Map<string, { text: string; sourceFile: unknown }>();

for (const method of ['createOrUpdateSourceFile', 'acquireDocument'] as const) {
  const read = DocumentRegistry.prototype[method];
  DocumentRegistry.prototype[method] = function (this: Registry, fileName, settings, snapshot, ...rest) {
    if (dirname(fileName) !== libDirectory || !/^lib\..*d\.ts$/.test(basename(fileName)))
      return read.call(this, fileName, settings, snapshot, ...rest);
    const key = `${settings.target}:${fileName}`;
    const text = snapshot.getText(0, snapshot.getLength());
    const cached = parsed.get(key);
    if (cached?.text === text) return cached.sourceFile;
    const sourceFile = read.call(this, fileName, settings, snapshot, ...rest);
    parsed.set(key, { text, sourceFile });
    return sourceFile;
  };
}
