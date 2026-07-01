import express from 'express';
import type { Express } from 'express';
import { fileURLToPath } from 'node:url';
import { fsRouter } from './routes/fs.ts';
import { cryptoRouter, initCrypto } from './routes/crypto.ts';
import { ensureAllFixtures } from './generate-fixtures.ts';

export async function createApp(): Promise<Express> {
  await ensureAllFixtures();
  await initCrypto();

  const app = express();
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.use('/fs', fsRouter);
  app.use('/crypto', cryptoRouter);
  return app;
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const app = await createApp();
  app.listen(port, () => {
    console.log(`event-loop-experiments listening on http://localhost:${port}`);
    console.log(`UV_THREADPOOL_SIZE=${process.env.UV_THREADPOOL_SIZE ?? '(default 4)'}`);
  });
}
