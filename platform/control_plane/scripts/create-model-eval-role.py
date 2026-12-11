"""Create the least-privilege S3 bucket + IAM service role for Bedrock model evaluation.

See docs/ava-govern-model-evaluation-setup.md for the rationale behind every grant and
every omission, the SSE-KMS upgrade path, and teardown.

Authoritative sources (read 2026-11-02, not recalled):
  model-eval-service-roles.html   trust policy, S3 action list, Bedrock action list
  judge-service-roles.html        S3 actions for judge-model (LLM-as-a-judge) jobs
  model-evaluation-security-cors.html
      "CORS permissions are only required on the Amazon S3 output bucket for
       human-based model evaluation jobs created using the Amazon Bedrock console...
       Automated model evaluation jobs do not require CORS configuration."
      -> AVA runs AUTOMATIC jobs, so NO CORS is configured. The help-panel pages that
         say CORS is required are the human-based selectors.

IDEMPOTENT: every create is guarded by a read, so re-running is safe. The security
controls are re-applied unconditionally, so a re-run REPAIRS drift rather than skipping it.
VERIFIES: every resource is read back after creation; nothing is reported created on the
strength of an API call not raising. Exits non-zero if any control fails to read back.
"""
import hashlib
import json
import os
import sys

import boto3
from botocore.exceptions import ClientError

# PINNED, and deliberately NOT read from AWS_REGION. This host exports
# AWS_REGION=us-west-2, which is not a governed tier; the trust policy embeds the region
# in `aws:SourceArn`, so an ambient region would silently build a role that refuses every
# job. Override with MODEL_EVAL_REGION when you genuinely mean a different region, and
# note that the bucket, the role's SourceArn and the evaluation job must all agree.
REGION = os.environ.get("MODEL_EVAL_REGION", "us-east-1")

#: Regions a `us.` cross-region inference profile may route a request to. MEASURED, not
#: assumed: get_inference_profile on us.anthropic.claude-sonnet-5 and
#: us.amazon.nova-pro-v1:0 both return models in exactly these three. Re-measure before
#: adding a profile family (`eu.`, `apac.`) -- their routing sets differ.
PROFILE_ROUTING_REGIONS = ("us-east-1", "us-east-2", "us-west-2")
ROLE_NAME = "AVAGovernModelEvalRole"
S3_POLICY = "AVAGovernModelEvalS3"
BEDROCK_POLICY = "AVAGovernModelEvalBedrockInvoke"
OUTPUT_PREFIX = "evaluation-output"
DATASET_PREFIX = "evaluation-datasets"

sts = boto3.client("sts", region_name=REGION)
s3 = boto3.client("s3", region_name=REGION)
iam = boto3.client("iam", region_name=REGION)

acct = sts.get_caller_identity()["Account"]
# Truncated hash, NOT the account id. A 12-digit account id inside a resource name is
# invisible to this repo's secret scanner (its pattern cannot see an id embedded in a
# longer token), so the name would leak into every doc and commit that quotes it.
suffix = hashlib.sha256(acct.encode()).hexdigest()[:10]
BUCKET = f"ava-govern-model-eval-{suffix}"

TAGS = [
    {"Key": "Project", "Value": "AVA-Govern"},
    {"Key": "Component", "Value": "model-evaluation"},
    {"Key": "ManagedBy", "Value": "ava-govern"},
    {"Key": "CostCenter", "Value": "ava-govern-model-eval"},
]

print(f"region  : {REGION}")
print(f"bucket  : {BUCKET}   (account hashed, not embedded)")
print(f"role    : {ROLE_NAME}")
print()

# --------------------------------- S3 bucket ---------------------------------
created_bucket = False
try:
    s3.head_bucket(Bucket=BUCKET)
    print(f"[skip]   bucket already exists: {BUCKET}")
except ClientError as e:
    if e.response["Error"]["Code"] not in ("404", "NoSuchBucket", "403"):
        raise
    # us-east-1 must NOT send a LocationConstraint; every other region must.
    kw = {"Bucket": BUCKET}
    if REGION != "us-east-1":
        kw["CreateBucketConfiguration"] = {"LocationConstraint": REGION}
    s3.create_bucket(**kw)
    created_bucket = True
    print(f"[create] bucket {BUCKET}")

# Block ALL public access. Applied unconditionally: it is the control most worth being
# idempotent about, and an existing bucket may predate it.
s3.put_public_access_block(
    Bucket=BUCKET,
    PublicAccessBlockConfiguration={
        "BlockPublicAcls": True,
        "IgnorePublicAcls": True,
        "BlockPublicPolicy": True,
        "RestrictPublicBuckets": True,
    },
)
# SSE-S3 (AES256) rather than SSE-KMS, deliberately. AWS's own service-role doc states
# that a KMS-encrypted bucket requires ADDITIONAL IAM actions on the role plus key-policy
# elements; SSE-S3 is encryption at rest with no extra grant surface. The KMS upgrade path
# is in docs/ava-govern-model-evaluation-setup.md.
s3.put_bucket_encryption(
    Bucket=BUCKET,
    ServerSideEncryptionConfiguration={
        "Rules": [{
            "ApplyServerSideEncryptionByDefault": {"SSEAlgorithm": "AES256"},
            "BucketKeyEnabled": True,
        }]
    },
)
s3.put_bucket_versioning(Bucket=BUCKET, VersioningConfiguration={"Status": "Enabled"})
s3.put_bucket_tagging(Bucket=BUCKET, Tagging={"TagSet": TAGS})
print("[apply]  public access blocked, SSE-S3 + bucket keys, versioning, tags")

