import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { ensureFixture } from './generate-fixtures.ts';
import { FS_FIXTURE_BYTES, fixturePath } from './sizes.ts';

test('ensureFixture creates a small fixture of the right size', async () => {
  const p = await ensureFixture('small');
  assert.equal(p, fixturePath('small'));
  const info = await stat(p);
  assert.equal(info.size, FS_FIXTURE_BYTES.small);
});
