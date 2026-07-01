#!/usr/bin/env bash
# Recreate the app container at a given UV_THREADPOOL_SIZE. Run ON the box
# (via: aws ssm send-command ... --parameters commands='sudo bash /opt/app/infra/prod/set-tp.sh 8').
set -euo pipefail
TP="${1:?usage: set-tp.sh <threadpool-size>}"
cd /opt/app/infra/compose
UV_THREADPOOL_SIZE="$TP" docker compose -f docker-compose.ec2.yml up -d --force-recreate --no-deps app
echo "app recreated with UV_THREADPOOL_SIZE=$TP"
