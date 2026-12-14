import { expect, it } from 'vitest';
import {
  keyAction,
  phaseOf,
  type FileCounts,
  type ScanResult,
} from '../../../src/tui/import/steps/03-path-validation/logic.js';

function counts(overrides: Partial<FileCounts> = {}): FileCounts {
  return { tsx: 0, ts: 0, vue: 0, astro: 0, jsx: 0, js: 0, json: 0, other: 0, total: 0, ...overrides };
}

function scanned(overrides: Partial<FileCounts> = {}): ScanResult {
  return { ok: true, counts: counts(overrides), filePaths: [], warnings: [] };
}

const ENTER = { return: true, escape: false };

it('counts .json files only when the import generates tokens', () => {
  const jsonOnly = scanned({ json: 3, total: 3 });
  expect(phaseOf(jsonOnly, { hasTokens: true })).toBe('ready');
  expect(phaseOf(jsonOnly, { hasTokens: false })).toBe('empty');
});

it('lets Enter confirm only when the scan is ready', () => {
  expect(keyAction('ready', '', ENTER)).toBe('confirm');
  expect(keyAction('empty', '', ENTER)).not.toBe('confirm');
  expect(keyAction('failed', '', ENTER)).not.toBe('confirm');
  expect(keyAction('scanning', '', ENTER)).toBeUndefined();
});

it('is empty when the only files are not importable', () => {
  expect(phaseOf(scanned({ other: 4, total: 4 }))).toBe('empty');
});
