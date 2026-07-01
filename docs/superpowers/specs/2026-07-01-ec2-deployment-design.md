# EC2 Deployment for Remote Load Testing — Design

**Date:** 2026-07-01
**Status:** Approved
**Depends on:** `2026-07-01-event-loop-experiments-design.md` (the app + observability stack this deploys)

## Purpose

Deploy the event-loop-utilization experiment stack to a single EC2 instance in
**ap-south-1**, mirroring the shape of the `eventform` / `chat-app` deployments,
so k6 can drive load from the laptop against a **remote** target. Running the
load generator off-box eliminates the co-located-k6 CPU contention that muddied
the local ELU results, giving a cleaner sync-vs-async / threadpool-scaling
signal.

This is a **throwaway, ephemeral** box: locked to the operator's IP, torn down
after the test run.

## Non-Goals (stripped vs eventform)

Mirror the *shape*, not the production machinery. Explicitly NOT included:
no Auto Scaling Group / scale-to-zero, no Cloudflare Tunnel, no wake Lambda,
no Cognito, no GitHub OIDC deploy role, no external database, no CI/CD. The box
is stateless and disposable.

## What is mirrored from eventform / chat-app

- **AWS CDK** under `infra/cdk` — `bin/<app>.ts` + `lib/compute-stack.ts` +
  `cdk.json` + `package.json`, same layout and conventions.
- **Region ap-south-1** (like chat-app), env `region: process.env.CDK_DEFAULT_REGION ?? "ap-south-1"`.
- **t4g.small**, **Amazon Linux 2023 arm64**, default VPC **public subnet**,
  auto-assigned public IPv4, `requireImdsv2: true`, gp3 **encrypted** root volume
  with `deleteOnTermination: true`.
- **SSM Session Manager** shell access via `AmazonSSMManagedInstanceCore` (no SSH
  key, no port 22).
- **Docker Compose v2** started from user-data; userdata tee'd to a tail-able log
  with timestamped trace (same PS4 pattern).

## Architecture

Single EC2 instance (no ASG). User-data pulls the app source (CDK S3 asset),
then `docker compose up -d --build` runs the full stack on the box:

```
 laptop ──k6 load──▶  EC2 (ap-south-1, t4g.small) :3000  app (Express+OTel)
   │                                          │ OTLP → otel-collector:4318
   │  Prometheus HTTP queries :9090           ▼
   └──────────────────────────────▶  collector → prometheus → grafana
                                       (all in docker-compose on the box)
 SG ingress: TCP 3000 / 9090 / 3001, source = <operator IP>/32 only
 Shell/control: SSM Session Manager + send-command (no inbound)
```

### Components

**`infra/cdk/bin/event-loop-experiments.ts`** — CDK app entry. `env.region`
defaults to `ap-south-1`. Instantiates one `ComputeStack`.

**`infra/cdk/lib/compute-stack.ts`** — trimmed clone of eventform's ComputeStack:
- Default VPC lookup (`Vpc.fromLookup({ isDefault: true })`).
- Security group: **no `allowAllOutbound` change** (egress all, default). Inbound
  rules added at deploy time for the operator IP on 3000/9090/3001 — the IP is
  passed via context `-c allowedCidr=<ip>/32` (required; the stack fails fast if
  absent to avoid an accidental 0.0.0.0/0).
- Instance role: `AmazonSSMManagedInstanceCore`; the CDK `Asset` grants it read
  on the source zip.
- `aws_s3_assets.Asset` zips the repo (excluding `node_modules`, `.git`,
  `fixtures`, `docs`, `.superpowers`) → CDK asset bucket. Requires
  `cdk bootstrap ap-south-1` once.
- User-data: install docker + compose v2 (aarch64) + awscli; `aws s3 cp`
  the asset zip; unzip to `/opt/app`; `docker compose -f
  infra/compose/docker-compose.ec2.yml up -d --build`.
- Single `ec2.Instance` (or a 1/1/1 ASG kept minimal — use `ec2.Instance` for
  simplicity since scale-to-zero is dropped) in a public subnet.
- Outputs: instance public DNS, and the SSM start-session / send-command hints.

**`Dockerfile`** (repo root) — `node:24-alpine`; `COPY package*.json`;
`npm ci --omit=dev`; `COPY` source; `EXPOSE 3000`; `CMD ["node","--import","./src/telemetry.ts","src/server.ts"]`.
Fixtures are generated at boot by `createApp()` (`ensureAllFixtures()`), so no
build-time fixture step. Built on-box (arm64), no registry.

**`infra/compose/docker-compose.ec2.yml`** — one file running:
- `app` (build: repo root Dockerfile), `ports: 3000:3000`, env
  `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318`,
  `UV_THREADPOOL_SIZE=${UV_THREADPOOL_SIZE:-4}`.
- `otel-collector`, `prometheus`, `grafana` — reuse the existing
  `observability/` configs (collector config, prometheus.yml, grafana
  provisioning). Prometheus `9090:9090`, Grafana `3001:3000`.
- The collector's Prometheus exporter + `resource_to_telemetry_conversion`
  (already enabled) surface `nodejs_eventloop_utilization_ratio` with the
  `uv_threadpool_size` label, same as local.

**`infra/prod/set-tp.sh`** — helper run on the box (via `aws ssm send-command`)
that recreates the `app` container with a new `UV_THREADPOOL_SIZE`
(`UV_THREADPOOL_SIZE=N docker compose -f ... up -d --force-recreate --no-deps app`)
for the Phase-2 threadpool sweep.

## Networking & security

- SG ingress limited to `<operator IP>/32` on 3000/9090/3001; egress default
  (all). The operator IP is discovered at deploy time (`curl ifconfig.me`) and
  passed as `-c allowedCidr=`.
- No inbound 22; shell via `aws ssm start-session`.
- Root EBS encrypted, `deleteOnTermination` → no lingering storage cost.

## Test plan (k6 from laptop → EC2 public DNS)

Reuse the local sweep methodology (sustain-window ELU from Prometheus; k6
summary for latency/throughput), pointed at the remote box:

- **Phase 1 (headline):** `BASE_URL=http://<ec2-dns>:3000`, Prometheus at
  `http://<ec2-dns>:9090`. fs `/fs/sync` vs `/fs/async` (16 MB) and
  `/crypto/encrypt` (4 MB) across a VUs sweep, `UV_THREADPOOL_SIZE=4`.
- **Phase 2 (optional):** `UV_THREADPOOL_SIZE` sweep — `set-tp.sh` via
  `aws ssm send-command` between runs, k6 from the laptop each time.
- Compare remote ELU separation against the local run (expect cleaner sync-vs-
  async ELU contrast without co-located contention).

## Teardown

`npx cdk destroy` (removes instance, SG, role; `deleteOnTermination` clears the
volume). Confirm no lingering EIP/instance in ap-south-1.

## Risks

- **Memory:** t4g.small = 2 GB running app + collector + prometheus + grafana;
  under the 16 MB-file / high-VU test, transient per-request buffers may pressure
  memory. Acceptable for a short experiment; if OOM, drop Grafana from the EC2
  compose (Prometheus alone suffices for results) or reduce max VUs.
- **CDK bootstrap:** ap-south-1 in the eventform account may be un-bootstrapped;
  `cdk bootstrap` is a one-time prerequisite.
- **SSO token:** must be refreshed (`aws sso login --profile eventform`) before
  deploy.
