# EC2 Deployment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deploy the event-loop-experiments app + observability stack to a single EC2 instance in ap-south-1 (mirroring the eventform/chat-app CDK pattern), so k6 can load-test it remotely from the laptop.

**Architecture:** A trimmed AWS CDK `ComputeStack` provisions one t4g.small AL2023-arm64 instance in the default VPC's public subnet. User-data pulls the repo (CDK S3 asset), then `docker compose` builds/runs app + otel-collector + prometheus + grafana on the box. Security group opens 3000/9090/3001 to the operator IP only; shell/control via SSM. Tasks 1–4 build the deployment code (reviewable/testable offline); Task 5 is the operational deploy-and-test runbook (interactive — needs AWS SSO login and creates real, billable infra).

**Tech Stack:** AWS CDK (`aws-cdk-lib` ^2.177), TypeScript + ts-node, Docker Compose v2, `node:24-alpine`, k6, Prometheus.

## Global Constraints

- **Region ap-south-1**; CDK `env.region = process.env.CDK_DEFAULT_REGION ?? "ap-south-1"`.
- **Instance:** t4g.small, `MachineImage.latestAmazonLinux2023({ cpuType: ARM_64 })`, default VPC **public** subnet, `requireImdsv2: true`, gp3 **encrypted** root volume, `deleteOnTermination: true`, `associatePublicIpAddress: true`.
- **Networking:** SG egress default (all); **ingress only from `-c allowedCidr=<ip>/32`** on TCP 3000 (app), 9090 (Prometheus), 3001 (Grafana). Stack MUST fail synth if `allowedCidr` is absent (no accidental 0.0.0.0/0). No inbound 22; shell via SSM Session Manager (`AmazonSSMManagedInstanceCore`).
- **Source delivery:** CDK `aws_s3_assets.Asset` (zips repo, excludes `node_modules`/`.git`/`fixtures`/`docs`/`.superpowers`/`cdk.out`); instance role gets `asset.grantRead`.
- **Stateless & disposable:** no ASG/scale-to-zero, no Cloudflare Tunnel, no wake Lambda, no Cognito, no OIDC role, no external DB.
- **App container:** `node:24-alpine`, native TS strip (no build step), `CMD ["node","--import","./src/telemetry.ts","src/server.ts"]`, `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318`.
- **Reuse** existing `observability/` configs verbatim (service names `otel-collector`, `prometheus`, `grafana` already match `prometheus.yml` targets and the Grafana datasource URL).
- All new deployment code lives under `infra/` (mirrors eventform), except the app `Dockerfile` + `.dockerignore` at repo root.

---

### Task 1: App container image

**Files:**
- Create: `Dockerfile`
- Create: `.dockerignore`

**Interfaces:**
- Consumes: existing `package.json`, `package-lock.json`, `tsconfig.json`, `src/`.
- Produces: a container image exposing the app on port 3000, runnable as `docker run -p 3000:3000 <img>`; consumed by `infra/compose/docker-compose.ec2.yml` (Task 2) as the `app` service build.

- [ ] **Step 1: Create `.dockerignore`**

```
node_modules
.git
fixtures
docs
.superpowers
cdk.out
infra
k6
*.log
.DS_Store
```

- [ ] **Step 2: Create `Dockerfile`**

```dockerfile
# Runs the TypeScript app directly via Node 24 native type stripping — no build step.
FROM node:24-alpine
WORKDIR /app

# Install only runtime deps (express + @opentelemetry/*); dev deps (tsx, typescript,
# @types, supertest) are not needed because Node strips types at runtime.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY src ./src

# Fixtures (/fs routes) and AES payloads are generated at boot by createApp().
EXPOSE 3000
CMD ["node", "--import", "./src/telemetry.ts", "src/server.ts"]
```

- [ ] **Step 3: Build the image**

Run: `docker build -t elx-app:test .`
Expected: builds successfully; final line `naming to docker.io/library/elx-app:test` (or `writing image ...`).

- [ ] **Step 4: Run it and verify the app serves (no collector → export warnings are fine)**

