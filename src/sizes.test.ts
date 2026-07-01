import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSizeTier, fixturePath, FS_FIXTURE_BYTES, SIZE_TIERS } from './sizes.ts';

test('SIZE_TIERS lists all three tiers', () => {
  assert.deepEqual([...SIZE_TIERS], ['small', 'medium', 'large']);
});

test('isSizeTier accepts valid tiers and rejects others', () => {
  assert.equal(isSizeTier('small'), true);
  assert.equal(isSizeTier('large'), true);
  assert.equal(isSizeTier('huge'), false);
  assert.equal(isSizeTier(undefined), false);
});

test('FS_FIXTURE_BYTES uses the documented sizes', () => {
  assert.equal(FS_FIXTURE_BYTES.small, 16 * 1024);
  assert.equal(FS_FIXTURE_BYTES.medium, 1024 * 1024);
  assert.equal(FS_FIXTURE_BYTES.large, 16 * 1024 * 1024);
});

test('fixturePath is absolute and tier-specific', () => {
  const p = fixturePath('medium');
  assert.equal(p.startsWith('/'), true);
  assert.match(p, /medium/);
});
