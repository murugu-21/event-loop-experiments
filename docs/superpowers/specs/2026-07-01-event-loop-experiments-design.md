# Event Loop Utilization Experiments — Design

**Date:** 2026-07-01
**Status:** Approved

## Purpose

An Express server, instrumented with OpenTelemetry, used to run two load-test
experiments that measure **event loop utilization (ELU)**:

1. `fs.readFileSync` vs `fs.promises.readFile` under identical load.
2. Async AES-256 encryption (libuv threadpool) — how ELU scales with concurrency
   and threadpool size.

k6 drives the load; OpenTelemetry captures ELU; Prometheus + Grafana visualise
the app's ELU overlaid with k6's request metrics.

## Non-Goals

- Not a production service. No auth, no persistence, no real business logic.
- Not benchmarking absolute throughput — the metric of interest is ELU, with
  latency/throughput as supporting context.
- k6 is not auto-installed; the README documents `brew install k6`.

## Stack

- **Runtime:** Node 24, **TypeScript** run directly via Node's native type
  stripping (no build step). `tsconfig.json` uses `erasableSyntaxOnly` so all
  source stays strip-compatible (no `enum`/`namespace`/parameter properties;
  `import type` for type-only imports). `tsx` is available as a dev fallback.
- **Web:** Express (ESM).
- **Telemetry:** `@opentelemetry/sdk-node`,
  `@opentelemetry/instrumentation-runtime-node` (emits
  `nodejs.eventloop.utilization`, event-loop delay, GC),
  `@opentelemetry/auto-instrumentations-node` (HTTP/Express spans),
  `@opentelemetry/exporter-metrics-otlp-http`.
- **Observability:** OpenTelemetry Collector, Prometheus, Grafana (Docker Compose).
- **Load:** k6 (JS load scripts), Prometheus remote-write output.

## Architecture

The **app runs on the host** (so `UV_THREADPOOL_SIZE` and other env vars are easy
to sweep). The **observability stack runs in Docker Compose**. The app exports
OTLP/HTTP to the collector at `localhost:4318`.

```
 k6 (host) ──HTTP load──▶ Express app (host, :3000)
   │                          │
   │ remote-write             │ OTLP/HTTP metrics (:4318)
   ▼                          ▼
 Prometheus ◀──scrape── OTel Collector (Prometheus exporter)
   │
   ▼
 Grafana (dashboards)
```

### Directory layout

```
.
├── src/
│   ├── telemetry.ts          # OTel SDK init; loaded via --import
│   ├── server.ts             # Express app + route wiring
│   ├── routes/
│   │   ├── fs.ts             # /fs/sync, /fs/async
│   │   └── crypto.ts         # /crypto/encrypt
│   └── generate-fixtures.ts  # writes fixtures/ test files
├── k6/
│   ├── fs.js                 # sync-vs-async load, parametrized by env
│   └── crypto.js             # AES load, parametrized by env
├── observability/
│   ├── docker-compose.yml
│   ├── otel-collector-config.yaml
│   ├── prometheus.yml
│   └── grafana/
│       └── provisioning/     # datasource + dashboard provisioning
├── fixtures/                 # generated; gitignored
├── run-experiments.sh        # documents & runs the sweep matrix
├── tsconfig.json
├── package.json
├── .gitignore
└── README.md
```

## Components

### `src/telemetry.ts`

Initialises the OTel Node SDK **before** Express loads (that is why it is passed
via `node --import ./src/telemetry.ts`). Registers:

- `RuntimeNodeInstrumentation` — the source of `nodejs.eventloop.utilization`
  (and event-loop delay, GC, heap). Collection interval set explicitly (e.g.
  every 1s) so ELU has fine time resolution during a run.
- HTTP + Express auto-instrumentation for request spans (traces optional; metrics
  are the priority).
- `PeriodicExportingMetricReader` with `OTLPMetricExporter` (HTTP/proto) →
  `http://localhost:4318`, short export interval (e.g. 1–2s).
- Service name `event-loop-experiments`, resource attributes include the current
  `UV_THREADPOOL_SIZE` so sweeps are distinguishable in Grafana.

### `src/server.ts`

Standard Express app on port `3000` (configurable via `PORT`). Mounts the `fs`
and `crypto` routers. Adds a `GET /healthz`. Graceful shutdown flushes the OTel
SDK.

### `src/routes/fs.ts`

- `GET /fs/sync?size=small|medium|large` → `fs.readFileSync` of the matching
  fixture, returns byte length (not the body, to avoid dominating with network
  serialization). This is the **event-loop-blocking baseline**.
- `GET /fs/async?size=small|medium|large` → `await fs.promises.readFile` of the
  same fixture, returns byte length.
