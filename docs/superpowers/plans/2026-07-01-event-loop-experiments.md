# Event Loop Utilization Experiments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an OpenTelemetry-instrumented Express server (TypeScript) plus k6 load tests and a Prometheus/Grafana stack to measure event-loop utilization for (1) sync vs async file reads and (2) async AES-256 encryption under scaling concurrency.

**Architecture:** The Express app runs on the host so `UV_THREADPOOL_SIZE` can be swept via env. It exports OTLP/HTTP metrics to an OpenTelemetry Collector running in Docker Compose; the collector re-exports to Prometheus, which Grafana reads. k6 runs on the host, drives HTTP load, and remote-writes its own metrics into Prometheus so ELU and offered load align on one dashboard.

**Tech Stack:** Node 24, TypeScript (native type stripping, no build step), Express, `@opentelemetry/sdk-node` + `instrumentation-runtime-node`, OpenTelemetry Collector, Prometheus, Grafana, k6.

## Global Constraints

- **Node ≥ 24.** TypeScript is executed directly via Node native type stripping — **no build step, no `tsc` emit.**
- **`erasableSyntaxOnly` TypeScript only:** no `enum`, no `namespace`, no parameter properties. Use `import type` for type-only imports (`verbatimModuleSyntax`).
- **Relative imports include the `.ts` extension** (required by Node's runtime resolver), e.g. `import { fixturePath } from './sizes.ts'`.
- **ESM everywhere** (`"type": "module"`).
- **Ports (fixed, do not collide):** app `:3000`, Grafana `:3001`, OTLP HTTP `:4318`, collector Prometheus exporter `:8889`, Prometheus `:9090`.
- **Metric of record:** `nodejs_eventloop_utilization` (Prometheus name) from `@opentelemetry/instrumentation-runtime-node`.
- **Size tiers** (`SizeTier = 'small' | 'medium' | 'large'`): FS fixtures 16 KB / 1 MB / 16 MB; AES payloads 64 KB / 512 KB / 4 MB.
- Tests use the built-in `node:test` runner + `supertest`. Test command: `node --test 'src/**/*.test.ts'`.

---

### Task 1: Project scaffolding

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `.gitignore`

**Interfaces:**
- Consumes: nothing.
- Produces: npm scripts `start`, `dev`, `fixtures`, `test`; installed dependencies; `fixtures/` and `node_modules/` ignored by git.

- [ ] **Step 1: Create `package.json`**

```json
{
  "name": "event-loop-experiments",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "engines": { "node": ">=24" },
  "scripts": {
    "start": "node --import ./src/telemetry.ts src/server.ts",
    "dev": "node --watch --import ./src/telemetry.ts src/server.ts",
    "fixtures": "node src/generate-fixtures.ts",
    "test": "node --test 'src/**/*.test.ts'"
  },
  "dependencies": {
    "@opentelemetry/auto-instrumentations-node": "^0.62.0",
    "@opentelemetry/exporter-metrics-otlp-http": "^0.205.0",
    "@opentelemetry/instrumentation-runtime-node": "^0.18.0",
    "@opentelemetry/resources": "^2.0.0",
    "@opentelemetry/sdk-metrics": "^2.0.0",
    "@opentelemetry/sdk-node": "^0.205.0",
    "@opentelemetry/semantic-conventions": "^1.30.0",
    "express": "^5.1.0"
  },
  "devDependencies": {
    "@types/express": "^5.0.0",
    "@types/node": "^24.0.0",
    "@types/supertest": "^6.0.0",
    "supertest": "^7.1.0",
    "tsx": "^4.20.0",
    "typescript": "^5.9.0"
  }
}
```

- [ ] **Step 2: Create `tsconfig.json`**

```json
{
  "compilerOptions": {
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "target": "esnext",
    "lib": ["esnext"],
    "strict": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src"]
}
```

- [ ] **Step 3: Create `.gitignore`**

```gitignore
node_modules/
fixtures/
*.log
.DS_Store
```

- [ ] **Step 4: Install dependencies**

Run: `npm install`
Expected: completes without error; `node_modules/` created; `package-lock.json` written.

- [ ] **Step 5: Verify type-check passes on empty source tree**

Run: `mkdir -p src && npx tsc --noEmit`
Expected: exits 0 with no output (no `.ts` files yet, so nothing to check).

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json tsconfig.json .gitignore
git commit -m "chore: scaffold typescript express project"
```

---

### Task 2: Shared size definitions + fixture generator

**Files:**
- Create: `src/sizes.ts`
- Create: `src/sizes.test.ts`
- Create: `src/generate-fixtures.ts`
- Create: `src/generate-fixtures.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `type SizeTier = 'small' | 'medium' | 'large'`
  - `const SIZE_TIERS: readonly SizeTier[]`
  - `const FS_FIXTURE_BYTES: Record<SizeTier, number>`
  - `const AES_PAYLOAD_BYTES: Record<SizeTier, number>`
  - `const FIXTURES_DIR: string`
  - `function isSizeTier(value: unknown): value is SizeTier`
  - `function fixturePath(tier: SizeTier): string`
  - `async function ensureFixture(tier: SizeTier): Promise<string>` (returns absolute path, creates the file if missing/wrong-size)
  - `async function ensureAllFixtures(): Promise<string[]>`

- [ ] **Step 1: Write the failing test for `sizes.ts`**

Create `src/sizes.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test 'src/**/*.test.ts'`
Expected: FAIL — cannot resolve `./sizes.ts`.

- [ ] **Step 3: Write `src/sizes.ts`**

```ts
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export type SizeTier = 'small' | 'medium' | 'large';

export const SIZE_TIERS: readonly SizeTier[] = ['small', 'medium', 'large'] as const;

export const FS_FIXTURE_BYTES: Record<SizeTier, number> = {
  small: 16 * 1024,
  medium: 1024 * 1024,
  large: 16 * 1024 * 1024,
};

export const AES_PAYLOAD_BYTES: Record<SizeTier, number> = {
  small: 64 * 1024,
  medium: 512 * 1024,
  large: 4 * 1024 * 1024,
};

// src/sizes.ts -> project root -> fixtures/
export const FIXTURES_DIR = fileURLToPath(new URL('../fixtures', import.meta.url));

export function isSizeTier(value: unknown): value is SizeTier {
  return typeof value === 'string' && (SIZE_TIERS as readonly string[]).includes(value);
}

export function fixturePath(tier: SizeTier): string {
  return join(FIXTURES_DIR, `${tier}.bin`);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test 'src/**/*.test.ts'`
Expected: PASS (4 sizes tests pass).

- [ ] **Step 5: Write the failing test for the fixture generator**

Create `src/generate-fixtures.test.ts`:

```ts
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
```

- [ ] **Step 6: Run test to verify it fails**

Run: `node --test 'src/**/*.test.ts'`
Expected: FAIL — cannot resolve `./generate-fixtures.ts`.

- [ ] **Step 7: Write `src/generate-fixtures.ts`**

```ts
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { FS_FIXTURE_BYTES, FIXTURES_DIR, SIZE_TIERS, fixturePath } from './sizes.ts';
import type { SizeTier } from './sizes.ts';

async function fileHasSize(path: string, bytes: number): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.size === bytes;
  } catch {
    return false;
  }
}

export async function ensureFixture(tier: SizeTier): Promise<string> {
  await mkdir(FIXTURES_DIR, { recursive: true });
  const path = fixturePath(tier);
  const bytes = FS_FIXTURE_BYTES[tier];
  if (await fileHasSize(path, bytes)) return path;
  await writeFile(path, randomBytes(bytes));
  return path;
}

export async function ensureAllFixtures(): Promise<string[]> {
  const paths: string[] = [];
  for (const tier of SIZE_TIERS) {
    paths.push(await ensureFixture(tier));
  }
  return paths;
}

const isMain = process.argv[1] === fileURLToPathSafe(import.meta.url);
if (isMain) {
  const created = await ensureAllFixtures();
  console.log(`Fixtures ready:\n${created.join('\n')}`);
}

function fileURLToPathSafe(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}
```

- [ ] **Step 8: Run tests to verify they pass**

Run: `node --test 'src/**/*.test.ts'`
Expected: PASS (sizes + fixture tests).

- [ ] **Step 9: Verify the fixtures script runs end-to-end**

Run: `npm run fixtures`
Expected: prints `Fixtures ready:` followed by three absolute paths; `ls -la fixtures/` shows `small.bin` (16384), `medium.bin` (1048576), `large.bin` (16777216).

- [ ] **Step 10: Commit**

```bash
git add src/sizes.ts src/sizes.test.ts src/generate-fixtures.ts src/generate-fixtures.test.ts
git commit -m "feat: add size tiers and fixture generator"
```

---

### Task 3: FS routes (sync vs async)

**Files:**
- Create: `src/routes/fs.ts`
- Create: `src/routes/fs.test.ts`

**Interfaces:**
- Consumes: `fixturePath`, `isSizeTier` from `../sizes.ts`; `ensureFixture` from `../generate-fixtures.ts`.
- Produces: `const fsRouter: Router` mounted at `/fs`, exposing `GET /fs/sync` and `GET /fs/async`, each taking `?size=`, returning `{ tier, bytes }` as JSON.

- [ ] **Step 1: Write the failing test**

Create `src/routes/fs.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test 'src/**/*.test.ts'`
Expected: FAIL — cannot resolve `./fs.ts`.

- [ ] **Step 3: Write `src/routes/fs.ts`**

```ts
import { Router } from 'express';
import type { Request, Response } from 'express';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fixturePath, isSizeTier } from '../sizes.ts';

export const fsRouter = Router();

function resolveTier(req: Request, res: Response): string | null {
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
  const buf = readFileSync(fixturePath(tier as never));
  res.json({ tier, bytes: buf.length });
});

fsRouter.get('/async', async (req, res) => {
  const tier = resolveTier(req, res);
  if (tier === null) return;
  const buf = await readFile(fixturePath(tier as never));
  res.json({ tier, bytes: buf.length });
});
```

Note: `resolveTier` returns `string | null`; the `as never` casts satisfy `fixturePath`'s `SizeTier` parameter after the `isSizeTier` guard. If you prefer stricter typing, have `resolveTier` return `SizeTier | null` by importing the type — either is acceptable.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test 'src/**/*.test.ts'`
Expected: PASS (3 fs route tests + earlier tests).

- [ ] **Step 5: Commit**

```bash
git add src/routes/fs.ts src/routes/fs.test.ts
git commit -m "feat: add sync and async fs read routes"
```

---

### Task 4: AES-256 crypto route (libuv threadpool)

**Files:**
- Create: `src/routes/crypto.ts`
- Create: `src/routes/crypto.test.ts`

**Interfaces:**
- Consumes: `AES_PAYLOAD_BYTES`, `isSizeTier` from `../sizes.ts`.
- Produces:
  - `async function initCrypto(): Promise<void>` — generates the AES key and pre-builds per-tier payload buffers; must be called before handling requests.
  - `const cryptoRouter: Router` mounted at `/crypto`, exposing `POST /crypto/encrypt?size=`, returning `{ tier, plaintextBytes, ciphertextBytes }`.

- [ ] **Step 1: Write the failing test**

Create `src/routes/crypto.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test 'src/**/*.test.ts'`
Expected: FAIL — cannot resolve `./crypto.ts`.

- [ ] **Step 3: Write `src/routes/crypto.ts`**

```ts
import { Router } from 'express';
import { webcrypto, randomBytes } from 'node:crypto';
import { AES_PAYLOAD_BYTES, SIZE_TIERS, isSizeTier } from '../sizes.ts';
import type { SizeTier } from '../sizes.ts';

const { subtle, getRandomValues } = webcrypto;

let key: CryptoKey | undefined;
const payloads = new Map<SizeTier, Uint8Array>();

export async function initCrypto(): Promise<void> {
  key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  for (const tier of SIZE_TIERS) {
    payloads.set(tier, new Uint8Array(randomBytes(AES_PAYLOAD_BYTES[tier])));
  }
}

export const cryptoRouter = Router();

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
  const iv = getRandomValues(new Uint8Array(12));
  const cipher = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  res.json({ tier: size, plaintextBytes: plaintext.byteLength, ciphertextBytes: cipher.byteLength });
});
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test 'src/**/*.test.ts'`
Expected: PASS (2 crypto route tests + earlier tests).

- [ ] **Step 5: Commit**

```bash
git add src/routes/crypto.ts src/routes/crypto.test.ts
git commit -m "feat: add async aes-256-gcm encryption route"
```

---

### Task 5: Telemetry initialization

**Files:**
- Create: `src/telemetry.ts`

**Interfaces:**
- Consumes: env `OTEL_EXPORTER_OTLP_ENDPOINT` (default `http://localhost:4318`), `UV_THREADPOOL_SIZE`.
- Produces: side effect only — starts the OTel Node SDK on import, wiring `RuntimeNodeInstrumentation` (source of `nodejs.eventloop.utilization`) and HTTP/Express auto-instrumentation, exporting metrics via OTLP/HTTP. No exports consumed by other modules.

- [ ] **Step 1: Write `src/telemetry.ts`**

```ts
import { NodeSDK } from '@opentelemetry/sdk-node';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';

const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4318';

const sdk = new NodeSDK({
  resource: resourceFromAttributes({
    [ATTR_SERVICE_NAME]: 'event-loop-experiments',
    'uv.threadpool.size': process.env.UV_THREADPOOL_SIZE ?? '4',
  }),
  metricReader: new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter({ url: `${base}/v1/metrics` }),
    exportIntervalMillis: 1000,
  }),
  instrumentations: [
    new RuntimeNodeInstrumentation({ monitoringPrecision: 1000 }),
    getNodeAutoInstrumentations(),
  ],
});

sdk.start();

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    sdk.shutdown().finally(() => process.exit(0));
  });
}
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Verify the SDK loads without a collector present**

Run: `node --import ./src/telemetry.ts -e "setTimeout(() => process.exit(0), 500)"`
Expected: process exits 0. Export attempts to `localhost:4318` may log connection-refused warnings (no collector yet) — that is acceptable and must not crash the process.

- [ ] **Step 4: Commit**

```bash
git add src/telemetry.ts
git commit -m "feat: add opentelemetry sdk with runtime-node instrumentation"
```

---

### Task 6: Express server wiring

**Files:**
- Create: `src/server.ts`

**Interfaces:**
- Consumes: `fsRouter` from `./routes/fs.ts`; `cryptoRouter`, `initCrypto` from `./routes/crypto.ts`; `ensureAllFixtures` from `./generate-fixtures.ts`.
- Produces: `async function createApp(): Promise<import('express').Express>` (awaits `initCrypto` + `ensureAllFixtures`, mounts routers and `GET /healthz`). When run as the main module, calls `createApp()` and listens on `PORT` (default `3000`).

- [ ] **Step 1: Write the failing test**

Create `src/server.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test 'src/**/*.test.ts'`
Expected: FAIL — cannot resolve `./server.ts`.

- [ ] **Step 3: Write `src/server.ts`**

```ts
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
  const port = Number(process.env.PORT ?? 3000);
  const app = await createApp();
  app.listen(port, () => {
    console.log(`event-loop-experiments listening on http://localhost:${port}`);
    console.log(`UV_THREADPOOL_SIZE=${process.env.UV_THREADPOOL_SIZE ?? '(default 4)'}`);
  });
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test 'src/**/*.test.ts'`
Expected: PASS (all tests across all files).

- [ ] **Step 5: Verify the server boots and serves all endpoints**

Run in one shell: `npm start`
In another shell:
```bash
curl -s localhost:3000/healthz
curl -s "localhost:3000/fs/sync?size=small"
curl -s "localhost:3000/fs/async?size=medium"
curl -s -X POST "localhost:3000/crypto/encrypt?size=small"
```
Expected: `{"status":"ok"}`, then `{"tier":"small","bytes":16384}`, `{"tier":"medium","bytes":1048576}`, `{"tier":"small","plaintextBytes":65536,"ciphertextBytes":65552}`. Stop the server with Ctrl-C afterward.

- [ ] **Step 6: Commit**

```bash
git add src/server.ts src/server.test.ts
git commit -m "feat: wire express server with healthz and routers"
```

---

### Task 7: Observability stack (Collector + Prometheus + Grafana)

**Files:**
- Create: `observability/docker-compose.yml`
- Create: `observability/otel-collector-config.yaml`
- Create: `observability/prometheus.yml`
- Create: `observability/grafana/provisioning/datasources/prometheus.yml`
- Create: `observability/grafana/provisioning/dashboards/dashboards.yml`
- Create: `observability/grafana/provisioning/dashboards/elu.json`

**Interfaces:**
- Consumes: OTLP/HTTP metrics from the app on `:4318`; k6 remote-write on `:9090`.
- Produces: running collector (`:4318` in, `:8889` Prometheus out), Prometheus (`:9090`, remote-write receiver enabled), Grafana (`:3001`) with a provisioned Prometheus datasource and an ELU dashboard.

- [ ] **Step 1: Create `observability/otel-collector-config.yaml`**

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318

processors:
  batch: {}

exporters:
  prometheus:
    endpoint: 0.0.0.0:8889

service:
  pipelines:
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [prometheus]
```

- [ ] **Step 2: Create `observability/prometheus.yml`**

```yaml
global:
  scrape_interval: 2s
  evaluation_interval: 2s

scrape_configs:
  - job_name: otel-collector
    static_configs:
      - targets: ['otel-collector:8889']
```

- [ ] **Step 3: Create `observability/docker-compose.yml`**

```yaml
services:
  otel-collector:
    image: otel/opentelemetry-collector-contrib:0.115.1
    command: ['--config=/etc/otel/config.yaml']
    volumes:
      - ./otel-collector-config.yaml:/etc/otel/config.yaml:ro
    ports:
      - '4318:4318'
      - '8889:8889'

  prometheus:
    image: prom/prometheus:v3.1.0
    command:
      - '--config.file=/etc/prometheus/prometheus.yml'
      - '--web.enable-remote-write-receiver'
    volumes:
      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro
    ports:
      - '9090:9090'

  grafana:
    image: grafana/grafana:11.4.0
    environment:
      - GF_AUTH_ANONYMOUS_ENABLED=true
      - GF_AUTH_ANONYMOUS_ORG_ROLE=Admin
      - GF_AUTH_DISABLE_LOGIN_FORM=true
    volumes:
      - ./grafana/provisioning:/etc/grafana/provisioning:ro
    ports:
      - '3001:3000'
    depends_on:
      - prometheus
```

- [ ] **Step 4: Create `observability/grafana/provisioning/datasources/prometheus.yml`**

```yaml
apiVersion: 1
datasources:
  - name: Prometheus
    type: prometheus
    access: proxy
    url: http://prometheus:9090
    isDefault: true
```

- [ ] **Step 5: Create `observability/grafana/provisioning/dashboards/dashboards.yml`**

```yaml
apiVersion: 1
providers:
  - name: default
    type: file
    options:
      path: /etc/grafana/provisioning/dashboards
```

- [ ] **Step 6: Create `observability/grafana/provisioning/dashboards/elu.json`**

```json
{
  "title": "Event Loop Utilization Experiments",
  "uid": "elu-experiments",
  "timezone": "browser",
  "refresh": "5s",
  "time": { "from": "now-15m", "to": "now" },
  "panels": [
    {
      "type": "timeseries",
      "title": "Event Loop Utilization",
      "gridPos": { "h": 8, "w": 12, "x": 0, "y": 0 },
      "fieldConfig": { "defaults": { "min": 0, "max": 1 }, "overrides": [] },
      "targets": [
        { "expr": "nodejs_eventloop_utilization", "legendFormat": "ELU tp={{uv_threadpool_size}}", "refId": "A" }
      ]
    },
    {
      "type": "timeseries",
      "title": "Event Loop Delay (p99, ms)",
      "gridPos": { "h": 8, "w": 12, "x": 12, "y": 0 },
      "targets": [
        { "expr": "nodejs_eventloop_delay_p99_seconds * 1000", "legendFormat": "delay p99 ms", "refId": "A" }
      ]
    },
    {
      "type": "timeseries",
      "title": "k6 Request Rate",
      "gridPos": { "h": 8, "w": 8, "x": 0, "y": 8 },
      "targets": [
        { "expr": "sum(rate(k6_http_reqs_total[10s]))", "legendFormat": "req/s", "refId": "A" }
      ]
    },
    {
      "type": "timeseries",
      "title": "k6 Request Duration (p95, ms)",
      "gridPos": { "h": 8, "w": 8, "x": 8, "y": 8 },
      "targets": [
        { "expr": "k6_http_req_duration_p95", "legendFormat": "p95 ms", "refId": "A" }
      ]
    },
    {
      "type": "timeseries",
      "title": "k6 Virtual Users",
      "gridPos": { "h": 8, "w": 8, "x": 16, "y": 8 },
      "targets": [
        { "expr": "k6_vus", "legendFormat": "VUs", "refId": "A" }
      ]
    }
  ]
}
```

Note: exact k6 Prometheus metric names (`k6_http_reqs_total`, `k6_http_req_duration_p95`, `k6_vus`) depend on the k6 remote-write output version; verify against Prometheus after the first k6 run (Task 9 Step 4) and adjust the `expr` fields if the names differ.

- [ ] **Step 7: Bring the stack up and verify health**

Run: `docker compose -f observability/docker-compose.yml up -d`
Then: `docker compose -f observability/docker-compose.yml ps`
Expected: `otel-collector`, `prometheus`, `grafana` all `running`/`healthy`.

- [ ] **Step 8: Verify ELU reaches Prometheus**

With the stack up, start the app (`npm start`), let it run ~10s, then:
Run: `curl -s 'http://localhost:9090/api/v1/query?query=nodejs_eventloop_utilization' | grep -o '"status":"success"'`
Expected: prints `"status":"success"` and the result array is non-empty (a value is present). Also open `http://localhost:3001` and confirm the "Event Loop Utilization" panel renders a line. Stop the app after.

- [ ] **Step 9: Commit**

```bash
git add observability/
git commit -m "feat: add otel collector, prometheus, and grafana stack"
```

---

### Task 8: k6 load scripts

**Files:**
- Create: `k6/fs.js`
- Create: `k6/crypto.js`

**Interfaces:**
- Consumes: env `BASE_URL` (default `http://localhost:3000`), `ENDPOINT`, `SIZE`, `VUS`, `DURATION`, `TESTID`.
- Produces: k6 scripts runnable with the Prometheus remote-write output.

- [ ] **Step 1: Create `k6/fs.js`**

```js
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const ENDPOINT = __ENV.ENDPOINT || '/fs/async';
const SIZE = __ENV.SIZE || 'medium';
const VUS = Number(__ENV.VUS || 50);
const DURATION = __ENV.DURATION || '30s';

export const options = {
  scenarios: {
    load: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: VUS },
        { duration: DURATION, target: VUS },
        { duration: '10s', target: 0 },
      ],
    },
  },
  tags: { testid: __ENV.TESTID || `fs${ENDPOINT.replace(/\//g, '_')}_${SIZE}` },
};

export default function () {
  const res = http.get(`${BASE}${ENDPOINT}?size=${SIZE}`);
  check(res, { 'status is 200': (r) => r.status === 200 });
}
```

- [ ] **Step 2: Create `k6/crypto.js`**

```js
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const SIZE = __ENV.SIZE || 'medium';
const VUS = Number(__ENV.VUS || 50);
const DURATION = __ENV.DURATION || '30s';

export const options = {
  scenarios: {
    load: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: VUS },
        { duration: DURATION, target: VUS },
        { duration: '10s', target: 0 },
      ],
    },
  },
  tags: { testid: __ENV.TESTID || `crypto_${SIZE}` },
};

