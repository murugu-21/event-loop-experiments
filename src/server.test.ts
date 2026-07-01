import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from './server.ts';

test('GET /healthz returns ok', async () => {
  const app = await createApp();
  const res = await request(app).get('/healthz');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ok');
});

test('routers are mounted', async () => {
  const app = await createApp();
  const fs = await request(app).get('/fs/async?size=small');
  assert.equal(fs.status, 200);
  const enc = await request(app).post('/crypto/encrypt?size=small');
  assert.equal(enc.status, 200);
});
