import { Router } from 'express';
import type { Request, Response } from 'express';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fixturePath, isSizeTier } from '../sizes.ts';
import type { SizeTier } from '../sizes.ts';

export const fsRouter: Router = Router();

function resolveTier(req: Request, res: Response): SizeTier | null {
  const size = req.query.size;
  if (!isSizeTier(size)) {
    res.status(400).json({ error: `size must be one of small|medium|large, got ${String(size)}` });
    return null;
  }
  return size;
}

fsRouter.get('/sync', (req, res) => {
  const tier = resolveTier(req, res);
  if (tier === null) return;
  const buf = readFileSync(fixturePath(tier));
  res.json({ tier, bytes: buf.length });
});

fsRouter.get('/async', async (req, res) => {
  const tier = resolveTier(req, res);
  if (tier === null) return;
  const buf = await readFile(fixturePath(tier));
  res.json({ tier, bytes: buf.length });
});
