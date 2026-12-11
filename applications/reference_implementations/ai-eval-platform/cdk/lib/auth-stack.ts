// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * AuthStack — identity for Phase 7 (authorization) evaluation.
 *
 * Creates: 1 Cognito User Pool with custom `role` and `desk` attributes,
 * 1 confidential app client (with secret, used to mint per-persona JWTs),
 * 6 demo users representing FSI personas (trader_eq, trader_fi, manager_eq,
 * manager_fi, analyst, cro), a generated demo password stored in Secrets
 * Manager, and a custom resource that sets each persona's password to it
 * (permanent) so USER_PASSWORD_AUTH works with no manual step.
 *
 * Why: Phase 7 obtains a real JWT for each persona and calls protected tools
 * so authorization is tested against live tokens (issuer, audience, claims),
 * not mocks. The `role`/`desk` claims are what Cedar policies evaluate.
 *
 * The demo password never appears in the CloudFormation template: it is a
 * Secrets Manager generated secret, and the password-setting Lambda reads it
 * at runtime. The runner reads the same secret (by ARN) to mint tokens, and
 * fetches the app client secret at runtime via DescribeUserPoolClient.
 *
 * Validate: CloudFormation stack `ai-eval-fsi-auth` → Cognito console shows the
 * user pool, app client, and 6 users (all with a permanent password set).
 */
import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';

export interface AuthStackProps extends cdk.StackProps {
  projectName: string;
}