# --------------------------------- IAM role ---------------------------------
# Confused-deputy protection. The doc calls the Condition block "(Recommended)"; it is
# applied here because without it ANY Bedrock job in ANY account could, in principle,
# induce Bedrock to assume this role.
trust = {
    "Version": "2012-10-17",
    "Statement": [{
        "Sid": "AllowBedrockToAssumeRoleForEvaluationJobsOnly",
        "Effect": "Allow",
        "Principal": {"Service": "bedrock.amazonaws.com"},
        "Action": "sts:AssumeRole",
        "Condition": {
            "StringEquals": {"aws:SourceAccount": acct},
            "ArnEquals": {"aws:SourceArn": f"arn:aws:bedrock:{REGION}:{acct}:evaluation-job/*"},
        },
    }],
}

created_role = False
try:
    iam.get_role(RoleName=ROLE_NAME)
    iam.update_assume_role_policy(RoleName=ROLE_NAME, PolicyDocument=json.dumps(trust))
    print(f"[skip]   role exists: {ROLE_NAME} (trust policy refreshed)")
except iam.exceptions.NoSuchEntityException:
    iam.create_role(
        RoleName=ROLE_NAME,
        AssumeRolePolicyDocument=json.dumps(trust),
        Description=(
            "AVA Govern service role for Bedrock automatic model evaluation jobs. "
            "Least privilege: scoped to one bucket prefix pair and to InvokeModel only. "
            "Assumable only by bedrock.amazonaws.com for evaluation-job ARNs in this account."
        ),
        MaxSessionDuration=3600,
        Tags=TAGS,
    )
    created_role = True
    print(f"[create] role {ROLE_NAME}")

# S3 policy. NARROWER THAN AWS'S SAMPLE, and deliberately: their example puts the bare
# bucket ARN in the Resource list for s3:GetObject/PutObject, which does not actually
# match any object. Object actions need `bucket/*`; bucket-level actions need `bucket`.
# Scoped further to the two prefixes this feature uses, and the dataset prefix is
# read-only so the role cannot write to its own input.
s3_doc = {
    "Version": "2012-10-17",
    "Statement": [
        {
            "Sid": "BucketLevelReads",
            "Effect": "Allow",
            "Action": ["s3:ListBucket", "s3:GetBucketLocation", "s3:ListBucketMultipartUploads"],
            "Resource": f"arn:aws:s3:::{BUCKET}",
            "Condition": {"StringLike": {"s3:prefix": [f"{OUTPUT_PREFIX}/*", f"{DATASET_PREFIX}/*"]}},
        },
        {
            "Sid": "ReadPromptDatasets",
            "Effect": "Allow",
            "Action": ["s3:GetObject"],
            "Resource": f"arn:aws:s3:::{BUCKET}/{DATASET_PREFIX}/*",
        },
        {
            "Sid": "WriteEvaluationOutput",
            "Effect": "Allow",
            "Action": ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload"],
            "Resource": f"arn:aws:s3:::{BUCKET}/{OUTPUT_PREFIX}/*",
        },
    ],
}

# Bedrock policy. AWS's sample Bedrock statement grants ten actions across eight resource
# classes; this grants THREE across two, because that is what an automatic job on
# foundation models or application inference profiles actually calls. Omitted on purpose,
# each with a reason:
#   sagemaker:InvokeEndpoint        no SageMaker endpoint is ever evaluated here
#   CreateModelInvocationJob/Stop   batch inference, not evaluation
#   GetProvisionedModelThroughput   no provisioned throughput in this account
#   GetImportedModel                no imported models
#   GetPromptRouter                 routers are not an evaluation target
#   marketplace/model-endpoint      no marketplace endpoints
# The human-based job policies (sagemaker:*HumanLoop, the second SageMaker service role)
# are omitted entirely: this role is for AUTOMATIC jobs only, and those need "Resource": "*".
bedrock_doc = {
    "Version": "2012-10-17",
    "Statement": [
        {
            "Sid": "InvokeEvaluatedAndJudgeModels",
            "Effect": "Allow",
            "Action": [
                "bedrock:InvokeModel",
                "bedrock:InvokeModelWithResponseStream",
            ],
            # CROSS-REGION INFERENCE NEEDS CROSS-REGION FOUNDATION-MODEL ACCESS, and
            # pinning one region is why the first 8 evaluation jobs were rejected with
            # "The provided role ... does not have permission to call the model:
            # us.anthropic.claude-sonnet-5".
            #
            # A `us.` profile is not a model, it is a router. Measured via
            # get_inference_profile on us.anthropic.claude-sonnet-5 and
            # us.amazon.nova-pro-v1:0: both route to us-east-1, us-east-2 AND us-west-2.
            # Invoking through the profile therefore requires InvokeModel on the
            # underlying foundation model in every region it may route to -- permission
            # on the profile alone is not enough.
            #
            # The three regions are ENUMERATED rather than wildcarded to `*`, so adding a
            # profile that routes somewhere new fails loudly instead of silently
            # acquiring reach. Note foundation-model ARNs carry no account component.
            "Resource": [
                f"arn:aws:bedrock:{r}::foundation-model/*" for r in PROFILE_ROUTING_REGIONS
            ] + [
                f"arn:aws:bedrock:{REGION}:{acct}:inference-profile/*",
                f"arn:aws:bedrock:{REGION}:{acct}:application-inference-profile/*",
            ],
        },
        {
            "Sid": "ResolveInferenceProfiles",
            "Effect": "Allow",
            "Action": ["bedrock:GetInferenceProfile"],
            "Resource": [
                f"arn:aws:bedrock:{REGION}:{acct}:inference-profile/*",
                f"arn:aws:bedrock:{REGION}:{acct}:application-inference-profile/*",
            ],
        },
    ],
}

