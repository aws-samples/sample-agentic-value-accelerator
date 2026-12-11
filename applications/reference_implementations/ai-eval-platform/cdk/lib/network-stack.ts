// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * NetworkStack — foundational networking for the evaluation sample.
 *
 * Creates: 1 VPC across 2 Availability Zones, 2 public + 2 private subnets,
 * 1 NAT gateway, and S3 + DynamoDB gateway VPC endpoints (so traffic to those
 * services stays on the AWS backbone instead of the public internet).
 *
 * Why: Langfuse (ECS Fargate) and its RDS instance run inside private subnets
 * and need outbound egress via the NAT gateway; DynamoDB and S3 are reached
 * privately through the gateway endpoints.
 *
 * Validate: CloudFormation stack `ai-eval-fsi-network` → VPC console shows the
 * VPC, 4 subnets, 1 NAT gateway, and 2 gateway endpoints.
 */
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

export interface NetworkStackProps extends cdk.StackProps {
  projectName: string;
}

export class NetworkStack extends cdk.Stack {
  public readonly vpc: ec2.IVpc;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    // VPC with 2 public + 2 private subnets across 2 AZs.
    //
    // The NAT gateway's Elastic IP is left to CDK. Nothing here depends on the
    // egress address being a known value: the only thing that ever did was
    // allowlisting the runner against a WAF-gated endpoint, and no such endpoint
    // exists now. Allocating the EIP explicitly instead would change the NAT's
    // AllocationId, which CloudFormation can only apply by REPLACING the NAT
    // gateway -- a needless interruption to egress for everything in the private
    // subnets.
    this.vpc = new ec2.Vpc(this, 'EvalVpc', {
      vpcName: `${props.projectName}-vpc`,
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
        {
          cidrMask: 24,
          name: 'private',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
        },
      ],
    });

    // VPC Endpoints for AWS services (keeps traffic private)
    this.vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
    });

    this.vpc.addGatewayEndpoint('DynamoDBEndpoint', {
      service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
    });

    // Outputs
    new cdk.CfnOutput(this, 'VpcId', {
      value: this.vpc.vpcId,
      description: 'VPC ID for the evaluation platform',
    });
  }
}
