// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * DashboardStack — hosting for the React results dashboard (private by default).
 *
 * Creates:
 *   - 1 private S3 bucket (BlockPublicAccess ALL) readable ONLY by this
 *     CloudFront distribution via Origin Access Control (OAC) — never public.
 *   - 1 CloudFront distribution that serves BOTH the SPA (default behavior -> S3)
 *     and the API same-origin (`/api/*` behavior -> the HTTP API origin), so the
 *     browser never makes a cross-origin call and no API URL is hardcoded.
 *   - Attaches the CLOUDFRONT WAF WebACL (an IP allowlist created in us-east-1 by
 *     WafStack and referenced cross-region) so the site + API are private by
 *     default; widening the CIDR (or 0.0.0.0/0) is the opt-in to public.
 *   - Auto-build: the React app is built in a Node Docker image at deploy time
 *     and uploaded to the bucket, along with a generated `config.json` (API base
 *     + observability links from stack outputs). No manual build/wiring needed.
 *
 * Why: "deploy the CDK -> open the CloudFront URL -> the dashboard works," while
 * staying locked to your IP and carrying no secrets or hardcoded account values.
 *
 * Validate: CloudFormation stack `ai-eval-fsi-dashboard` -> open the
 * `DashboardUrl` output from your allowed IP (other IPs get HTTP 403 from WAF).
 */
import * as cdk from 'aws-cdk-lib';
import * as path from 'path';
import * as fs from 'fs';
import { execSync } from 'child_process';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as apigateway from 'aws-cdk-lib/aws-apigatewayv2';
import { Construct } from 'constructs';

export interface DashboardStackProps extends cdk.StackProps {
  projectName: string;
  /** HTTP API fronted same-origin at /api/*. */
  httpApi: apigateway.HttpApi;
  /** Langfuse base URL (available for future config.json injection). */
  langfuseUrl: string;
  /** ARN of the CLOUDFRONT WAF WebACL (created in us-east-1 by WafStack). */
  webAclArn: string;
  /**
   * HMAC secret shared with the AVA Control Plane's fsi_sso token minter.
   * When set, the viewer-request CF Function HMAC-verifies ?ava_token= handoff
   * tokens (and the ava_session cookie) at the edge before serving the SPA, and
   * 302s unauthenticated callers to {avaUiLoginUrl}. Empty = standalone mode
   * (WAF IP allowlist is the only gate; SPA function does rewrite only).
   */
  avaFsiAppSigningSecret?: string;
  /** AVA Control Plane sign-in URL used by the edge 302 on auth failure. */
  avaUiLoginUrl?: string;
}

export class DashboardStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: DashboardStackProps) {
    super(scope, id, props);

    const { projectName, httpApi, langfuseUrl, webAclArn, avaFsiAppSigningSecret, avaUiLoginUrl } = props;

    const dashboardAssetPath = path.join(__dirname, '..', '..', 'dashboard');
    // jwt_auth_function.js lives at the project root (sibling of cdk/, dashboard/, api/).
    // The same source is reused verbatim across AVA reference apps so the verifier contract
    // stays identical.
    const jwtAuthSourcePath = path.join(__dirname, '..', '..', 'jwt_auth_function.js');
    const avaAuthEnabled = !!(avaFsiAppSigningSecret && avaFsiAppSigningSecret.length > 0);

