// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * ObservabilityStack — LLM tracing infrastructure (Langfuse).
 *
 * Creates: 1 ECS (Fargate) cluster hosting Langfuse, plus supporting infra:
 *   - RDS PostgreSQL 15 (t3.micro) with generated DB credentials.
 *   - A Langfuse Fargate service behind an internet-facing ALB that is locked to
 *     CloudFront's origin-facing prefix list, fronted by a CloudFront distribution.
 *   - Secrets Manager secrets: DB creds, headless-init API keys, and the
 *     NEXTAUTH_SECRET / SALT used by Langfuse for session + API-key crypto.
 *   - 1 security group; CloudWatch logs retained 1 week.
 *
 * Why: Langfuse captures LLM traces, token counts, cost, and judge explanations.
 * (Distributed tracing of tool calls goes to CloudWatch GenAI Observability,
 * which AgentCore emits automatically — there is no self-hosted collector here.)
 *
 * Validate: CloudFormation stack `ai-eval-fsi-observability` → ECS console (1
 * running service). Open the `LangfuseUrl` CloudFront output.
 * Note: the Fargate service takes a few minutes to reach a healthy state.
 */
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecs_patterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as path from 'path';
import { Construct } from 'constructs';

export interface ObservabilityStackProps extends cdk.StackProps {
  projectName: string;
  vpc: ec2.IVpc;
}

