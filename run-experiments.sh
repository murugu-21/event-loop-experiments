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