    // --- S3 bucket for the built SPA (private; readable only via CloudFront OAC) ---
    const dashboardBucket = new s3.Bucket(this, 'DashboardBucket', {
      bucketName: `${projectName}-dashboard-${cdk.Aws.ACCOUNT_ID}-${cdk.Aws.REGION}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      // S3 applies SSE-S3 to new buckets anyway; stated explicitly so the intent
      // is visible in the template rather than inherited from an account default.
      encryption: s3.BucketEncryption.S3_MANAGED,
      // Denies any request arriving over plain HTTP. CloudFront reaches this
      // bucket over HTTPS via OAC, so nothing legitimate is affected.
      enforceSSL: true,
    });

    // --- API origin: {apiId}.execute-api.{region}.amazonaws.com ---
    const apiDomain = `${httpApi.apiId}.execute-api.${this.region}.amazonaws.com`;

    // --- CloudFront: SPA (default) + API (/api/*), protected by the WAF ---
    // SPA routing, done at the edge instead of with custom error responses.
    //
    // The obvious way to serve a single-page app on CloudFront is to map 403/404
    // to /index.html with status 200. That works for the SPA but it is a
    // DISTRIBUTION-WIDE setting, so it also rewrites genuine API errors: an
    // origin-verify 403 or an unknown /api/ route reaches the browser as HTML
    // with a 200, and the dashboard fails with "Unexpected token '<'" instead of
    // showing the real error.
    //
    // Instead, rewrite extensionless paths to /index.html in a viewer-request
    // function attached ONLY to the default (S3) behavior. The /api/* behavior
    // has no function, so API responses keep their real status codes and bodies.
    // ------------------------------------------------------------------
    // viewer-request CloudFront Function
    //
    // Two modes:
    //   1. AVA-integrated (avaFsiAppSigningSecret set): load the shared AVA
    //      jwt_auth_function.js, substitute the HMAC secret + login URL at
    //      synth, and let it do BOTH the bootstrap/verify flow AND the SPA
    //      extensionless rewrite. Runtime cloudfront-js-2.0 is required (uses
    //      crypto.createHmac + response.cookies).
    //   2. Standalone (secret empty): keep the inline SPA-rewrite only. In
    //      this mode the WAF IP allowlist is the only gate — same posture as
    //      before AVA integration landed.
    // ------------------------------------------------------------------
    let spaRouting: cloudfront.Function;
    if (avaAuthEnabled) {
      if (!fs.existsSync(jwtAuthSourcePath)) {
        throw new Error(
          `avaFsiAppSigningSecret is set but ${jwtAuthSourcePath} is missing — ` +
            `cannot build the AVA edge auth CloudFront Function.`,
        );
      }
      // IMPORTANT: replace EVERY occurrence of each placeholder, not just the
      // first one. jwt_auth_function.js names each placeholder in a header
      // comment AND in a `var … = "__X__"` line; a first-match-only
      // replace() would substitute the comment and leave the real variable
      // literal untouched — producing a function that 302s to a URL named
      // "/__LOGIN_URL__" at runtime. A `/g` regex works at any TS lib
      // target; .replaceAll() needs ES2021 lib (lib/dashboard-stack.ts:127
      // compiled under ts-node with the CDK's pre-ES2021 tsconfig failed on
      // this with "Property 'replaceAll' does not exist on type 'string'").
      const jwtAuthSource = fs
        .readFileSync(jwtAuthSourcePath, 'utf8')
        .replace(/__SIGNING_SECRET__/g, avaFsiAppSigningSecret!)
        .replace(/__LOGIN_URL__/g, avaUiLoginUrl || '');
      spaRouting = new cloudfront.Function(this, 'SpaRouting', {
        comment: 'AVA FSI SSO — HMAC verify ?ava_token / ava_session cookie, then SPA rewrite',
        runtime: cloudfront.FunctionRuntime.JS_2_0,
        code: cloudfront.FunctionCode.fromInline(jwtAuthSource),
      });
    } else {
      spaRouting = new cloudfront.Function(this, 'SpaRouting', {
        comment: 'Rewrite SPA routes to /index.html (S3 behavior only)',
        code: cloudfront.FunctionCode.fromInline(`
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  // Static assets keep their path; anything without a file extension is a
  // client-side route and is served the SPA shell.
  var lastSegment = uri.substring(uri.lastIndexOf('/') + 1);
  if (lastSegment.indexOf('.') === -1) {
    request.uri = '/index.html';
  }
  return request;
}
      `),
      });
    }

    const distribution = new cloudfront.Distribution(this, 'DashboardDistribution', {
      defaultBehavior: {
        // OAC: bucket stays private; only this distribution can read it.
        origin: origins.S3BucketOrigin.withOriginAccessControl(dashboardBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        functionAssociations: [
          {
            function: spaRouting,
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      additionalBehaviors: {
        '/api/*': {
          origin: new origins.HttpOrigin(apiDomain, {
            protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
            // Inject the shared origin-verify secret so the API can prove the
            // request came through CloudFront (and thus the WAF). Referenced by
            // the secret's well-known name as a CloudFormation dynamic reference,
            // so the value is not a literal in this template. The API stack owns
            // the secret; this stack depends on it, so it exists at deploy time.
            customHeaders: {
              'X-Origin-Verify': cdk.SecretValue.secretsManager(
                `${projectName}/api/origin-verify`,
              ).unsafeUnwrap(),
            },
          }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        },
      },
      defaultRootObject: 'index.html',
      webAclId: webAclArn,
      // Deliberately no errorResponses — see the SpaRouting function above.
      // Mapping 403/404 to index.html here would also swallow API errors.
    });

    // --- Auto-build the SPA (Node Docker image) + generate config.json ---
    new s3deploy.BucketDeployment(this, 'DeployDashboard', {
      destinationBucket: dashboardBucket,
      distribution,
      distributionPaths: ['/*'],
      sources: [
        s3deploy.Source.asset(dashboardAssetPath, {
          bundling: {
            // Prefers LOCAL bundling with the host's npm (no Docker needed) and
            // only falls back to Docker if npm is unavailable. Node is already a
            // prerequisite for the CDK CLI, so this normally needs no Docker.
            image: cdk.DockerImage.fromRegistry('public.ecr.aws/docker/library/node:20'),
            user: 'root',
            command: [
              'bash', '-c',
              'npm ci && npm run build && cp -r dist/* /asset-output/',
            ],
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  execSync('npm --version', { stdio: 'ignore' });
                } catch {
                  return false; // no local npm -> fall back to Docker image
                }
                execSync('npm ci', { cwd: dashboardAssetPath, stdio: 'inherit' });
                execSync('npm run build', { cwd: dashboardAssetPath, stdio: 'inherit' });
                execSync(`cp -a "${dashboardAssetPath}/dist/." "${outputDir}"`, { stdio: 'inherit' });
                return true;
              },
            },
          },
        }),
        // Runtime config: same-origin API. The dashboard gets per-run
        // observability deep-links (Langfuse, CloudWatch) from the API in each
        // run's `observability` object, so no observability URLs are injected here.
        s3deploy.Source.jsonData('config.json', {
          apiBaseUrl: '/api',
          region: this.region,
        }),
      ],
    });

    // --- Outputs ---
    new cdk.CfnOutput(this, 'DashboardUrl', {
      value: `https://${distribution.distributionDomainName}`,
      description: 'Dashboard URL (reachable only from the allowed IP by default)',
    });
  }
}
