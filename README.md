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

`nodejs_eventloop_utilization_ratio` (from `@opentelemetry/instrumentation-runtime-node`,
exported through the OTel Collector's Prometheus exporter, which appends the `_ratio`
suffix), range 0–1. 1.0 means the event loop was never idle. The app also exports
`uv.threadpool.size` as a resource attribute; the collector is configured with
`resource_to_telemetry_conversion: enabled: true` so it shows up as a `uv_threadpool_size`
label on the metric series, letting Grafana separate threadpool sweeps (see dashboard
legend `{{uv_threadpool_size}}`).

## Hypotheses

1. `/fs/sync` drives ELU toward 1.0 as VUs climb; `/fs/async` stays well below.
2. `/crypto/encrypt` keeps main-thread ELU low while concurrency ≤ threadpool
   size; beyond that, latency rises (threadpool queueing) while ELU stays modest.
   Larger `UV_THREADPOOL_SIZE` raises the saturation point.

## Findings

_Numbers below are from a dry run (`VUS=20 DURATION=10s`), not the full sweep
(`VUS=100 DURATION=40s`) — useful as a sanity check, not final results._

- `k6_http_req_duration_p95` (large tier, 20 VUs): `/fs/sync` ≈ 29.7ms vs
  `/fs/async` ≈ 22.8ms — sync is slower under concurrency because it blocks the
  event loop and serializes requests; async overlaps I/O.
- `/crypto/encrypt` p95 latency scaled with payload size at `UV_THREADPOOL_SIZE=4`:
  small ≈ 2.2ms, medium ≈ 4.2ms, large ≈ 17.1ms.
- `nodejs_eventloop_utilization_ratio` observed in the 0.09–0.55 range across
  the dry run, confirming the metric is live and varies with load (baseline
  ~0.1 idle, rising under the fs/crypto load stages).

Re-run with `VUS=100 DURATION=40s ./run-experiments.sh` (the defaults) and the
`UV_THREADPOOL_SIZE` sweep for the full picture, then update this section.

## Teardown

```bash
docker compose -f observability/docker-compose.yml down
```
