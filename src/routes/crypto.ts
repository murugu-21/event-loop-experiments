import { Router } from 'express';
import { webcrypto, randomBytes } from 'node:crypto';
import { AES_PAYLOAD_BYTES, SIZE_TIERS, isSizeTier } from '../sizes.ts';
import type { SizeTier } from '../sizes.ts';

const { subtle } = webcrypto;

let key: webcrypto.CryptoKey | undefined;
const payloads = new Map<SizeTier, Uint8Array>();

export async function initCrypto(): Promise<void> {
  key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  for (const tier of SIZE_TIERS) {
    payloads.set(tier, new Uint8Array(randomBytes(AES_PAYLOAD_BYTES[tier])));
  }
}

export const cryptoRouter: Router = Router();

cryptoRouter.post('/encrypt', async (req, res) => {
  const size = req.query.size;
  if (!isSizeTier(size)) {
    res.status(400).json({ error: `size must be one of small|medium|large, got ${String(size)}` });
    return;
  }
  if (!key) {
    res.status(500).json({ error: 'crypto not initialised; call initCrypto() at startup' });
    return;
  }
  const plaintext = payloads.get(size)!;
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const cipher = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  res.json({ tier: size, plaintextBytes: plaintext.byteLength, ciphertextBytes: cipher.byteLength });
});
