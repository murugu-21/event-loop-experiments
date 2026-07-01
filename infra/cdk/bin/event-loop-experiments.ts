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
