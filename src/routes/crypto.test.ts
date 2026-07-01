import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { cryptoRouter, initCrypto } from './crypto.ts';
import { AES_PAYLOAD_BYTES } from '../sizes.ts';

const app = express();
app.use('/crypto', cryptoRouter);

before(async () => {
  await initCrypto();
});

test('POST /crypto/encrypt returns ciphertext length for the tier', async () => {
  const res = await request(app).post('/crypto/encrypt?size=small');
  assert.equal(res.status, 200);
  assert.equal(res.body.tier, 'small');
  assert.equal(res.body.plaintextBytes, AES_PAYLOAD_BYTES.small);
  // AES-GCM ciphertext = plaintext + 16-byte auth tag
  assert.equal(res.body.ciphertextBytes, AES_PAYLOAD_BYTES.small + 16);
});

test('unknown size returns 400', async () => {
  const res = await request(app).post('/crypto/encrypt?size=huge');
  assert.equal(res.status, 400);
});