export default function () {
  const res = http.post(`${BASE}/crypto/encrypt?size=${SIZE}`);
  check(res, { 'status is 200': (r) => r.status === 200 });
}
```

- [ ] **Step 3: Verify k6 is installed**

Run: `k6 version`
Expected: prints a version. If "command not found", run `brew install k6` first (documented in the README).

- [ ] **Step 4: Smoke-test a k6 script (app + stack must be running)**

Run: `k6 run --vus 2 --duration 5s -e ENDPOINT=/fs/async -e SIZE=small k6/fs.js`
Expected: k6 summary shows `checks` at (or near) 100% passing and `http_req_failed` at 0%.

- [ ] **Step 5: Commit**

```bash
git add k6/
git commit -m "feat: add k6 load scripts for fs and crypto experiments"
```

---

### Task 9: Experiment runner + README

**Files:**
- Create: `run-experiments.sh`
- Create: `README.md`

**Interfaces:**
- Consumes: the running app, the Docker stack, and k6.
- Produces: a preflight-checked sequential sweep runner and full documentation.

- [ ] **Step 1: Create `run-experiments.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
PROM_URL="${PROM_URL:-http://localhost:9090}"
RW_URL="${K6_PROMETHEUS_RW_SERVER_URL:-http://localhost:9090/api/v1/write}"
SIZES=("small" "medium" "large")
VUS="${VUS:-100}"
DURATION="${DURATION:-40s}"