export class AuthStack extends cdk.Stack {
  public readonly userPool: cognito.IUserPool;
  public readonly userPoolClient: cognito.IUserPoolClient;
  public readonly demoPasswordSecret: secretsmanager.ISecret;
  public readonly clientSecret: secretsmanager.ISecret;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);

    // --- Cognito User Pool ---
    const pool = new cognito.UserPool(this, 'EvalUserPool', {
      userPoolName: `${props.projectName}-users`,
      selfSignUpEnabled: false,
      signInAliases: { username: true },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      customAttributes: {
        role: new cognito.StringAttribute({ mutable: true }),
        desk: new cognito.StringAttribute({ mutable: true }),
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.userPool = pool;

    // --- App Client (confidential, for MCP Gateway JWT validation) ---
    const client = pool.addClient('EvalAppClient', {
      userPoolClientName: `${props.projectName}-client`,
      authFlows: {
        userPassword: true,
        userSrp: true,
      },
      generateSecret: true,
    });

    this.userPoolClient = client;

    // --- App client secret (mirrored into Secrets Manager) ---
    // The confidential client secret is used to compute the Cognito SECRET_HASH
    // when minting per-persona JWTs. Store it in Secrets Manager so consumers
    // (the runner) reference it by ARN with scoped GetSecretValue access — the
    // same pattern as every other secret — instead of calling DescribeUserPoolClient.
    const clientSecret = new secretsmanager.Secret(this, 'ClientSecret', {
      secretName: `${props.projectName}/cognito/client-secret`,
      description: `Cognito app client secret for the ${props.projectName} Phase 7 JWT minting`,
      secretStringValue: client.userPoolClientSecret,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.clientSecret = clientSecret;

    // --- Demo password (generated; stored in Secrets Manager) ---
    // requireEachIncludedType guarantees it satisfies the pool password policy
    // (upper + lower + digit + symbol). Excludes a few characters that can trip
    // up shell/JSON handling downstream. The runner reads this secret by ARN.
    const demoPasswordSecret = new secretsmanager.Secret(this, 'DemoPassword', {
      secretName: `${props.projectName}/cognito/demo-password`,
      description: `Shared demo password for the ${props.projectName} Phase 7 personas`,
      generateSecretString: {
        passwordLength: 20,
        requireEachIncludedType: true,
        excludeCharacters: '"\'\\`$/@',
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.demoPasswordSecret = demoPasswordSecret;

    // --- Demo Users (6 FSI personas) ---
    const personas = [
      { username: 'trader_eq', role: 'trader', desk: 'equities' },
      { username: 'trader_fi', role: 'trader', desk: 'fixed_income' },
      { username: 'manager_eq', role: 'manager', desk: 'equities' },
      { username: 'manager_fi', role: 'manager', desk: 'fixed_income' },
      { username: 'analyst', role: 'analyst', desk: 'all' },
      { username: 'cro', role: 'cro', desk: 'all' },
    ];

    const userResources: cognito.CfnUserPoolUser[] = [];
    for (const persona of personas) {
      userResources.push(
        new cognito.CfnUserPoolUser(this, `User-${persona.username}`, {
          userPoolId: pool.userPoolId,
          username: persona.username,
          messageAction: 'SUPPRESS',
          userAttributes: [
            { name: 'custom:role', value: persona.role },
            { name: 'custom:desk', value: persona.desk },
          ],
        }),
      );
    }

    // --- Set a permanent password on every persona (custom resource) ---
    // A small Lambda reads the generated password from Secrets Manager and calls
    // AdminSetUserPassword(Permanent=true) for each persona, so the personas can
    // authenticate via USER_PASSWORD_AUTH with no manual console step. The
    // password is never rendered into the template.
    const setPwFn = new lambda.Function(this, 'SetPasswordsFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      timeout: cdk.Duration.minutes(2),
      memorySize: 128,
      logRetention: logs.RetentionDays.ONE_WEEK,
      environment: {
        USER_POOL_ID: pool.userPoolId,
        USERNAMES: personas.map((p) => p.username).join(','),
        PASSWORD_SECRET_ARN: demoPasswordSecret.secretArn,
      },
      code: lambda.Code.fromInline(
        [
          'import json, os, boto3',
          'idp = boto3.client("cognito-idp")',
          'sm = boto3.client("secretsmanager")',
          '',
          'def handler(event, context):',
          '    if event.get("RequestType") == "Delete":',
          '        return {"PhysicalResourceId": "cognito-demo-passwords"}',
          '    pool = os.environ["USER_POOL_ID"]',
          '    usernames = [u for u in os.environ["USERNAMES"].split(",") if u]',
          '    password = sm.get_secret_value(SecretId=os.environ["PASSWORD_SECRET_ARN"])["SecretString"]',
          '    for username in usernames:',
          '        idp.admin_set_user_password(UserPoolId=pool, Username=username, Password=password, Permanent=True)',
          '    return {"PhysicalResourceId": "cognito-demo-passwords", "Data": {"count": len(usernames)}}',
        ].join('\n'),
      ),
    });
    setPwFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:AdminSetUserPassword'],
        resources: [pool.userPoolArn],
      }),
    );
    demoPasswordSecret.grantRead(setPwFn);

    const setPwProvider = new cr.Provider(this, 'SetPasswordsProvider', {
      onEventHandler: setPwFn,
      logRetention: logs.RetentionDays.ONE_WEEK,
    });

    const setPwResource = new cdk.CustomResource(this, 'SetPasswordsResource', {
      serviceToken: setPwProvider.serviceToken,
      properties: {
        // Re-run whenever the password secret version changes.
        SecretArn: demoPasswordSecret.secretArn,
        Trigger: Date.now().toString(),
      },
    });
    // Users must exist before their passwords can be set.
    for (const u of userResources) {
      setPwResource.node.addDependency(u);
    }

    // --- Outputs ---
    new cdk.CfnOutput(this, 'UserPoolId', {
      value: pool.userPoolId,
    });
    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: client.userPoolClientId,
    });
    new cdk.CfnOutput(this, 'DemoPasswordSecretArn', {
      value: demoPasswordSecret.secretArn,
      description: 'Secrets Manager ARN of the shared demo password (Phase 7 personas)',
    });
    new cdk.CfnOutput(this, 'ClientSecretArn', {
      value: clientSecret.secretArn,
      description: 'Secrets Manager ARN of the Cognito app client secret (Phase 7 JWT minting)',
    });
    new cdk.CfnOutput(this, 'CognitoDomain', {
      value: `https://cognito-idp.${cdk.Aws.REGION}.amazonaws.com/${pool.userPoolId}`,
      description: 'OIDC discovery URL base for MCP Gateway JWT validation',
    });
  }
}
