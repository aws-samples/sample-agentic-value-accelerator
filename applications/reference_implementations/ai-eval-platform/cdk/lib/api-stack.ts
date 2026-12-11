// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * ApiStack — read API that the dashboard calls to render results.
 *
 * Creates: 1 Lambda function (Python 3.12, FastAPI via Mangum) and 1 HTTP API
 * Gateway with a catch-all route to the Lambda. The Lambda is granted read on
 * the eval-results table, read/write on the datasets table, and read/write on
 * the datasets bucket.
 *
 * Why: the React dashboard needs a backend to list runs, fetch run detail, list
 * datasets, and compare two runs for regressions.
 *
 * ACCESS CONTROL: this HTTP API is reachable only through the dashboard's
 * CloudFront distribution (which enforces the WAF IP allowlist). CloudFront
 * injects a secret `X-Origin-Verify` header on origin requests and the Lambda
 * rejects any request without it, so the public execute-api endpoint can't be
 * called directly to bypass the WAF. This is origin gating, NOT per-user auth:
 * for multi-user/production, additionally attach a Cognito JWT authorizer and
 * restrict CORS origins to the dashboard domain.
 *
 * Validate: CloudFormation stack `ai-eval-fsi-api` → the `ApiUrl` output;
 * `GET {ApiUrl}/api/health` returns {"status":"healthy"}.
 */
import * as cdk from 'aws-cdk-lib';
import * as path from 'path';
import { execSync } from 'child_process';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigatewayIntegrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as apigatewayAuthorizers from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface ApiStackProps extends cdk.StackProps {
  projectName: string;
  evalTable: dynamodb.ITable;
  datasetsTable: dynamodb.ITable;
  agentRegistryTable: dynamodb.ITable;
  /** Durable state for asynchronously-run dashboard pipeline invocations. */
  pipelineSessionsTable: dynamodb.ITable;
  datasetsBucket: s3.IBucket;
  userPool: cognito.IUserPool;
  /** Langfuse deep-link base URL (CloudFront) from the observability stack. */
  langfuseUrl: string;
  /** Langfuse project id for deep-links. */
  langfuseProjectId: string;
  /** Secret holding Langfuse API keys ({publicKey, secretKey}). */
  langfuseSecret: secretsmanager.ISecret;
  /**
   * HMAC secret shared with the AVA Control Plane's fsi_sso minter.
   * When set, the stack creates `${project}/ava/signing-secret` in Secrets
   * Manager and attaches an HTTP API Lambda authorizer that HMAC-verifies the
   * AVA handoff token on every /api/* request (except /api/health and
   * OPTIONS). Empty = standalone (origin-verify header is the only gate).
   */
  avaFsiAppSigningSecret?: string;
}