- Size → fixture-path mapping is shared with `generate-fixtures.ts`.

### `src/routes/crypto.ts`

- `POST /crypto/encrypt?size=small|medium|large` → generates (or reuses) a buffer
  of the given size, then AES-256-GCM encrypts it via
  `crypto.webcrypto.subtle.encrypt` with a random IV and a key imported once at
  startup. `subtle.encrypt` dispatches to the **libuv threadpool**, so main-thread
  ELU stays low until the threadpool saturates. Returns ciphertext length.
- Payload sizes chosen large enough (e.g. 64KB / 512KB / 4MB) that crypto is the
  dominant cost.

### `src/generate-fixtures.ts`

Writes deterministic random files to `fixtures/` for each size tier
(small/medium/large). Idempotent (skips if present). Run via `npm run fixtures`.
Sizes documented in README.

## Fixture / payload size tiers

| Tier   | FS file size | AES payload |
|--------|--------------|-------------|
| small  | 16 KB        | 64 KB       |
| medium | 1 MB         | 512 KB      |
| large  | 16 MB        | 4 MB        |

(Exact numbers may be tuned during first runs; README is source of truth.)

## Observability configuration

- **otel-collector-config.yaml:** OTLP receiver (http :4318) →
  Prometheus exporter (e.g. :8889). Batch processor.
- **prometheus.yml:** scrape job for the collector's Prometheus endpoint;
  Prometheus started with `--web.enable-remote-write-receiver` so k6 can push.
- **grafana provisioning:** Prometheus datasource + one dashboard with panels:
  - `nodejs_eventloop_utilization` (the headline metric)
  - `nodejs_eventloop_delay_*` (supporting)
  - k6 `http_reqs`, `http_req_duration` (p95/p99), `vus`
  All time-aligned so ELU can be read against offered load.
- Docker Compose wires collector → Prometheus → Grafana and exposes Grafana on
  `:3001` (to avoid colliding with the app on `:3000`).

## Load tests (k6)

Each script ramps VUs through stages (e.g. ramp-up → sustain → ramp-down) and is
parametrized entirely by environment variables so one script covers all cases:

- `k6/fs.js` — targets `ENDPOINT` (`/fs/sync` or `/fs/async`) and `SIZE`.
- `k6/crypto.js` — targets `/crypto/encrypt` with `SIZE`.

Both run with `K6_PROMETHEUS_RW_SERVER_URL=http://localhost:9090/api/v1/write`
and a `testid` tag per run so Grafana can separate runs.

## `run-experiments.sh`

Documents and executes the sweep matrix, one k6 run at a time (sequential, so ELU
series don't overlap), pausing between runs:

- **Experiment 1:** `{sync, async} × {small, medium, large}`.
- **Experiment 2:** `/crypto/encrypt × {small, medium, large}` × `UV_THREADPOOL_SIZE ∈ {4, 8, 16}`
  (threadpool size requires restarting the app; the script prints the restart
  command and expected env for each sweep step rather than killing the user's
  server silently).

Each step tags the k6 run with a descriptive `testid`.

## Expected findings (hypotheses to validate)

1. `/fs/sync` drives ELU toward 1.0 as VUs climb (event loop blocked in the read);
   `/fs/async` keeps ELU well below 1.0 for the same load, degrading gracefully.
2. `/crypto/encrypt` keeps main-thread ELU low while concurrency ≤ threadpool
   size; beyond that, requests queue on the threadpool and latency rises while
   ELU stays modest (the bottleneck is the pool, not the loop). Larger
   `UV_THREADPOOL_SIZE` raises the saturation point.

The README records actual observed numbers after the first runs.

## Error handling

- Routes validate `size` against the known tiers; unknown → 400.
- Missing fixtures → clear 500 pointing at `npm run fixtures`.
- Telemetry export failures log but do not crash the server.
- `run-experiments.sh` checks that the app `/healthz`, the collector, and
  Prometheus are reachable before starting; aborts with a helpful message if not.

## Testing / verification

- `npm run fixtures` produces the expected files.
- App boots, `/healthz` returns 200, and all four endpoints return 200 for each
  size.
- With the Docker stack up, `nodejs_eventloop_utilization` is queryable in
  Prometheus and renders in Grafana.
- A short smoke k6 run (few VUs, few seconds) produces series in Grafana before
  the full matrix is run.

## README run order

1. `npm install`
2. `npm run fixtures`
3. `docker compose -f observability/docker-compose.yml up -d`
4. `npm start` (i.e. `node --import ./src/telemetry.ts src/server.ts`)
5. `brew install k6` (once)
6. `./run-experiments.sh` (or individual k6 invocations)
7. Open Grafana at `http://localhost:3001`.