export class ObservabilityStack extends cdk.Stack {
  public readonly langfuseUrl: string;
  /** Deterministic Langfuse project id (also used for deep-links). */
  public readonly langfuseProjectId: string;
  /** Secret holding Langfuse API keys ({publicKey, secretKey}) for the API/runner. */
  public readonly langfuseInitSecret: secretsmanager.ISecret;

  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);

    const { vpc, projectName } = props;

    // --- ECS Cluster (hosts Langfuse) ---
    const cluster = new ecs.Cluster(this, 'ObsCluster', {
      clusterName: `${projectName}-observability`,
      vpc,
    });

    // =================================================================
    // LANGFUSE (LLM Tracing + Eval Observability)
    // =================================================================

    // RDS Postgres for Langfuse
    const langfuseDb = new rds.DatabaseInstance(this, 'LangfuseDb', {
      instanceIdentifier: `${projectName}-langfuse-db`,
      engine: rds.DatabaseInstanceEngine.postgres({
        version: rds.PostgresEngineVersion.VER_15,
      }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      databaseName: 'langfuse',
      credentials: rds.Credentials.fromGeneratedSecret('langfuse_admin', {
        secretName: `${projectName}/langfuse/db-credentials`,
      }),
      // Encrypt Langfuse's Postgres at rest (holds prompt/response payloads).
      storageEncrypted: true,
      // DESTROY and deletionProtection:false are deliberate, so the teardown script
      // can actually tear the sample down and stop charging you. They are the wrong
      // settings for a database you care about: turn deletion protection on and
      // switch the removal policy to RETAIN or SNAPSHOT before this holds anything
      // that matters.
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      deletionProtection: false,
      allocatedStorage: 20,
    });

    // Langfuse security group
    const langfuseSg = new ec2.SecurityGroup(this, 'LangfuseSg', {
      vpc,
      description: 'Langfuse ECS service',
      allowAllOutbound: true,
    });

    // Allow Langfuse to connect to RDS
    langfuseDb.connections.allowFrom(langfuseSg, ec2.Port.tcp(5432));

    // --- Langfuse headless initialization ---
    // Langfuse v2 can provision an org + project + API keys at container start
    // via LANGFUSE_INIT_* env vars, so a fresh deploy comes up with KNOWN keys
    // (no manual signup). The secret key is generated and kept in Secrets
    // Manager; the public key is non-secret and templated in. The API Lambda
    // and the prompt-seed custom resource read the keys from this secret.
    const langfuseProjectId = 'fsi-eval';
    const langfusePublicKey = `pk-lf-${projectName}`;
    this.langfuseProjectId = langfuseProjectId;

    const langfuseInitSecret = new secretsmanager.Secret(this, 'LangfuseInitKeys', {
      secretName: `${projectName}/langfuse/init-keys`,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          publicKey: langfusePublicKey,
          orgId: 'fsi-org',
          projectId: langfuseProjectId,
          userEmail: 'admin@fsi-eval.local',
        }),
        generateStringKey: 'secretKey',
        excludePunctuation: true,
        passwordLength: 40,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.langfuseInitSecret = langfuseInitSecret;

    // Keep the interactive administrator password separate from the project API
    // key. Telemetry agents can read the project key, but must never gain the
    // credential used to sign in as the Langfuse administrator.
    const langfuseAdminPasswordSecret = new secretsmanager.Secret(this, 'LangfuseAdminPassword', {
      secretName: `${projectName}/langfuse/admin-password`,
      description: 'Password for the seeded Langfuse administrator account',
      generateSecretString: { passwordLength: 40, excludePunctuation: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // --- Langfuse session/crypto secrets ---
    // NEXTAUTH_SECRET signs session JWTs and SALT hashes stored API keys, so they
    // must be high-entropy and NOT derivable from anything in the repo. They are
    // generated randomly here and stored in Secrets Manager, then injected into
    // the container as ECS secrets (referenced by ARN in the task definition — no
    // plaintext). Generated once, they stay stable across stack updates, so
    // sessions and previously-issued API keys remain valid.
    const langfuseNextAuthSecret = new secretsmanager.Secret(this, 'LangfuseNextAuthSecret', {
      secretName: `${projectName}/langfuse/nextauth-secret`,
      description: 'Langfuse NEXTAUTH_SECRET (signs session JWTs)',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const langfuseSalt = new secretsmanager.Secret(this, 'LangfuseSalt', {
      secretName: `${projectName}/langfuse/salt`,
      description: 'Langfuse SALT (hashes stored API keys)',
      generateSecretString: { passwordLength: 32, excludePunctuation: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Langfuse Fargate service with ALB
    const langfuseService = new ecs_patterns.ApplicationLoadBalancedFargateService(this, 'LangfuseService', {
      cluster,
      serviceName: `${projectName}-langfuse`,
      taskImageOptions: {
        // Pinned to the Langfuse v2 line: single container that runs on Postgres
        // alone. (langfuse/langfuse:latest is v3, which additionally requires
        // ClickHouse + Redis + S3 + ENCRYPTION_KEY and would crash on startup here.)
        image: ecs.ContainerImage.fromRegistry('langfuse/langfuse:2.95.11'),
        containerPort: 3000,
        environment: {
          NODE_ENV: 'production',
          NEXTAUTH_URL: 'http://localhost:3000',
          // Close the public account-creation surface. Langfuse is reachable via
          // CloudFront (the runner posts traces to it from AWS egress IPs, so it
          // can't be IP-allowlisted like the dashboard); disabling signup means a
          // stranger can't self-register on a service holding prompt/response data.
          // The headless-init admin user is still created at startup.
          AUTH_DISABLE_SIGNUP: 'true',
          DATABASE_HOST: langfuseDb.dbInstanceEndpointAddress,
          DATABASE_PORT: '5432',
          DATABASE_NAME: 'langfuse',
          // Headless init: create org/project/user with deterministic identifiers.
          LANGFUSE_INIT_ORG_ID: 'fsi-org',
          LANGFUSE_INIT_ORG_NAME: 'FSI Eval',
          LANGFUSE_INIT_PROJECT_ID: langfuseProjectId,
          LANGFUSE_INIT_PROJECT_NAME: 'FSI Evaluation',
          LANGFUSE_INIT_PROJECT_PUBLIC_KEY: langfusePublicKey,
          LANGFUSE_INIT_USER_EMAIL: 'admin@fsi-eval.local',
          LANGFUSE_INIT_USER_NAME: 'FSI Admin',
          // Allow the ALB/CloudFront host header through Next.js.
          HOSTNAME: '0.0.0.0',
        },
        secrets: {
          // High-entropy, injected from Secrets Manager (not plaintext env).
          NEXTAUTH_SECRET: ecs.Secret.fromSecretsManager(langfuseNextAuthSecret),
          SALT: ecs.Secret.fromSecretsManager(langfuseSalt),
          DATABASE_USERNAME: ecs.Secret.fromSecretsManager(langfuseDb.secret!, 'username'),
          DATABASE_PASSWORD: ecs.Secret.fromSecretsManager(langfuseDb.secret!, 'password'),
          LANGFUSE_INIT_PROJECT_SECRET_KEY: ecs.Secret.fromSecretsManager(langfuseInitSecret, 'secretKey'),
          LANGFUSE_INIT_USER_PASSWORD: ecs.Secret.fromSecretsManager(langfuseAdminPasswordSecret),
        },
        logDriver: ecs.LogDrivers.awsLogs({
          streamPrefix: 'langfuse',
          logRetention: logs.RetentionDays.ONE_WEEK,
        }),
      },
      desiredCount: 1,
      cpu: 512,
      memoryLimitMiB: 1024,
      // Internet-facing ALB, but the listener is NOT opened to the world here —
      // its security group is restricted to CloudFront's origin-facing prefix
      // list below, so only CloudFront can reach Langfuse (which then enforces
      // its own login). This is required because CloudFront cannot reach an
      // internal ALB.
      publicLoadBalancer: true,
      openListener: false,
      securityGroups: [langfuseSg],
      // Give the container time to run DB migrations before health checks count.
      healthCheckGracePeriod: cdk.Duration.seconds(300),
    });

    // Restrict the ALB to CloudFront's managed origin-facing prefix list, so the
    // internet-facing ALB is only reachable through CloudFront.
    const cfPrefixList = new cr.AwsCustomResource(this, 'CloudFrontOriginPrefixList', {
      onUpdate: {
        service: 'EC2',
        action: 'describeManagedPrefixLists',
        parameters: {
          Filters: [{ Name: 'prefix-list-name', Values: ['com.amazonaws.global.cloudfront.origin-facing'] }],
        },
        physicalResourceId: cr.PhysicalResourceId.of('cf-origin-facing-prefix-list'),
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE }),
    });
    const cfPrefixListId = cfPrefixList.getResponseField('PrefixLists.0.PrefixListId');
    langfuseService.loadBalancer.connections.allowFrom(
      ec2.Peer.prefixList(cfPrefixListId),
      ec2.Port.tcp(80),
      'CloudFront origin-facing only'
    );

    // Langfuse's health endpoint (default "/" returns a redirect, not 200).
    langfuseService.targetGroup.configureHealthCheck({
      path: '/api/public/health',
      healthyHttpCodes: '200',
      interval: cdk.Duration.seconds(30),
      timeout: cdk.Duration.seconds(10),
      unhealthyThresholdCount: 5,
    });

    // CloudFront in front of Langfuse ALB
    const langfuseCf = new cloudfront.Distribution(this, 'LangfuseCf', {
      defaultBehavior: {
        // Viewer-to-CloudFront is HTTPS. CloudFront-to-ALB is HTTP, and that gap is
        // worth naming rather than hiding: Langfuse login credentials and the
        // prompt/response payloads cross this leg unencrypted, inside AWS's network.
        // Closing it needs HTTPS on the listener, which needs an ACM certificate,
        // which needs a domain you own -- none of which a sample can assume. If you
        // run this on anything real, put a domain and certificate on the ALB and
        // change this to HTTPS_ONLY.
        origin: new origins.LoadBalancerV2Origin(langfuseService.loadBalancer, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      },
    });

    this.langfuseUrl = `https://${langfuseCf.distributionDomainName}`;

    // --- Seed Langfuse prompt(s) on deploy ---
    // Waits for Langfuse (via CloudFront) to be healthy, then creates the
    // managed prompt from the bundled text using the headless-init keys.
    const promptSeedFn = new lambda.Function(this, 'PromptSeedFunction', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'seed-prompts')),
      timeout: cdk.Duration.minutes(12),
      memorySize: 256,
      logRetention: logs.RetentionDays.ONE_WEEK,
      environment: {
        LANGFUSE_HOST: this.langfuseUrl,
        LANGFUSE_SECRET_ARN: langfuseInitSecret.secretArn,
        PROMPT_NAME: 'fsi-trade-ops-agent',
      },
    });
    langfuseInitSecret.grantRead(promptSeedFn);

    const promptProvider = new cr.Provider(this, 'PromptSeedProvider', {
      onEventHandler: promptSeedFn,
      logRetention: logs.RetentionDays.ONE_WEEK,
    });
    const promptSeed = new cdk.CustomResource(this, 'PromptSeedResource', {
      serviceToken: promptProvider.serviceToken,
      properties: { Trigger: Date.now().toString() },
    });
    // Langfuse must be running (and its CloudFront created) before we seed.
    promptSeed.node.addDependency(langfuseService);
    promptSeed.node.addDependency(langfuseCf);

    // --- Outputs ---
    new cdk.CfnOutput(this, 'LangfuseUrl', {
      value: this.langfuseUrl,
      description: 'Langfuse URL (LLM traces, costs, eval scores)',
    });
    new cdk.CfnOutput(this, 'LangfuseInitSecretName', {
      value: langfuseInitSecret.secretName,
      description: 'Secrets Manager secret holding Langfuse project API keys',
    });
    new cdk.CfnOutput(this, 'LangfuseAdminPasswordSecretName', {
      value: langfuseAdminPasswordSecret.secretName,
      description: 'Secrets Manager secret holding the seeded admin@fsi-eval.local password',
    });
  }
}
