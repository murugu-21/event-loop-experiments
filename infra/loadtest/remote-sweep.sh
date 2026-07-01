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
