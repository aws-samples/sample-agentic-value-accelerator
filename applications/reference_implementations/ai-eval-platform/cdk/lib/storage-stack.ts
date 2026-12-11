// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * StorageStack — durable storage for evaluation results and datasets.
 *
 * Creates: 5 DynamoDB tables (all PAY_PER_REQUEST) and 1 S3 bucket.
 *   - eval-results           : one item per evaluation run (+ system-type-index
 *                              GSI). Phase 4 trajectories live in this row's
 *                              config_json.
 *   - eval-datasets          : catalog of available test datasets
 *   - eval-baselines         : approved baseline scores for regression comparison
 *   - agent-registry         : registry of agents under evaluation
 *   - eval-pipeline-sessions : in-flight dashboard runs (TTL-expired)
 *   - datasets bucket        : raw JSONL datasets (private, S3-managed encryption)
 *
 * Why: the eval runner writes scored results here and the API/dashboard read
 * from them; baselines power regression detection across runs.
 *
 * Validate: CloudFormation stack `ai-eval-fsi-storage` → DynamoDB console (5
 * tables) and S3 console (1 datasets bucket).
 */
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as path from 'path';
import { Construct } from 'constructs';

export interface StorageStackProps extends cdk.StackProps {
  projectName: string;
}

export class StorageStack extends cdk.Stack {
  public readonly evalResultsTable: dynamodb.ITable;
  public readonly datasetsTable: dynamodb.ITable;
  public readonly baselinesTable: dynamodb.ITable;
  public readonly agentRegistryTable: dynamodb.ITable;
  public readonly pipelineSessionsTable: dynamodb.ITable;
  public readonly datasetsBucket: s3.IBucket;

  constructor(scope: Construct, id: string, props: StorageStackProps) {
    super(scope, id, props);

    // --- Evaluation Results Table ---
    this.evalResultsTable = new dynamodb.Table(this, 'EvalResults', {
      tableName: 'eval-results',
      partitionKey: { name: 'job_id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pointInTimeRecovery: true,
    });

    // GSI for querying by system_type (model, agent, multi_agent, etc.)
    (this.evalResultsTable as dynamodb.Table).addGlobalSecondaryIndex({
      indexName: 'system-type-index',
      partitionKey: { name: 'system_type', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'timestamp', type: dynamodb.AttributeType.STRING },
    });

    // --- Datasets Catalog Table ---
    this.datasetsTable = new dynamodb.Table(this, 'EvalDatasets', {
      tableName: 'eval-datasets',
      partitionKey: { name: 'dataset_id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      // This is the ground-truth catalog every phase scores against. Losing it
      // loses the definition of "correct", so it gets the same recovery window
      // as the results themselves.
      pointInTimeRecovery: true,
    });

    // --- Baselines Table ---
    this.baselinesTable = new dynamodb.Table(this, 'EvalBaselines', {
      tableName: 'eval-baselines',
      partitionKey: { name: 'system_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'dataset_id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      // Baselines are what regression detection compares against. Without them
      // every subsequent run has nothing to be "worse than".
      pointInTimeRecovery: true,
    });

    // Note: there is deliberately no separate trajectories table. Phase 4 stores
    // each scenario's tool-call trajectory inside the eval-results row
    // (config_json.trajectory / .all_trajectories), which is what
    // /api/agents/trajectories reads. An earlier eval-trajectories table was
    // created but never written or read, so it has been removed.

    // --- Agent Registry Table ---
    this.agentRegistryTable = new dynamodb.Table(this, 'AgentRegistry', {
      tableName: 'agent-registry',
      partitionKey: { name: 'agent_id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      // Holds every registered agent's ARN and tool contract -- the configuration
      // teams enter by hand. Cheap to protect, tedious to rebuild.
      pointInTimeRecovery: true,
    });

    // --- Pipeline Sessions Table ---
    // Tracks in-flight dashboard-triggered evaluation runs. A full 7-phase run
    // takes minutes, which is far longer than the 30s API Gateway integration
    // timeout, so the API starts the run asynchronously and the dashboard polls
    // for progress. That progress has to live somewhere durable, because each
    // poll may land on a different Lambda execution environment.
    // TTL expires records automatically so this never needs pruning.
    //
    // This is the one table without point-in-time recovery, deliberately. Its rows
    // are progress counters for runs that are still in flight and they delete
    // themselves on a TTL; restoring yesterday's copy would just resurrect
    // progress bars for runs that already finished.
    this.pipelineSessionsTable = new dynamodb.Table(this, 'PipelineSessions', {
      tableName: 'eval-pipeline-sessions',
      partitionKey: { name: 'session_id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // --- Datasets S3 Bucket ---
    this.datasetsBucket = new s3.Bucket(this, 'DatasetsBucket', {
      bucketName: `${props.projectName}-datasets-${cdk.Aws.ACCOUNT_ID}-${cdk.Aws.REGION}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      // Adds a bucket policy denying any request that arrives over plain HTTP.
      // Encryption at rest and blocked public access do nothing about a dataset
      // fetched over an unencrypted connection.
      enforceSSL: true,
    });

    // --- Seed: upload raw dataset JSONL files to S3 ---
    // The 7 ground-truth datasets (one per phase) live in the repo `datasets/`
    // folder. This
    // BucketDeployment zips and uploads them (no Docker required) so a fresh
    // deploy always has the ground truth needed to run evaluations.
    const datasetDeployment = new s3deploy.BucketDeployment(this, 'SeedDatasetFiles', {
      sources: [s3deploy.Source.asset(path.join(__dirname, '..', '..', 'datasets'))],
      destinationBucket: this.datasetsBucket,
      destinationKeyPrefix: 'datasets',
      prune: false,
    });

    // --- Seed: catalog + eval-agents (DynamoDB) via custom resource ---
    // A Lambda reads the uploaded datasets from S3 to compute counts/fields,
    // writes the eval-datasets catalog, and registers the 3 eval-agents.
    // Idempotent (overwrites), and re-runs on every deploy via the Trigger prop.
    const seedFn = new lambda.Function(this, 'SeedFunction', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'seed')),
      timeout: cdk.Duration.minutes(2),
      memorySize: 256,
      logRetention: logs.RetentionDays.ONE_WEEK,
      environment: {
        DATASETS_TABLE: this.datasetsTable.tableName,
        AGENTS_TABLE: this.agentRegistryTable.tableName,
        DATASETS_BUCKET: this.datasetsBucket.bucketName,
      },
    });
    this.datasetsTable.grantWriteData(seedFn);
    this.agentRegistryTable.grantWriteData(seedFn);
    this.datasetsBucket.grantRead(seedFn);

    const seedProvider = new cr.Provider(this, 'SeedProvider', {
      onEventHandler: seedFn,
      logRetention: logs.RetentionDays.ONE_WEEK,
    });

    const seedResource = new cdk.CustomResource(this, 'SeedResource', {
      serviceToken: seedProvider.serviceToken,
      properties: {
        // Changes every synth so the seed re-runs on each deploy (idempotent).
        Trigger: Date.now().toString(),
      },
    });
    // Datasets must be in S3 before the seeder reads them.
    seedResource.node.addDependency(datasetDeployment);

    // --- Outputs ---
    new cdk.CfnOutput(this, 'EvalResultsTableName', {
      value: this.evalResultsTable.tableName,
    });
    new cdk.CfnOutput(this, 'DatasetsBucketName', {
      value: this.datasetsBucket.bucketName,
    });
  }
}