Run:
```bash
docker run -d --name elx-app-test -p 3010:3000 elx-app:test
sleep 6
curl -sf localhost:3010/healthz && echo
curl -sf "localhost:3010/fs/async?size=small" && echo
curl -sf -X POST "localhost:3010/crypto/encrypt?size=small" && echo
docker rm -f elx-app-test
```
Expected: `{"status":"ok"}`, then `{"tier":"small","bytes":16384}`, then `{"tier":"small","plaintextBytes":65536,"ciphertextBytes":65552}`. (OTLP export to localhost:4318 fails silently — that is expected with no collector.)

- [ ] **Step 5: Commit**

```bash
git add Dockerfile .dockerignore
git commit -m "feat: add app container image for ec2 deployment"
```

---

### Task 2: EC2 Docker Compose stack

**Files:**
- Create: `infra/compose/docker-compose.ec2.yml`

**Interfaces:**
- Consumes: the `Dockerfile` (Task 1) via `build.context: ../..`; the existing `observability/*` configs via relative volume mounts.
- Produces: a compose file that runs app + otel-collector + prometheus + grafana together; invoked by user-data (Task 3) as `docker compose -f infra/compose/docker-compose.ec2.yml up -d --build`, and by `set-tp.sh` (Task 4).

- [ ] **Step 1: Create `infra/compose/docker-compose.ec2.yml`**

```yaml
# Full experiment stack for the EC2 box: app + collector + prometheus + grafana.
# Paths are relative to this file (infra/compose/). The app image is built on the
# box (arm64) from the repo-root Dockerfile.
services:
  app:
    build:
      context: ../..
      dockerfile: Dockerfile
    environment:
      - PORT=3000
      - OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
      - UV_THREADPOOL_SIZE=${UV_THREADPOOL_SIZE:-4}
    ports:
      - '3000:3000'
    depends_on:
      - otel-collector
    restart: unless-stopped

  otel-collector:
    image: otel/opentelemetry-collector-contrib:0.115.1
    command: ['--config=/etc/otel/config.yaml']
    volumes:
      - ../../observability/otel-collector-config.yaml:/etc/otel/config.yaml:ro
    ports:
      - '4318:4318'
      - '8889:8889'

  prometheus:
    image: prom/prometheus:v3.1.0
    command:
      - '--config.file=/etc/prometheus/prometheus.yml'
      - '--web.enable-remote-write-receiver'
    volumes:
      - ../../observability/prometheus.yml:/etc/prometheus/prometheus.yml:ro
    ports:
      - '9090:9090'

  grafana:
    image: grafana/grafana:11.4.0
    environment:
      - GF_AUTH_ANONYMOUS_ENABLED=true
      - GF_AUTH_ANONYMOUS_ORG_ROLE=Admin
      - GF_AUTH_DISABLE_LOGIN_FORM=true
    volumes:
      - ../../observability/grafana/provisioning:/etc/grafana/provisioning:ro
    ports:
      - '3001:3000'
    depends_on:
      - prometheus
```

- [ ] **Step 2: Validate compose config resolves**

Run: `docker compose -f infra/compose/docker-compose.ec2.yml config >/dev/null && echo VALID`
Expected: prints `VALID` (no YAML/path errors; the relative volume paths and build context resolve).

- [ ] **Step 3: Full local bring-up smoke test**

The local dev stack from `observability/` uses the same host ports (3000/9090/3001/4318/8889) — stop anything on them first, then bring up the EC2 compose locally to confirm the app reaches the collector and ELU lands in Prometheus.

Run:
```bash
pkill -f "src/server.ts" 2>/dev/null; docker compose -f observability/docker-compose.yml down 2>/dev/null
docker compose -f infra/compose/docker-compose.ec2.yml up -d --build
sleep 25
curl -sf localhost:3000/healthz && echo
# generate a little load so ELU has a non-idle sample
for i in $(seq 1 50); do curl -s -X POST "localhost:3000/crypto/encrypt?size=small" >/dev/null; done
sleep 5
curl -s -G localhost:9090/api/v1/query --data-urlencode 'query=nodejs_eventloop_utilization_ratio' | grep -o '"status":"success"'
docker compose -f infra/compose/docker-compose.ec2.yml down
```
Expected: `{"status":"ok"}`, then `"status":"success"` with a non-empty result (ELU metric reached Prometheus through the collector, proving the `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318` wiring works in-compose).

