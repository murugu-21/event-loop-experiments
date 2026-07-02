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

_Single-machine run (macOS, k6 co-located with the app), ELU/loop-delay measured
over each run's steady-state sustain window from Prometheus. Numbers are from
short 15s runs and are noisy in absolute terms — read the **relative** contrasts
and trends, which are stable. Idle ELU baseline measured ~0.01–0.02._

**Measurement gotcha:** the OTel Collector's Prometheus exporter keeps serving a
killed process's last value until `metric_expiration` (default 5m), so restarting
the app leaves a **frozen duplicate series** behind. Restart the collector
(`docker compose restart otel-collector`) before each new app instance, or filter
by a unique per-process label, or your queries will read stale values.

### Experiment 1 — `readFileSync` vs `promises.readFile` (16 MB file, TP=4)

| VUs | metric | `/fs/sync` | `/fs/async` |
|----:|--------|-----------:|------------:|
| 10  | ELU (sustain avg) | 0.62 | 0.65 |
| 10  | loop delay p99 max | 34 ms | **12 ms** |
| 50  | ELU (sustain avg) | 0.68 | 0.70 |
| 50  | loop delay p99 max | **137 ms** | **18 ms** |
| 50  | throughput | 580 req/s | **668 req/s** |

- The **ELU ratio** for sync vs async converges (~0.68 vs 0.70 at 50 VUs) — on a
  single CPU-contended box, HTTP request handling keeps the loop ~70% busy either
  way, so ELU alone barely separates them.
- **Event-loop delay p99** is the clean discriminator: `readFileSync` blocks the
  loop → **137 ms** p99 delay at 50 VUs, while `promises.readFile` stays
  responsive at **~18 ms** under identical load. Async also sustains higher
  throughput.
- ELU **scales with concurrency** and plateaus (~0.4 → 0.62 → 0.68 for sync as
  VUs go 2 → 10 → 50); the plateau is the co-located single-machine ceiling.

### Experiment 2 — async AES-256-GCM (4 MB payload, libuv threadpool)

Payload/concurrency scaling at `UV_THREADPOOL_SIZE=4`:

| VUs | ELU (sustain avg) | loop delay p99 max | throughput |
|----:|------------------:|-------------------:|-----------:|
| 4   | 0.70 | 33 ms | 929 req/s |
| 16  | 0.70 | 23 ms | **1696 req/s** (peak) |
| 64  | 0.71 | **96 ms** | 1290 req/s (regresses) |

`UV_THREADPOOL_SIZE` sweep at fixed VUs=64:

| TP | ELU (sustain avg) | loop delay p99 max | throughput |
|---:|------------------:|-------------------:|-----------:|
| 2  | 0.61 | 56 ms | 1446 req/s |
| 4  | 0.61 | 120 ms | 1444 req/s |
| 8  | 0.59 | 47 ms | 1460 req/s |
| 16 | 0.55 | 131 ms | 1471 req/s |

- Because encryption is **offloaded to the threadpool**, main-thread ELU stays
  ~0.6–0.7 and does **not** blow up with load — the event loop is not the
  bottleneck.
- When concurrency exceeds the threadpool size (64 VUs ≫ 4 threads), work
  **queues on the pool**: throughput regresses (1696 → 1290 req/s) and loop-delay
  p99 spikes (23 → 96 ms). The symptom of threadpool saturation is
  latency/throughput degradation, not high ELU.
- Growing `UV_THREADPOOL_SIZE` from 2 → 16 gives **~no throughput gain**
  (~1450–1470 req/s throughout): AES-256-GCM is **CPU-bound**, so the cores are
  already saturated at TP=2 and adding threads only oversubscribes the CPU (ELU
  even drifts down 0.61 → 0.55). Threadpool sizing helps I/O-bound threadpool work
  (fs, dns, zlib), not CPU-bound crypto on a core-limited box.

_Reproduce/extend with `./run-experiments.sh` (host-run manual TP sweep) or adapt
the concurrency-sweep driver used here._

### Remote run (EC2 t4g.small, ap-south-1; k6 from a laptop)

Same experiments driven against a remote instance (see `infra/`), so the load
generator is **not** co-located with the app — removing the CPU contention that
inflated the local ELU numbers. Latency laptop→Mumbai ~70 ms; box has 2 vCPU.

Experiment 1 — `/fs/sync` vs `/fs/async` (16 MB), by concurrency:

| VUs | ELU sync/async | **loop delay p99** sync/async | rps sync/async |
|----:|:--------------:|:-----------------------------:|:--------------:|
| 2  | 0.13 / 0.24 | 42 / 32 ms | 32 / 25 |
| 10 | 0.31 / 0.39 | 135 / 37 ms | 67 / 59 |
| 50 | 0.43 / 0.47 | **643 / 70 ms** | 75 / 94 |

Experiment 2a — `/crypto/encrypt` (4 MB, TP=4), by concurrency:

| VUs | ELU | loop delay p99 | rps |
|----:|:---:|:--------------:|:---:|
| 4  | 0.47 | 31 ms  | 58 |
| 16 | 0.47 | 112 ms | 129 |
| 64 | 0.50 | 247 ms | 154 |

Experiment 2b — `/crypto/encrypt` (4 MB, VUs=64), `UV_THREADPOOL_SIZE` sweep:

| TP | ELU avg | loop delay p99 | rps |
|---:|--------:|---------------:|----:|
| 2  | 0.61 | 241 ms | 155 |
| 4  | 0.37 | 10 ms* | 150 |
| 8  | 0.57 | 253 ms | 147 |
| 16 | 0.57 | 250 ms | 148 |

\*The TP=4 ELU/delay point is a measurement artifact (its Prometheus window
caught a single sample after the container recreate) — disregard it; throughput
is the reliable signal in this table.

**Remote vs local — what changed and what held:**

- **The sync-vs-async signal got sharper, not different.** Off-box load makes the
  2-vCPU instance's `readFileSync` block the loop up to **643 ms** p99 at 50 VUs
  vs **70 ms** async (~9×; local was 137 vs 18 ms). Async also out-throughputs
  sync at high concurrency (94 vs 75 rps).
- **ELU dropped and became load-proportional** (sync 0.13 → 0.31 → 0.43 as VUs
  climb) instead of pinned ~0.7 by co-located k6 — confirming the local ELU
  plateau was a measurement artifact of the co-located generator.
- **ELU still does not separate sync from async** (0.43 vs 0.47 at 50 VUs). Across
  both environments, **event-loop delay p99 is the true discriminator** for
  blocking; ELU only tells you how busy the loop is.
- **Threadpool sizing is irrelevant for this workload:** throughput is flat at
  ~150 rps across `UV_THREADPOOL_SIZE` 2→16 because AES-256-GCM is CPU-bound and
  the box has 2 cores — extra threads just oversubscribe the CPU. (Same
  conclusion as the local sweep, starker on 2 vCPU.)

## Teardown

```bash
docker compose -f observability/docker-compose.yml down
```
