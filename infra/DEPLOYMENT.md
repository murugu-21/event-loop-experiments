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