export class ApiStack extends cdk.Stack {
  /** Exposed so the dashboard's CloudFront can serve the API same-origin at /api/*. */
  public readonly httpApi: apigateway.HttpApi;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);

    const { projectName, evalTable, datasetsTable, agentRegistryTable, pipelineSessionsTable, datasetsBucket, userPool, langfuseUrl, langfuseProjectId, langfuseSecret, avaFsiAppSigningSecret } = props;
    const avaAuthEnabled = !!(avaFsiAppSigningSecret && avaFsiAppSigningSecret.length > 0);

    // The eval-runner AgentCore runtime ARN is produced by `agentcore deploy`
    // (an external step), so it's supplied at deploy time via context or env:
    //   cdk deploy ai-eval-fsi-api -c demorunnerArn=arn:aws:bedrock-agentcore:...:runtime/...
    // When set, /api/pipeline/invoke is enabled and the Lambda is granted invoke.
    const demorunnerArn = (this.node.tryGetContext('demorunnerArn') as string) || process.env.DEMORUNNER_ARN || '';

    const apiAssetPath = path.join(__dirname, '..', '..', 'api');

    // --- Origin-verify secret (CloudFront-only access) ---
    // CloudFront injects this value as the X-Origin-Verify header on origin
    // requests to the API; the Lambda rejects requests that lack it, so the
    // public execute-api endpoint can't be used to bypass CloudFront + WAF.
    // Uses a well-known name so the dashboard stack can reference it as a
    // CloudFormation dynamic reference (no cross-stack secret value in a template).
    const originVerifySecret = new secretsmanager.Secret(this, 'OriginVerifySecret', {
      secretName: `${projectName}/api/origin-verify`,
      description: `Shared secret proving requests to the ${projectName} API came through CloudFront`,
      generateSecretString: { passwordLength: 40, excludePunctuation: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // --- Lambda function (FastAPI + Mangum) ---
    const apiFunction = new lambda.Function(this, 'ApiFunction', {
      functionName: `${projectName}-api`,
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'main.handler',
      // Bundle Python dependencies (FastAPI, Mangum, boto3, pydantic) at synth.
      // Prefers LOCAL bundling with the host's pip (no Docker needed) and only
      // falls back to Docker if pip is unavailable. To keep the artifacts
      // Lambda-compatible regardless of the build host (e.g. building on macOS
      // for a Linux/x86_64 Python 3.12 runtime), pip downloads manylinux cp312
      // wheels via --platform/--python-version/--only-binary.
      code: lambda.Code.fromAsset(apiAssetPath, {
        bundling: {
          image: lambda.Runtime.PYTHON_3_12.bundlingImage,
          command: [
            'bash', '-c',
            'pip install -r requirements.txt -t /asset-output && cp -au . /asset-output',
          ],
          local: {
            tryBundle(outputDir: string): boolean {
              try {
                execSync('python3 -m pip --version', { stdio: 'ignore' });
              } catch {
                return false; // no local pip -> fall back to Docker image
              }
              execSync(
                'python3 -m pip install -r requirements.txt ' +
                  '--platform manylinux2014_x86_64 --python-version 3.12 ' +
                  '--implementation cp --only-binary=:all: --upgrade ' +
                  `--target "${outputDir}"`,
                { cwd: apiAssetPath, stdio: 'inherit' }
              );
              execSync(`cp -a "${apiAssetPath}/." "${outputDir}"`, { stdio: 'inherit' });
              return true;
            },
          },
        },
      }),
      // This one function serves two roles: the synchronous HTTP API (where API
      // Gateway caps the request at 30s regardless of this value) and the
      // asynchronous pipeline worker it self-invokes. 15 minutes is Lambda's
      // hard maximum, and a full seven-phase run can exceed it — see the
      // retryAttempts note below and the ceiling documented in DEPLOY.md.
      timeout: cdk.Duration.minutes(15),
      // NEVER retry the async pipeline worker.
      //
      // Lambda's default asynchronous invocation policy is 2 retries. The worker
      // invokes a full evaluation, so a timeout (or any error) made Lambda run
      // the ENTIRE seven-phase pipeline up to three times for one click: three
      // times the Bedrock spend, three duplicate sets of eval-results rows, and
      // three concurrent runs competing for the same agents. A retry here cannot
      // help either, because the work is not idempotent and the second attempt
      // starts from scratch against the same 15-minute ceiling.
      retryAttempts: 0,
      memorySize: 512,
      // Without this the log group is created implicitly with no expiry, so the
      // request logs accumulate for the life of the account. The other functions
      // in this app already set a retention; this one was the exception.
      logRetention: logs.RetentionDays.ONE_WEEK,
      environment: {
        EVAL_TABLE: evalTable.tableName,
        DATASETS_TABLE: datasetsTable.tableName,
        AGENTS_TABLE: agentRegistryTable.tableName,
        SESSIONS_TABLE: pipelineSessionsTable.tableName,
        DATASETS_BUCKET: datasetsBucket.bucketName,
        COGNITO_USER_POOL_ID: userPool.userPoolId,
        ACCOUNT_ID: cdk.Aws.ACCOUNT_ID,
        REGION: cdk.Aws.REGION,
        // Observability + prompt management (auto-wired from the CDK stacks):
        //   LANGFUSE_URL / LANGFUSE_PROJECT_ID  -> observability deep-links
        //   LANGFUSE_SECRET_ARN                 -> keys for /api/prompts (read at runtime)
        LANGFUSE_URL: langfuseUrl,
        LANGFUSE_PROJECT_ID: langfuseProjectId,
        LANGFUSE_SECRET_ARN: langfuseSecret.secretArn,
        // Requests must carry this secret (injected by CloudFront) or be rejected.
        ORIGIN_VERIFY_SECRET_ARN: originVerifySecret.secretArn,
        // Enables /api/pipeline/invoke when the eval runner is deployed.
        ...(demorunnerArn ? { DEMORUNNER_ARN: demorunnerArn } : {}),
      },
    });

    // Grant permissions
    evalTable.grantReadData(apiFunction);
    datasetsTable.grantReadWriteData(apiFunction);
    agentRegistryTable.grantReadWriteData(apiFunction);
    pipelineSessionsTable.grantReadWriteData(apiFunction);
    datasetsBucket.grantReadWrite(apiFunction);
    langfuseSecret.grantRead(apiFunction);
    originVerifySecret.grantRead(apiFunction);
    // The function self-invokes asynchronously to run the pipeline in the
    // background, so it needs lambda:InvokeFunction on itself.
    //
    // Note: apiFunction.grantInvoke(apiFunction) cannot be used here — it makes
    // the role policy reference the function while the function references the
    // role, which CloudFormation rejects as a circular dependency. The function
    // name is fixed above, so build the ARN as a string instead: the policy then
    // depends on nothing.
    apiFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['lambda:InvokeFunction'],
      resources: [
        `arn:aws:lambda:${this.region}:${this.account}:function:${projectName}-api`,
      ],
    }));

    // Allow the API to invoke the eval-runner AgentCore runtime (when configured).
    if (demorunnerArn) {
      apiFunction.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeAgentRuntime'],
        resources: [demorunnerArn, `${demorunnerArn}/*`],
      }));
    }

    // --- AVA FSI SSO Lambda authorizer (optional, enabled when secret is set) ---
    // Verifies the HMAC-signed handoff token the AVA Control Plane mints. The
    // same token the CloudFront Function in DashboardStack verifies at the edge
    // (and sets as ava_session) is re-verified here so the public execute-api
    // endpoint cannot be called directly even if someone discovers it. Fail-closed
    // by default: with no secret, no token can validate.
    let avaAuthorizer: apigatewayAuthorizers.HttpLambdaAuthorizer | undefined;
    if (avaAuthEnabled) {
      const avaSigningSecret = new secretsmanager.Secret(this, 'AvaSigningSecret', {
        secretName: `${projectName}/ava/signing-secret`,
        description: `AVA FSI SSO HMAC secret for ${projectName} API authorizer`,
        secretStringValue: cdk.SecretValue.unsafePlainText(avaFsiAppSigningSecret!),
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });

      const avaAuthorizerFn = new lambda.Function(this, 'AvaSsoAuthorizerFn', {
        functionName: `${projectName}-ava-sso-authorizer`,
        runtime: lambda.Runtime.PYTHON_3_12,
        handler: 'ava_sso_authorizer.handler',
        // Pure stdlib — no pip install needed; bundle only the single source file.
        code: lambda.Code.fromAsset(apiAssetPath, {
          exclude: ['*', '!ava_sso_authorizer.py'],
        }),
        timeout: cdk.Duration.seconds(5),
        memorySize: 128,
        logRetention: logs.RetentionDays.ONE_WEEK,
        environment: {
          AVA_FSI_APP_SIGNING_SECRET: avaFsiAppSigningSecret!,
        },
      });
      // Keep the secret reachable from the function so operators can rotate the
      // secret value and point the function at it later without redeploying code.
      avaSigningSecret.grantRead(avaAuthorizerFn);

      avaAuthorizer = new apigatewayAuthorizers.HttpLambdaAuthorizer(
        'AvaSsoAuthorizer',
        avaAuthorizerFn,
        {
          authorizerName: `${projectName}-ava-sso`,
          responseTypes: [apigatewayAuthorizers.HttpLambdaResponseType.SIMPLE],
          // Identity source is Cookie, not Authorization.
          //
          // The CloudFront Function sets `ava_session` as HttpOnly for
          // defense in depth, which means document.cookie in the SPA can't
          // see it, which means avaAuthHeaders() in dashboard/src/services/
          // avaSso.ts returns an empty object and the `Authorization` header
          // never arrives at API Gateway. But fetch() with its default
          // same-origin credentials policy ALWAYS attaches cookies on
          // same-origin requests, HttpOnly or not — HttpOnly only restricts
          // JavaScript visibility, not transport. So Cookie is the only
          // header reliably present, and listing it alone here is what
          // keeps API Gateway from short-circuiting with a 401 BEFORE the
          // authorizer Lambda is invoked.
          //
          // The Lambda itself (api/ava_sso_authorizer.py) still reads both
          // Authorization and Cookie, so standalone callers that mint their
          // own Authorization header continue to work.
          identitySource: ['$request.header.Cookie'],
          resultsCacheTtl: cdk.Duration.minutes(5),
        },
      );
    }

    // --- HTTP API Gateway ---
    // No wildcard CORS at the edge. The dashboard is same-origin (served under
    // the same CloudFront domain at /api/*), so it needs no CORS. A wildcard
    // preflight responder here would let any origin's preflight succeed, enabling
    // drive-by cross-origin calls. Cross-origin access, if ever needed, is opt-in
    // via the Lambda's CORS_ALLOWED_ORIGINS env (OPTIONS routes to the Lambda,
    // whose CORS middleware only answers preflight for explicitly allowed origins).
    const httpApi = new apigateway.HttpApi(this, 'EvalHttpApi', {
      apiName: `${projectName}-api`,
    });

    // Lambda integration
    const lambdaIntegration = new apigatewayIntegrations.HttpLambdaIntegration(
      'ApiIntegration',
      apiFunction
    );

    // Catch-all route — AVA SSO authorizer attached when configured. The
    // authorizer itself allow-lists /api/health, /health, and OPTIONS so health
    // probes and CORS preflights still work; everything else must present a
    // valid handoff token.
    httpApi.addRoutes({
      path: '/{proxy+}',
      methods: [apigateway.HttpMethod.ANY],
      integration: lambdaIntegration,
      ...(avaAuthorizer ? { authorizer: avaAuthorizer } : {}),
    });

    this.httpApi = httpApi;

    // --- Outputs ---
    new cdk.CfnOutput(this, 'ApiUrl', {
      value: httpApi.apiEndpoint,
      description: 'API Gateway endpoint (direct). The dashboard reaches it same-origin via CloudFront at /api.',
    });
  }
}