- [ ] **Step 4: Commit**

```bash
git add infra/compose/docker-compose.ec2.yml
git commit -m "feat: add ec2 docker-compose stack (app + observability)"
```

---

### Task 3: CDK ComputeStack

**Files:**
- Create: `infra/cdk/package.json`
- Create: `infra/cdk/tsconfig.json`
- Create: `infra/cdk/cdk.json`
- Create: `infra/cdk/bin/event-loop-experiments.ts`
- Create: `infra/cdk/lib/compute-stack.ts`

**Interfaces:**
- Consumes: the repo tree (zipped as an `Asset`); the compose file (Task 2) and Dockerfile (Task 1) inside that zip.
- Produces: a deployable stack `ElxCompute` with outputs `InstancePublicDnsName`, `InstanceId`, `SsmSessionCmd`. Deployed in Task 5.

- [ ] **Step 1: Create `infra/cdk/package.json`**

```json
{
  "name": "event-loop-experiments-cdk",
  "version": "0.1.0",
  "private": true,
  "scripts": {
    "synth": "cdk synth",
    "deploy": "cdk deploy",
    "destroy": "cdk destroy"
  },
  "dependencies": {
    "aws-cdk-lib": "^2.177.0",
    "constructs": "^10.4.2"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "aws-cdk": "^2.177.0",
    "ts-node": "^10.9.2",
    "typescript": "^5.7.3"
  }
}
```

- [ ] **Step 2: Create `infra/cdk/tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "lib": ["ES2022"],
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "noEmit": true,
    "types": ["node"]
  },
  "include": ["bin", "lib"],
  "exclude": ["node_modules", "cdk.out"]
}
```

- [ ] **Step 3: Create `infra/cdk/cdk.json`**

```json
{
  "app": "npx ts-node --prefer-ts-exts bin/event-loop-experiments.ts",
  "context": {
    "@aws-cdk/aws-ec2:uniqueImdsv2TemplateName": true,
    "@aws-cdk/core:target-partitions": ["aws"]
  }
}
```

- [ ] **Step 4: Create `infra/cdk/bin/event-loop-experiments.ts`**

```ts
#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { ComputeStack } from "../lib/compute-stack";

const app = new cdk.App();

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? "ap-south-1",
};

// Throwaway load-test box. Deploy with:
//   CDK_DEFAULT_REGION=ap-south-1 npx cdk deploy ElxCompute -c allowedCidr=<your-ip>/32
new ComputeStack(app, "ElxCompute", {
  env,
  description: "Event-loop-experiments load-test box (ap-south-1, ephemeral)",
});
```

- [ ] **Step 5: Create `infra/cdk/lib/compute-stack.ts`**