export K6_PROMETHEUS_RW_SERVER_URL="$RW_URL"
export K6_PROMETHEUS_RW_TREND_STATS="p(95),p(99),avg,max"

preflight() {
  echo "== Preflight =="
  curl -sf "${BASE_URL}/healthz" >/dev/null || { echo "App not reachable at ${BASE_URL}. Run 'npm start'."; exit 1; }
  curl -sf "${PROM_URL}/-/healthy" >/dev/null || { echo "Prometheus not reachable at ${PROM_URL}. Run docker compose up."; exit 1; }
  command -v k6 >/dev/null || { echo "k6 not installed. Run 'brew install k6'."; exit 1; }
  echo "OK"
}

run() { # name script endpoint size
  local name="$1" script="$2" endpoint="$3" size="$4"
  echo "== Running ${name} =="
  k6 run -o experimental-prometheus-rw \
    -e BASE_URL="${BASE_URL}" -e VUS="${VUS}" -e DURATION="${DURATION}" \
    -e ENDPOINT="${endpoint}" -e SIZE="${size}" -e TESTID="${name}" \
    "${script}"
  echo "Cooling down 15s so ELU series separate..."
  sleep 15
}

preflight

echo "### Experiment 1: fs.readFileSync vs fs.promises.readFile"
for size in "${SIZES[@]}"; do
  run "fs_sync_${size}"  k6/fs.js "/fs/sync"  "${size}"
  run "fs_async_${size}" k6/fs.js "/fs/async" "${size}"
