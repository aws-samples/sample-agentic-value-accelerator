#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import 'source-map-support/register';
import * as https from 'https';
import * as cdk from 'aws-cdk-lib';
import { NetworkStack } from '../lib/network-stack';
import { StorageStack } from '../lib/storage-stack';
import { AuthStack } from '../lib/auth-stack';
import { GuardrailStack } from '../lib/guardrail-stack';
import { ObservabilityStack } from '../lib/observability-stack';
import { ApiStack } from '../lib/api-stack';
import { WafStack } from '../lib/waf-stack';
import { DashboardStack } from '../lib/dashboard-stack';

/**
 * Resolve the CIDRs that WAF will allow to reach the dashboard + API.
 *
 * Priority:
 *   1. Explicit override:  cdk deploy -c allowedIp=203.0.113.10/32
 *      Accepts a comma-separated list so you can allow more than one location
 *      without hand-editing the IP set afterwards:
 *        -c allowedIp=203.0.113.10/32,198.51.100.7/32
 *      A bare address is treated as /32. Use 0.0.0.0/0 to make the dashboard
 *      public on purpose.
 *   2. Auto-detect the deployer's public IP at synth time (runs on your machine).
 *
 * Note: this list is the full desired state. Redeploying the WAF stack replaces
 * the IP set contents, so anything added out-of-band (for example with
 * `aws wafv2 update-ip-set`) is discarded on the next deploy — pass every CIDR
 * you want here instead.
 *
 * Fails closed: if detection fails and no override is given, deployment stops
 * rather than defaulting to a public endpoint.
 */
async function resolveAllowedCidrs(app: cdk.App): Promise<string[]> {
  const override = app.node.tryGetContext('allowedIp') as string | undefined;
  if (override) {
    const cidrs = override
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => (s.includes('/') ? s : `${s}/32`));
    if (cidrs.length === 0) {
      throw new Error('allowedIp was provided but empty after parsing.');
    }
    return cidrs;
  }
  try {
    const ip = await new Promise<string>((resolve, reject) => {
      https
        .get('https://checkip.amazonaws.com', (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => resolve(data.trim()));
        })
        .on('error', reject);
    });
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
      throw new Error(`unexpected response: "${ip}"`);
    }
    return [`${ip}/32`];
  } catch (err) {
    throw new Error(
      `Could not auto-detect your public IP (${(err as Error).message}). ` +
      `Re-run with an explicit CIDR, e.g. -c allowedIp=$(curl -s https://checkip.amazonaws.com)/32, ` +
      `or -c allowedIp=0.0.0.0/0 to make the dashboard public on purpose.`
    );
  }
}

/**
 * Resolve the IPv6 CIDRs that WAF will allow, from `-c allowedIpv6=2001:db8::/64`
 * (comma-separated for more than one). A bare address is treated as /128.
 *
 * Unlike IPv4 there is no auto-detection: checkip.amazonaws.com answers over IPv4,
 * and a machine's IPv6 prefix is frequently not the one its browser will egress
 * from. So this is opt-in, and empty by default.
 *
 * Empty is safe but has a sharp edge worth understanding. A WAFv2 IP set covers a
 * single address family, and CloudFront serves both, so an IPv6-capable client is
 * matched against the IPv6 rule alone. With no IPv6 rule it falls through to the
 * default BLOCK — the dashboard appears down even though the IPv4 entry is right.
 * If you reach the dashboard from a dual-stack network, pass your prefix here.
 */
function resolveAllowedIpv6Cidrs(app: cdk.App): string[] {
  const override = app.node.tryGetContext('allowedIpv6') as string | undefined;
  if (!override) return [];
  const cidrs = override
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.includes('/') ? s : `${s}/128`));
  if (cidrs.length === 0) {
    throw new Error('allowedIpv6 was provided but empty after parsing.');
  }
  for (const cidr of cidrs) {
    if (!cidr.includes(':')) {
      throw new Error(
        `allowedIpv6 entry "${cidr}" is not an IPv6 CIDR. Use -c allowedIp= for IPv4.`
      );
    }
  }
  return cidrs;
}