for name, doc in ((S3_POLICY, s3_doc), (BEDROCK_POLICY, bedrock_doc)):
    iam.put_role_policy(RoleName=ROLE_NAME, PolicyName=name, PolicyDocument=json.dumps(doc))
    print(f"[apply]  inline policy {name}")

# ------------------------- READ BACK AND VERIFY -------------------------
# Nothing above is believed on the strength of an API call not raising.
print("\n=== verification (read back from AWS) ===")
ok = True

pab = s3.get_public_access_block(Bucket=BUCKET)["PublicAccessBlockConfiguration"]
print(f"  public access blocked : {all(pab.values())}  {pab}")
ok &= all(pab.values())

enc = s3.get_bucket_encryption(Bucket=BUCKET)["ServerSideEncryptionConfiguration"]["Rules"][0]
alg = enc["ApplyServerSideEncryptionByDefault"]["SSEAlgorithm"]
print(f"  default encryption    : {alg}")
ok &= alg in ("AES256", "aws:kms")   # a deliberate KMS upgrade must not fail the gate

ver = s3.get_bucket_versioning(Bucket=BUCKET).get("Status")
print(f"  versioning            : {ver}")
ok &= ver == "Enabled"

try:
    s3.get_bucket_cors(Bucket=BUCKET)
    print("  CORS                  : PRESENT (unexpected - automatic jobs need none)")
except ClientError:
    print("  CORS                  : none, correct for automatic jobs")

role = iam.get_role(RoleName=ROLE_NAME)["Role"]
st = role["AssumeRolePolicyDocument"]["Statement"][0]
cond = st.get("Condition", {})
has_acct = cond.get("StringEquals", {}).get("aws:SourceAccount") == acct
has_arn = "evaluation-job/" in str(cond.get("ArnEquals", {}).get("aws:SourceArn", ""))
print(f"  trust principal       : {st['Principal']['Service']}")
print(f"  SourceAccount pinned  : {has_acct}")
print(f"  SourceArn pinned      : {has_arn}")
ok &= st["Principal"]["Service"] == "bedrock.amazonaws.com" and has_acct and has_arn

pols = sorted(iam.list_role_policies(RoleName=ROLE_NAME)["PolicyNames"])
print(f"  inline policies       : {pols}")
ok &= set(pols) == {S3_POLICY, BEDROCK_POLICY}

# Count granted actions, so "least privilege" is a measurement and not an adjective.
# This counts policy ENTRIES, not distinct actions: s3:GetObject appears twice because it
# is granted on two different prefixes, which is the point.
total_actions = 0
wildcard_resources = 0
for p in pols:
    d = iam.get_role_policy(RoleName=ROLE_NAME, PolicyName=p)["PolicyDocument"]
    for stmt in d["Statement"]:
        a = stmt["Action"]
        total_actions += len(a) if isinstance(a, list) else 1
        # A BARE "*" only. `foundation-model/*` is a scoped wildcard and is fine; a
        # Resource of "*" is the thing this gate exists to catch, so do NOT test for a
        # `*` character anywhere in the string.
        r = stmt["Resource"]
        wildcard_resources += sum(1 for x in ([r] if isinstance(r, str) else r) if x == "*")
print(f"  granted actions       : {total_actions} (AWS sample for the same job: 16)")
print(f"  wildcard resources    : {wildcard_resources}")
ok &= wildcard_resources == 0

print()
print(f"bucket created this run : {created_bucket}")
print(f"role created this run   : {created_role}")
print(f"OUTPUT  s3://{BUCKET}/{OUTPUT_PREFIX}/")
print(f"DATASET s3://{BUCKET}/{DATASET_PREFIX}/")
print(f"ROLE    {role['Arn'].replace(acct, '<ACCT>')}")
print()
print("VERIFIED" if ok else "VERIFICATION FAILED - see above")
sys.exit(0 if ok else 1)
