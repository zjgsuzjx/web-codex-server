import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  defaultCodeSyncConfig,
  normalizeCodeSyncConfig,
  readCodeSyncConfig,
  toggleCodeSyncPath,
} from '../src/features/files/lib/code-sync.ts';

const roots = new Set(['A', 'AB']);
const config = { ...defaultCodeSyncConfig(), source: 'D:\\Projects' };

test('selecting another top-level folder replaces the whole previous selection', () => {
  const children = new Map([
    ['A', [{ path: 'A/B' }, { path: 'A/D' }]],
    ['A/B', [{ path: 'A/B/C' }, { path: 'A/B/skip.txt' }]],
  ]);
  const partial = toggleCodeSyncPath(['A'], 'A/B/skip.txt', children);
  assert.deepEqual(partial.toSorted(), ['A/B/C', 'A/D']);
  assert.deepEqual(toggleCodeSyncPath(partial, 'A', children), ['A']);
  assert.deepEqual(toggleCodeSyncPath(partial, 'AB', children), ['AB']);
  assert.deepEqual(toggleCodeSyncPath(partial, 'AB/file.txt', children), ['AB/file.txt']);
  assert.deepEqual(toggleCodeSyncPath(['A'], 'A', children), []);
});

test('script settings require exactly one known top-level folder', () => {
  assert.deepEqual(normalizeCodeSyncConfig({ ...config, paths: ['A/B/C', 'A/D'] }, roots).paths, [
    'A/B/C',
    'A/D',
  ]);
  assert.throws(
    () => normalizeCodeSyncConfig({ ...config, paths: ['A/D', 'AB/file'] }, roots),
    /一级文件夹/,
  );
  assert.throws(
    () => normalizeCodeSyncConfig({ ...config, paths: ['readme.txt'] }, roots),
    /一级文件夹/,
  );
});

test('existing settings retain a valid scope and clear only an incompatible selection', (t) => {
  let saved = { ...config, archive: 'local-backup.7z', paths: ['A/B/C', 'A/D'] };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    value: { getItem: () => JSON.stringify(saved) },
    configurable: true,
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  assert.deepEqual(readCodeSyncConfig('code-sync', roots), saved);
  saved = { ...saved, paths: ['A/D', 'AB/file'] };
  assert.deepEqual(readCodeSyncConfig('code-sync', roots), { ...saved, paths: [] });
});