async function main() {
  const app = new cdk.App();

  // The region has to be concrete rather than environment-agnostic, because the
  // WAF lives in us-east-1 and is referenced cross-region: crossRegionReferences
  // needs both ends to know where they are at synth time.
  //
  // There is deliberately no literal fallback. A default would mean that running
  // this with no region configured deploys the whole platform somewhere the
  // reader did not choose -- where their Bedrock model access does not apply and
  // their guardrail does not exist -- and the first sign of it would be a
  // confusing AccessDenied much later. Failing here, before anything is created,
  // is the kinder outcome.
  const resolvedRegion =
    process.env.CDK_DEFAULT_REGION ||
    process.env.AWS_REGION ||
    process.env.AWS_DEFAULT_REGION;

  if (!resolvedRegion) {
    throw new Error(
      'No AWS region configured. Set one before deploying, e.g.\n' +
      '  AWS_REGION=us-west-2 npx cdk deploy --all\n' +
      'or configure a region on your AWS profile. The CloudFront WAF is always\n' +
      'created in us-east-1 regardless; this is the region for everything else.'
    );
  }

  const env = {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: resolvedRegion,
  };

  // Resource-name prefix for every stack and named resource in this app.
  //
  // Overridable so the same code can be deployed more than once in one account
  // without collisions: `-c projectName=...` or PROJECT=... Two names in this
  // app are in GLOBAL or account-wide namespaces rather than regional ones —
  // the CLOUDFRONT-scoped WAF WebACL/IP sets, and the gateway IAM role created
  // by scripts/setup-phase7.sh — so two deployments sharing a prefix will fight
  // over them even in different regions. Changing the prefix is what keeps a
  // test deployment from modifying an existing one.
  //
  // Note the DynamoDB table names in storage-stack.ts are NOT prefixed, so two
  // deployments in the SAME region still collide on those; use a different
  // region (or prefix those names too) for a parallel deployment.
  const projectName =
    (app.node.tryGetContext('projectName') as string | undefined) ||
    process.env.PROJECT ||
    'ai-eval-fsi';

  // AVA FSI SSO context. When present, this app is being deployed through the
  // AVA Control Plane pipeline and the two trust-establishing values below are
  // injected by `scripts/deploy.sh` after it reads them from env (which the AVA
  // CodeBuild job populates from the control plane's shared Secrets Manager
  // secret). Both are safe to be absent — the stacks fall through to standalone
  // mode (SPA-only CF function, no API authorizer).
  const avaFsiAppSigningSecret =
    (app.node.tryGetContext('avaFsiAppSigningSecret') as string | undefined) ||
    process.env.AVA_FSI_APP_SIGNING_SECRET ||
    '';
  const avaUiLoginUrl =
    (app.node.tryGetContext('avaUiLoginUrl') as string | undefined) ||
    process.env.AVA_UI_LOGIN_URL ||
    '';
  const avaAuthEnabled = avaFsiAppSigningSecret.length > 0;

  // WAF posture:
  //   - Standalone deploy: keep the IP-detection + explicit-CIDR path. The IP
  //     allowlist IS the gate.
  //   - AVA-integrated deploy: AVA SSO is the user gate, so widen the WAF to
  //     allow the public internet. CloudFront still terminates TLS, the SPA is
  //     still private (requires a valid handoff token at the edge), and the
  //     API still requires both the origin-verify header AND the Lambda
  //     authorizer. CodeBuild cannot reasonably predict the operator's egress
  //     IP, so the IP gate is dropped once AVA SSO is in play.
  //
  // WAFv2 quirk: a single-prefix "whole internet" CIDR is rejected by the API
  // with "The parameter contains formatting that is not valid" — 0.0.0.0/0 and
  // ::/0 are both invalid as IPSet entries, even though every other AWS
  // service accepts them. Split each into two half-space prefixes, which is
  // the documented workaround and together cover the full address range.
  const allowedCidrs = avaAuthEnabled
    ? ['0.0.0.0/1', '128.0.0.0/1']
    : await resolveAllowedCidrs(app);
  const allowedIpv6Cidrs = avaAuthEnabled
    ? ['::/1', '8000::/1']
    : resolveAllowedIpv6Cidrs(app);
  if (avaAuthEnabled) {
    console.log('[waf] AVA SSO active — IP allowlist widened to 0.0.0.0/0 + ::/0 (AVA SSO is the gate).');
  } else if (allowedIpv6Cidrs.length === 0) {
    console.warn(
      '[waf] No IPv6 CIDRs supplied, so the allowlist is IPv4-only. If you browse\n' +
      '      the dashboard from a dual-stack network your requests may arrive over\n' +
      '      IPv6 and be blocked. Re-run with -c allowedIpv6=<your-prefix>/64 if the\n' +
      '      dashboard returns 403 while your IPv4 address is allowed.'
    );
  }

  // --- Stack 1: Networking ---
  const networkStack = new NetworkStack(app, `${projectName}-network`, { env, projectName });

  // --- WAF WebACL (must be in us-east-1 for CloudFront; referenced cross-region) ---
  // Gates the dashboard only. It deliberately does not depend on the network
  // stack: the allowlist is the CIDRs the reader passes, and nothing inside the
  // VPC needs to reach a WAF-gated endpoint.
  const wafStack = new WafStack(app, `${projectName}-waf`, {
    env: { account: env.account, region: 'us-east-1' },
    crossRegionReferences: true,
    projectName,
    allowedCidrs,
    allowedIpv6Cidrs,
  });

  // --- Stack 2: Storage (DynamoDB + S3) ---
  const storageStack = new StorageStack(app, `${projectName}-storage`, { env, projectName });

  // --- Stack 3: Auth (Cognito) ---
  const authStack = new AuthStack(app, `${projectName}-auth`, { env, projectName });

  // --- Stack 4: Bedrock Guardrail ---
  new GuardrailStack(app, `${projectName}-guardrail`, { env, projectName });

  // --- Stack 5: Observability (Langfuse on ECS) ---
  const observabilityStack = new ObservabilityStack(app, `${projectName}-observability`, {
    env,
    projectName,
    vpc: networkStack.vpc,
  });
  observabilityStack.addDependency(networkStack);

  // --- Stack 6: API (Lambda + API Gateway) ---
  const apiStack = new ApiStack(app, `${projectName}-api`, {
    env,
    projectName,
    evalTable: storageStack.evalResultsTable,
    datasetsTable: storageStack.datasetsTable,
    agentRegistryTable: storageStack.agentRegistryTable,
    pipelineSessionsTable: storageStack.pipelineSessionsTable,
    datasetsBucket: storageStack.datasetsBucket,
    userPool: authStack.userPool,
    langfuseUrl: observabilityStack.langfuseUrl,
    langfuseProjectId: observabilityStack.langfuseProjectId,
    langfuseSecret: observabilityStack.langfuseInitSecret,
    avaFsiAppSigningSecret,
  });
  apiStack.addDependency(storageStack);
  apiStack.addDependency(authStack);
  apiStack.addDependency(observabilityStack);

  // --- Stack 7: Dashboard (S3 + CloudFront + WAF; serves SPA and /api same-origin) ---
  const dashboardStack = new DashboardStack(app, `${projectName}-dashboard`, {
    env,
    crossRegionReferences: true,
    projectName,
    httpApi: apiStack.httpApi,
    langfuseUrl: observabilityStack.langfuseUrl,
    webAclArn: wafStack.webAclArn,
    avaFsiAppSigningSecret,
    avaUiLoginUrl,
  });
  dashboardStack.addDependency(apiStack);
  dashboardStack.addDependency(observabilityStack);
  dashboardStack.addDependency(wafStack);

  app.synth();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