done

echo "### Experiment 2: async AES-256 (current UV_THREADPOOL_SIZE=${UV_THREADPOOL_SIZE:-4})"
for size in "${SIZES[@]}"; do
  run "crypto_tp${UV_THREADPOOL_SIZE:-4}_${size}" k6/crypto.js "/crypto/encrypt" "${size}"
done

cat <<'EOF'

### Threadpool sweep (manual)
To measure how UV_THREADPOOL_SIZE changes crypto ELU/latency, restart the app
with each size, then re-run this script:

  # terminal running the app — stop it (Ctrl-C), then:
  UV_THREADPOOL_SIZE=8  npm start   # then: ./run-experiments.sh   (crypto only matters)
  UV_THREADPOOL_SIZE=16 npm start   # then: ./run-experiments.sh

Each run tags k6 metrics with testid=crypto_tp<size>_<tier> and the app reports
uv.threadpool.size as a resource attribute, so Grafana can separate them.
EOF
```

- [ ] **Step 2: Make it executable**

Run: `chmod +x run-experiments.sh`
Expected: no output; `ls -l run-experiments.sh` shows the `x` bit.

- [ ] **Step 3: Create `README.md`**

````markdown
# Event Loop Utilization Experiments

An OpenTelemetry-instrumented Express server (TypeScript, no build step) for
measuring Node.js **event loop utilization (ELU)** under load with k6.

Two experiments:
1. `fs.readFileSync` vs `fs.promises.readFile`.
2. Async AES-256-GCM encryption (libuv threadpool) scaling with concurrency and
   `UV_THREADPOOL_SIZE`.

## Prerequisites

- Node ≥ 24 (runs `.ts` directly via native type stripping)
- Docker + Docker Compose
- k6 — `brew install k6`

## Setup

```bash
npm install
npm run fixtures      # generate test files in fixtures/
```

## Run

```bash
# 1. Observability stack (collector + Prometheus + Grafana)
docker compose -f observability/docker-compose.yml up -d