```ts
import * as path from "node:path";
import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import { Asset } from "aws-cdk-lib/aws-s3-assets";
import { Construct } from "constructs";

/**
 * Single EC2 instance running the event-loop-experiments stack via Docker
 * Compose, for remote k6 load testing. Trimmed clone of the eventform
 * ComputeStack: default VPC public subnet, t4g.small AL2023 arm64, SSM shell,
 * source shipped as a CDK S3 asset. No ASG/scale-to-zero/tunnel — disposable.
 */
export class ComputeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Required: restrict all inbound to the operator's IP. Fail fast rather than
    // risk an accidental world-open box.
    const allowedCidr = this.node.tryGetContext("allowedCidr") as string | undefined;
    if (!allowedCidr) {
      throw new Error(
        "Missing -c allowedCidr=<ip>/32 (your public IP). Refusing to deploy without an ingress CIDR.",
      );
    }
    const instanceSize = (this.node.tryGetContext("instanceSize") as string | undefined) ?? "small";

    const vpc = ec2.Vpc.fromLookup(this, "DefaultVpc", { isDefault: true });

    const securityGroup = new ec2.SecurityGroup(this, "InstanceSg", {
      vpc,
      description: "elx load-test box - inbound app/prom/grafana from operator IP only",
      allowAllOutbound: true,
    });
    for (const [port, name] of [
      [3000, "app"],
      [9090, "prometheus"],
      [3001, "grafana"],
    ] as const) {
      securityGroup.addIngressRule(ec2.Peer.ipv4(allowedCidr), ec2.Port.tcp(port), name);
    }

    const role = new iam.Role(this, "InstanceRole", {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      description: "elx EC2 role: SSM Session Manager + read the source asset",
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonSSMManagedInstanceCore"),
      ],
    });

    // Ship the repo as a zipped S3 asset (needs `cdk bootstrap` once per region).
    // repo root = infra/cdk/lib -> ../../..
    const src = new Asset(this, "Src", {
      path: path.join(__dirname, "..", "..", ".."),
      exclude: ["node_modules", ".git", "fixtures", "docs", ".superpowers", "cdk.out", "infra/cdk/node_modules", "infra/cdk/cdk.out", "*.log"],
    });
    src.grantRead(role);

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      "set -euo pipefail",
      `export PS4='+ [$(date "+%T")] '`,
      "exec > >(tee -a /var/log/elx-userdata.log) 2>&1",
      `echo "=== elx userdata start: $(date -u) ==="`,
      "set -x",
      "dnf update -y",
      "dnf install -y docker git awscli unzip",
      "mkdir -p /etc/docker",
      `printf '%s' '{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}' > /etc/docker/daemon.json`,
      "systemctl enable --now docker",
      "mkdir -p /usr/local/lib/docker/cli-plugins",
      "curl -fSL https://github.com/docker/compose/releases/latest/download/docker-compose-linux-aarch64 -o /usr/local/lib/docker/cli-plugins/docker-compose",
      "chmod +x /usr/local/lib/docker/cli-plugins/docker-compose",
      "mkdir -p /opt/app",
      `aws s3 cp ${src.s3ObjectUrl} /opt/app/src.zip --region ${this.region}`,
      "unzip -q /opt/app/src.zip -d /opt/app",
      "cd /opt/app/infra/compose",
      "docker compose -f docker-compose.ec2.yml up -d --build",
      `echo "=== elx userdata done: $(date -u) ==="`,
    );

    const instance = new ec2.Instance(this, "Instance", {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      associatePublicIpAddress: true,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, instanceSize as ec2.InstanceSize),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
      securityGroup,
      role,
      userData,
      requireImdsv2: true,
      blockDevices: [
        {
          deviceName: "/dev/xvda",
          volume: ec2.BlockDeviceVolume.ebs(12, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            deleteOnTermination: true,
          }),
        },
      ],
    });

    new cdk.CfnOutput(this, "InstanceId", { value: instance.instanceId });
    new cdk.CfnOutput(this, "InstancePublicDnsName", {
      value: instance.instancePublicDnsName,
      description: "k6 target base: http://<this>:3000 ; Prometheus: http://<this>:9090",
    });
    new cdk.CfnOutput(this, "SsmSessionCmd", {
      value: `aws ssm start-session --target ${instance.instanceId} --region ${this.region}`,
      description: "Shell onto the box (no SSH).",
    });
  }
}
```

- [ ] **Step 6: Install CDK deps**

Run: `cd infra/cdk && npm install && cd ../..`
Expected: completes without error; `infra/cdk/node_modules` created.

- [ ] **Step 7: Type-check the stack (offline — no AWS creds needed)**

Run: `cd infra/cdk && npx tsc --noEmit && cd ../..`
Expected: exits 0. (Full `cdk synth` is deferred to Task 5 because `Vpc.fromLookup` does a live AWS lookup requiring credentials + a bootstrapped region.)

- [ ] **Step 8: Commit**

```bash
git add infra/cdk/package.json infra/cdk/package-lock.json infra/cdk/tsconfig.json infra/cdk/cdk.json infra/cdk/bin infra/cdk/lib
git commit -m "feat: add cdk compute stack for ec2 load-test box"
```

---

### Task 4: Threadpool-sweep helper, remote load driver, and runbook

