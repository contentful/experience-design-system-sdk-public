import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const backend = JSON.parse(readFileSync(new URL('../project.json', import.meta.url), 'utf8'));
const client = JSON.parse(
  readFileSync(new URL('../../experience-design-system-client/project.json', import.meta.url), 'utf8'),
);

describe('backend build orchestration', () => {
  it('uses one graph that runs TypeScript emission', () => {
    expect(backend.targets.build.executor).toBe('nx:noop');
    expect(backend.targets.build.dependsOn).toEqual(['compile']);
  });

  it('keeps separate live outputs without restoring over runtime directories', () => {
    expect(backend.targets.build.cache).toBe(false);
    expect(backend.targets.build.outputs).toEqual([]);
    expect(backend.targets.compile.outputs).toEqual([
      '{options.outputPath}/src',
      '{options.outputPath}/test',
      '{options.outputPath}/package.json',
    ]);
    expect(backend.targets.compile.cache).toBe(false);
    expect(backend.targets.compile.inputs).toContain('{workspaceRoot}/pnpm-lock.yaml');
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

  it('keeps the compile watcher uncached and preserves sibling outputs', () => {
    const watcher = backend.targets['compile-watch'];
    expect(watcher.cache).toBe(false);
    expect(watcher.dependsOn).toEqual([]);
    expect(watcher.options).toEqual({ ...backend.targets.compile.options, watch: true, clean: false });
  });

  it('runs the compile watcher after an initial build in dev', () => {
    expect(backend.targets.dev.options.commands).toEqual([
      'nx build experience-design-system-backend-pipeline',
      'nx run experience-design-system-backend-pipeline:compile-watch',
    ]);
  });
});
