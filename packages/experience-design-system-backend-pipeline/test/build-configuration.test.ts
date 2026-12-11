import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const backend = JSON.parse(readFileSync(new URL('../project.json', import.meta.url), 'utf8'));
const client = JSON.parse(
  readFileSync(new URL('../../experience-design-system-client/project.json', import.meta.url), 'utf8'),
);

describe('backend build orchestration', () => {
  it('uses one graph and orders the standalone bundle after TypeScript emission', () => {
    expect(backend.targets.build.executor).toBe('nx:noop');
    expect(backend.targets.build.dependsOn).toEqual(['compile', 'bundle-evidence-reader']);
    const reader = backend.targets['bundle-evidence-reader'];
    expect(reader.dependsOn).toEqual(['compile']);
    expect(reader.options.deleteOutputPath).toBe(false);
    expect(reader.options.skipTypeCheck).toBe(true);
  });

  it('keeps separate live outputs without restoring over runtime directories', () => {
    expect(backend.targets.build.cache).toBe(false);
    expect(backend.targets.build.outputs).toEqual([]);
    expect(backend.targets.compile.outputs).toEqual([
      '{options.outputPath}/src',
      '{options.outputPath}/test',
      '{options.outputPath}/package.json',
    ]);
    for (const name of ['compile', 'bundle-evidence-reader']) {
      expect(backend.targets[name].cache).toBe(false);
      expect(backend.targets[name].inputs).toContain('{workspaceRoot}/pnpm-lock.yaml');
    }
  });

  it('invalidates code generation for generator and configuration changes', () => {
    expect(client.targets.codegen.cache).toBe(true);
    for (const input of [
      '{projectRoot}/openapi.json',
      '{projectRoot}/bin/**/*',
      '{projectRoot}/tsconfig.json',
      '{projectRoot}/package.json',
      '{workspaceRoot}/pnpm-lock.yaml',
    ]) {
      expect(client.targets.codegen.inputs).toContain(input);
    }
  });

  it('keeps both development watchers uncached and preserves sibling outputs', () => {
    for (const name of ['compile', 'bundle-evidence-reader']) {
      const watcher = backend.targets[`${name}-watch`];
      expect(watcher.cache).toBe(false);
      expect(watcher.options.watch).toBe(true);
      expect(watcher.dependsOn).toEqual([]);
      if (name === 'compile') expect(watcher.options.clean).toBe(false);
      else expect(watcher.options.deleteOutputPath).toBe(false);
      expect(watcher.options).toEqual({
        ...backend.targets[name].options,
        watch: true,
        ...(name === 'compile' ? { clean: false } : {}),
      });
    }
  });

  it('runs both watchers after an initial build in dev', () => {
    expect(backend.targets.dev.options.commands).toEqual([
      'nx build experience-design-system-backend-pipeline',
      'nx run-many --projects=experience-design-system-backend-pipeline --targets=compile-watch,bundle-evidence-reader-watch --parallel=2',
    ]);
  });
});
