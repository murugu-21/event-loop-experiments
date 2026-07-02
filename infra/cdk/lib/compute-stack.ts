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
      // Buildx plugin — AL2023's `dnf install docker` does NOT include it, and
      // `docker compose build` requires buildx >= 0.17. Without this, the on-box
      // `up --build` fails with "compose build requires buildx 0.17.0 or later".
      "curl -fSL https://github.com/docker/buildx/releases/download/v0.19.3/buildx-v0.19.3.linux-arm64 -o /usr/local/lib/docker/cli-plugins/docker-buildx",
      "chmod +x /usr/local/lib/docker/cli-plugins/docker-buildx",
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