# 2. App (host, so UV_THREADPOOL_SIZE is easy to change)
npm start
#   or sweep the threadpool:
#   UV_THREADPOOL_SIZE=8 npm start

# 3. Load tests
./run-experiments.sh
#   or a single run:
#   K6_PROMETHEUS_RW_SERVER_URL=http://localhost:9090/api/v1/write \
#     k6 run -o experimental-prometheus-rw -e ENDPOINT=/fs/sync -e SIZE=large k6/fs.js
```

Grafana: http://localhost:3001 → dashboard **Event Loop Utilization Experiments**
(anonymous admin, no login).

## Endpoints

| Method | Path | Query | Notes |
|--------|------|-------|-------|
| GET  | `/healthz`         | —              | health check |
| GET  | `/fs/sync`         | `size=small\|medium\|large` | blocks the event loop |
| GET  | `/fs/async`        | `size=…`       | non-blocking |
| POST | `/crypto/encrypt`  | `size=…`       | AES-256-GCM on the threadpool |

## Size tiers

| Tier | FS fixture | AES payload |
|------|-----------|-------------|
| small | 16 KB | 64 KB |
| medium | 1 MB | 512 KB |
| large | 16 MB | 4 MB |

## The metric

`nodejs_eventloop_utilization` (from `@opentelemetry/instrumentation-runtime-node`),
range 0–1. 1.0 means the event loop was never idle. The app also exports
`uv.threadpool.size` as a resource attribute so threadpool sweeps are
distinguishable in Grafana.

## Hypotheses

1. `/fs/sync` drives ELU toward 1.0 as VUs climb; `/fs/async` stays well below.
2. `/crypto/encrypt` keeps main-thread ELU low while concurrency ≤ threadpool
   size; beyond that, latency rises (threadpool queueing) while ELU stays modest.
   Larger `UV_THREADPOOL_SIZE` raises the saturation point.

## Findings

_Record observed ELU / latency numbers here after the first full run._

## Teardown

```bash
docker compose -f observability/docker-compose.yml down
```
````

- [ ] **Step 4: Full dry run of the pipeline**

With the stack up and app running:
Run: `VUS=20 DURATION=10s ./run-experiments.sh`
Expected: preflight prints `OK`; each k6 run completes with checks passing; script finishes and prints the threadpool-sweep instructions. Then confirm in Prometheus that k6 metrics arrived:
Run: `curl -s 'http://localhost:9090/api/v1/query?query=k6_vus' | grep -o '"status":"success"'`
Expected: `"status":"success"`. If the metric name differs, update the dashboard `expr` fields in `observability/grafana/provisioning/dashboards/elu.json` (Task 7 Step 6 note) and re-run `docker compose ... up -d` to reprovision.

- [ ] **Step 5: Commit**

```bash
git add run-experiments.sh README.md
git commit -m "docs: add experiment runner and readme"
```

---

## Self-Review Notes

- **Spec coverage:** telemetry (Task 5), fs sync/async + baseline (Task 3), async AES on threadpool + UV sweep (Task 4 + Task 9), OTLP→collector→Prometheus→Grafana (Task 7), k6 with remote-write (Task 8), fixtures + size tiers (Task 2), run matrix + README (Task 9). All spec sections mapped.
- **Type consistency:** `SizeTier`, `fixturePath`, `isSizeTier`, `ensureAllFixtures`, `initCrypto`, `fsRouter`, `cryptoRouter`, `createApp` names are used identically across tasks.
- **Known verification-time adjustments (flagged inline, not placeholders):** exact k6 Prometheus metric names and the dependency version pins may need confirming on first run; both have explicit verification steps and fallback instructions.
