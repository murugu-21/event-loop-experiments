import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { fsRouter } from './fs.ts';
import { ensureAllFixtures } from '../generate-fixtures.ts';
import { FS_FIXTURE_BYTES } from '../sizes.ts';

const app = express();
app.use('/fs', fsRouter);

before(async () => {
  await ensureAllFixtures();
});

test('GET /fs/sync returns byte count for the tier', async () => {
  const res = await request(app).get('/fs/sync?size=small');
  assert.equal(res.status, 200);
  assert.equal(res.body.bytes, FS_FIXTURE_BYTES.small);
  assert.equal(res.body.tier, 'small');
});

test('GET /fs/async returns byte count for the tier', async () => {
  const res = await request(app).get('/fs/async?size=medium');
  assert.equal(res.status, 200);
  assert.equal(res.body.bytes, FS_FIXTURE_BYTES.medium);
});

test('unknown size returns 400', async () => {
  const res = await request(app).get('/fs/async?size=huge');
  assert.equal(res.status, 400);
});
