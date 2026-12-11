// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * WafStack — IP allowlist WebACL for the dashboard's CloudFront distribution.
 *
 * IMPORTANT: A CLOUDFRONT-scoped WAF WebACL MUST live in us-east-1, regardless
 * of the region the rest of the platform is deployed to. This stack is therefore
 * pinned to us-east-1 and its WebACL ARN is consumed by the dashboard stack via
 * a cross-region reference. That is what lets the platform deploy to any region
 * while keeping the dashboard private by default.
 *
 * Default action is BLOCK; only the allowed CIDR (the deployer's IP by default)
 * is permitted. Widen the CIDR (or pass 0.0.0.0/0) to make the dashboard public.
 *
 * IPv4 and IPv6 are separate allowlists because a WAFv2 IP set holds one address
 * family only. CloudFront answers on both families, so a client with working IPv6
 * can arrive over IPv6 and be judged against the IPv6 set alone — an IPv4-only
 * allowlist blocks it. Supply `allowedIpv6Cidrs` whenever the dashboard is
 * reached from an IPv6-capable network, or that client is locked out.
 */
import * as cdk from 'aws-cdk-lib';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';

export interface WafStackProps extends cdk.StackProps {
  projectName: string;
  /** CIDR allowed to reach the dashboard + API (resolved in bin/app.ts). */
  /** Full desired contents of the allow-list. Redeploy replaces the IP set. */
  allowedCidrs: string[];
  /**
   * IPv6 CIDRs allowed to reach the dashboard + API. Same replace-on-deploy
   * semantics as `allowedCidrs`. Leave empty to allow IPv4 only, in which case
   * no IPv6 set or rule is created at all.
   */
  allowedIpv6Cidrs?: string[];
}

export class WafStack extends cdk.Stack {
  public readonly webAclArn: string;

  constructor(scope: Construct, id: string, props: WafStackProps) {
    super(scope, id, props);

    const { projectName, allowedCidrs, allowedIpv6Cidrs = [] } = props;

    const ipSet = new wafv2.CfnIPSet(this, 'AllowedIpSet', {
      name: `${projectName}-allowed-ips`,
      scope: 'CLOUDFRONT',
      ipAddressVersion: 'IPV4',
      addresses: allowedCidrs,
      description: 'IPs allowed to reach the eval dashboard + API. Widen to go public.',
    });

    // Named "-ipv6", not "-v6". An unmanaged `${projectName}-allowed-ips-v6` set
    // may already exist in accounts provisioned before this was codified, and
    // WAFv2 IP set names are unique per scope — reusing the name would fail the
    // deploy with WAFDuplicateItemException. Deploy this, then delete the old set
    // once nothing references it.
    const ipSetV6 =
      allowedIpv6Cidrs.length > 0
        ? new wafv2.CfnIPSet(this, 'AllowedIpSetV6', {
            name: `${projectName}-allowed-ips-ipv6`,
            scope: 'CLOUDFRONT',
            ipAddressVersion: 'IPV6',
            addresses: allowedIpv6Cidrs,
            description: 'IPv6 allowlist for the eval dashboard + API.',
          })
        : undefined;

    const allowRules: wafv2.CfnWebACL.RuleProperty[] = [
      {
        name: 'AllowListedIps',
        priority: 0,
        action: { allow: {} },
        statement: { ipSetReferenceStatement: { arn: ipSet.attrArn } },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: `${projectName}-allow-listed-ips`,
          sampledRequestsEnabled: true,
        },
      },
    ];

    if (ipSetV6) {
      allowRules.push({
        name: 'AllowListedIpsV6',
        priority: 1,
        action: { allow: {} },
        statement: { ipSetReferenceStatement: { arn: ipSetV6.attrArn } },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: `${projectName}-allow-listed-ips-v6`,
          sampledRequestsEnabled: true,
        },
      });
    }

    const webAcl = new wafv2.CfnWebACL(this, 'DashboardWebAcl', {
      name: `${projectName}-dashboard-acl`,
      scope: 'CLOUDFRONT',
      defaultAction: { block: {} }, // deny everything not on the allowlist
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: `${projectName}-dashboard-acl`,
        sampledRequestsEnabled: true,
      },
      rules: allowRules,
    });

    this.webAclArn = webAcl.attrArn;

    new cdk.CfnOutput(this, 'WebAclArn', {
      value: this.webAclArn,
      description: 'CLOUDFRONT WAF WebACL ARN (us-east-1) attached to the dashboard distribution',
    });
  }
}