**Files:**
- Create: `infra/prod/set-tp.sh`
- Create: `infra/loadtest/remote-sweep.sh`
- Create: `infra/DEPLOYMENT.md`

**Interfaces:**
- Consumes: the running box (Task 5), the k6 scripts `k6/fs.js` / `k6/crypto.js`, the EC2 compose (Task 2).
- Produces: `set-tp.sh N` (recreates the app container at `UV_THREADPOOL_SIZE=N`, run on the box via SSM); `remote-sweep.sh` (laptop-side concurrency sweep against the box, ELU from the box's Prometheus); `DEPLOYMENT.md` (the deploy/test/teardown runbook).

- [ ] **Step 1: Create `infra/prod/set-tp.sh`**

```bash
#!/usr/bin/env bash
# Recreate the app container at a given UV_THREADPOOL_SIZE. Run ON the box
# (via: aws ssm send-command ... --parameters commands='sudo bash /opt/app/infra/prod/set-tp.sh 8').
set -euo pipefail
TP="${1:?usage: set-tp.sh <threadpool-size>}"
cd /opt/app/infra/compose
UV_THREADPOOL_SIZE="$TP" docker compose -f docker-compose.ec2.yml up -d --force-recreate --no-deps app
echo "app recreated with UV_THREADPOOL_SIZE=$TP"
```

- [ ] **Step 2: Create `infra/loadtest/remote-sweep.sh`**

```bash
#!/usr/bin/env bash
# Laptop-side Phase-1 sweep against the remote EC2 box. Measures ELU over each
# run's sustain window from the box's Prometheus. No app restarts here, so the
# single live series is unambiguous (see the local run's stale-series note).
#
# Usage: EC2_DNS=<public-dns> ./infra/loadtest/remote-sweep.sh
set -uo pipefail
export PATH="/opt/homebrew/bin:$PATH"
: "${EC2_DNS:?set EC2_DNS to the instance public DNS}"
BASE="http://${EC2_DNS}:3000"
PROM="http://${EC2_DNS}:9090"
OUT="${OUT:-/tmp/elx-remote-results.csv}"
RAMP=10; DUR=15; GAP=6; TP=4
echo "group,endpoint,size,vus,elu_avg,elu_max,delay_p99_ms_max,rps,p95" > "$OUT"

pqv(){ curl -s -G "$PROM/api/v1/query" --data-urlencode "query=$1" --data-urlencode "time=$2" \
  | python3 -c 'import sys,json
try:
 d=json.load(sys.stdin);r=d["data"]["result"];print(float(r[0]["value"][1]) if r else float("nan"))
except Exception:print(float("nan"))'; }

run(){ # group script endpoint size vus
  local group="$1" script="$2" ep="$3" size="$4" vus="$5" t0 send
  local m="{uv_threadpool_size=\"$TP\"}"
  echo ">> $group $ep size=$size vus=$vus"
  t0=$(date +%s)
  k6 run -e BASE_URL="$BASE" -e VUS="$vus" -e DURATION="${DUR}s" \
    -e ENDPOINT="$ep" -e SIZE="$size" -e TESTID="${group}_${size}_vu${vus}" \
    "$script" > "/tmp/elx_k6_${group}_${size}_${vus}.log" 2>&1
  send=$(( t0 + RAMP + DUR )); sleep 3
  local ea em dm rps p95 kl="/tmp/elx_k6_${group}_${size}_${vus}.log"
  ea=$(pqv "avg_over_time(nodejs_eventloop_utilization_ratio${m}[${DUR}s])" "$send")
  em=$(pqv "max_over_time(nodejs_eventloop_utilization_ratio${m}[${DUR}s])" "$send")
  dm=$(pqv "max_over_time(nodejs_eventloop_delay_p99_seconds${m}[${DUR}s])*1000" "$send")
  rps=$(grep -E 'http_reqs' "$kl" | grep -Eo '[0-9]+(\.[0-9]+)?/s' | head -1 | sed 's|/s||')
  p95=$(grep -E 'http_req_duration' "$kl" | grep -Eo 'p\(95\)=[0-9.]+[a-zµ]*' | head -1 | sed 's/p(95)=//')
  printf '%s,%s,%s,%s,%.4f,%.4f,%.2f,%s,%s\n' "$group" "$ep" "$size" "$vus" "$ea" "$em" "$dm" "${rps:-NA}" "${p95:-NA}" >> "$OUT"
  echo "   ELU avg=$ea max=$em loopDelayP99max=${dm}ms rps=${rps:-NA} p95=${p95:-NA}"
  sleep "$GAP"
}

for vus in 2 10 50; do
  run fs_sync  k6/fs.js /fs/sync  large "$vus"
  run fs_async k6/fs.js /fs/async large "$vus"
done
for vus in 4 16 64; do
  run crypto k6/crypto.js /crypto/encrypt large "$vus"
done
echo "results -> $OUT"; column -s, -t "$OUT"
```

- [ ] **Step 3: Create `infra/DEPLOYMENT.md`**

````markdown
# EC2 Load-Test Deployment (ap-south-1)

Ephemeral single-instance deployment of the event-loop-experiments stack for
remote k6 load testing. Mirrors the eventform/chat-app CDK shape (t4g.small,
AL2023 arm64, default VPC public subnet, SSM shell), minus the production
machinery. **Locked to your IP; tear down when done.**

## Prerequisites
- `aws sso login --profile eventform` (refresh the token)
- `export AWS_PROFILE=eventform CDK_DEFAULT_REGION=ap-south-1`
- `export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)`
- One-time per region: `cd infra/cdk && npx cdk bootstrap aws://$CDK_DEFAULT_ACCOUNT/ap-south-1`

## Deploy
```bash
MYIP=$(curl -s ifconfig.me)
cd infra/cdk
npx cdk deploy ElxCompute -c allowedCidr=${MYIP}/32
# note the InstancePublicDnsName output
```
Boot takes ~3–5 min (dnf update, compose build). Watch:
`aws ssm start-session --target <InstanceId>` then `tail -f /var/log/elx-userdata.log`.

## Test
```bash
EC2_DNS=<InstancePublicDnsName>
curl -sf "http://$EC2_DNS:3000/healthz"          # readiness
EC2_DNS=$EC2_DNS ./infra/loadtest/remote-sweep.sh   # Phase 1 sweep
# Grafana: http://$EC2_DNS:3001  Prometheus: http://$EC2_DNS:9090
```

### Phase 2 — UV_THREADPOOL_SIZE sweep (optional)
```bash
IID=<InstanceId>
for tp in 2 4 8 16; do
  aws ssm send-command --instance-ids $IID \
    --document-name AWS-RunShellScript \
    --parameters commands="sudo bash /opt/app/infra/prod/set-tp.sh $tp" \
    --region ap-south-1
  sleep 20   # container recreate + warmup
  EC2_DNS=$EC2_DNS SIZE=large VUS=64 k6 run -e BASE_URL=http://$EC2_DNS:3000 \
    -e SIZE=large -e VUS=64 -e TESTID=crypto_tp${tp} k6/crypto.js
  # query http://$EC2_DNS:9090 for nodejs_eventloop_utilization_ratio{uv_threadpool_size="'$tp'"}
done
```

## Teardown (do this when finished — it is billable)
```bash
cd infra/cdk && npx cdk destroy ElxCompute
```
Confirm no lingering instance in ap-south-1: `aws ec2 describe-instances --region ap-south-1 --filters Name=instance-state-name,Values=running`.
````

- [ ] **Step 4: Lint the shell scripts**

Run: `chmod +x infra/prod/set-tp.sh infra/loadtest/remote-sweep.sh && bash -n infra/prod/set-tp.sh && bash -n infra/loadtest/remote-sweep.sh && echo OK`
Expected: prints `OK`.

- [ ] **Step 5: Commit**

```bash
git add infra/prod/set-tp.sh infra/loadtest/remote-sweep.sh infra/DEPLOYMENT.md
git commit -m "docs: add threadpool helper, remote load driver, and deployment runbook"
```

---

### Task 5: Deploy and remote load test (operational — interactive)

> **Not a subagent task.** Requires interactive `aws sso login`, creates real billable AWS infra, and must be run with the operator in the loop. Execute directly (not via an implementer subagent). No code is written here — it exercises Tasks 1–4.

**Files:** none (operational).

- [ ] **Step 1: Refresh AWS SSO + set env**

Run:
```bash
aws sso login --profile eventform
export AWS_PROFILE=eventform CDK_DEFAULT_REGION=ap-south-1
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
echo "account=$CDK_DEFAULT_ACCOUNT region=$CDK_DEFAULT_REGION"
```
Expected: prints the eventform account id and `ap-south-1`.

- [ ] **Step 2: Bootstrap CDK in ap-south-1 (one-time) and synth**

Run:
```bash
cd infra/cdk
npx cdk bootstrap aws://$CDK_DEFAULT_ACCOUNT/ap-south-1
MYIP=$(curl -s ifconfig.me)
npx cdk synth ElxCompute -c allowedCidr=${MYIP}/32 >/dev/null && echo SYNTH_OK
cd ../..
```
Expected: bootstrap completes (or "already bootstrapped"); `SYNTH_OK`.

- [ ] **Step 3: Deploy**

Run:
```bash
cd infra/cdk
MYIP=$(curl -s ifconfig.me)
npx cdk deploy ElxCompute -c allowedCidr=${MYIP}/32 --require-approval any-change
cd ../..
```
Expected: stack deploys; outputs `InstancePublicDnsName`, `InstanceId`, `SsmSessionCmd`. Record the DNS name and instance id.

- [ ] **Step 4: Wait for boot and verify readiness**

Run (substitute `<dns>`):
```bash
EC2_DNS=<dns>
for i in $(seq 1 40); do curl -sf -m3 "http://$EC2_DNS:3000/healthz" && break; sleep 15; done
curl -sf "http://$EC2_DNS:3000/healthz" && echo
curl -s -G "http://$EC2_DNS:9090/api/v1/query" --data-urlencode 'query=nodejs_eventloop_utilization_ratio' | grep -o '"status":"success"'
```
Expected: `{"status":"ok"}` and `"status":"success"`. If it never comes up, SSM in and `tail /var/log/elx-userdata.log`.

- [ ] **Step 5: Run the Phase 1 remote sweep**

Run: `EC2_DNS=<dns> ./infra/loadtest/remote-sweep.sh`
Expected: 9 runs complete, 100% checks; a results table prints with ELU + loop-delay per run. Compare the sync-vs-async ELU separation against the local run (expect it cleaner without co-located load contention).

- [ ] **Step 6: (Optional) Phase 2 threadpool sweep** — follow `infra/DEPLOYMENT.md` "Phase 2".

- [ ] **Step 7: Tear down**

Run: `cd infra/cdk && npx cdk destroy ElxCompute --force && cd ../..`
Expected: stack deleted; then confirm no running instance:
`aws ec2 describe-instances --region ap-south-1 --filters Name=instance-state-name,Values=running --query 'Reservations[].Instances[].InstanceId'`
Expected: empty.

---

## Self-Review Notes

- **Spec coverage:** CDK shape/region/instance (Task 3), SG my-IP-only + fail-fast on missing CIDR (Task 3), CDK S3 asset source delivery (Task 3), Dockerfile (Task 1), EC2 compose reusing observability configs (Task 2), set-tp.sh + remote sweep + runbook (Task 4), deploy + Phase 1/2 test + teardown (Task 5). All spec sections mapped.
- **Stripped items** (no ASG/tunnel/wake/Cognito/OIDC) are intentional per the spec's Non-Goals — absence is correct, not a gap.
- **Type/name consistency:** stack id `ElxCompute`, service names `app`/`otel-collector`/`prometheus`/`grafana`, `UV_THREADPOOL_SIZE` env, outputs `InstancePublicDnsName`/`InstanceId`/`SsmSessionCmd` used consistently across Tasks 2–5.
- **Verify-on-first-run:** `cdk synth`/`bootstrap` need AWS creds (deferred to Task 5, offline `tsc --noEmit` gates Task 3); the `docker-compose latest` compose binary URL and pinned image tags match the existing `observability/` stack that already ran.
