# Bedrock model evaluation: the bucket and the least-privilege service role

How to stand up the two AWS resources a Bedrock **automatic** model evaluation job needs,
why the policies are narrower than AWS's own sample, and how to verify you got it right.

Companion to [`ava-govern-iam-permissions.md`](./ava-govern-iam-permissions.md), which
covers the Govern read role. This covers only the evaluation **service role** that Bedrock
assumes on your behalf.

Created and verified in the reference account on 2026-11-02 by
`scripts/create-model-eval-role.py`.

---

## What gets created

| Resource | Name | Purpose |
|---|---|---|
| S3 bucket | `ava-govern-model-eval-<hash>` | prompt datasets in, evaluation results out |
| IAM role | `AVAGovernModelEvalRole` | assumed by `bedrock.amazonaws.com` for evaluation jobs |
| Inline policy | `AVAGovernModelEvalS3` | 6 distinct actions, scoped to two prefixes |
| Inline policy | `AVAGovernModelEvalBedrockInvoke` | 3 distinct actions, no bare-wildcard resources |

Two prefixes, and the role's permissions differ between them:

```
s3://ava-govern-model-eval-<hash>/evaluation-datasets/   read only
s3://ava-govern-model-eval-<hash>/evaluation-output/     read + write
```

### Why the bucket name is a hash and not the account id

Most AWS examples suffix a bucket with the account id to make it globally unique. **Do not
do that here.** This repo's secret scanner matches a bare 12-digit run, and it **cannot
see an account id embedded inside a longer token** like
`ava-govern-model-eval-123456789012`. The name would then be copied into docs, Terraform,
commit messages and screenshots, each time passing a clean scan. The script uses
`sha256(account_id)[:10]` instead: still deterministic, still globally unique, and safe to
paste anywhere.

---

## Run it

```bash
cd platform/control_plane
backend/venv312/Scripts/python.exe scripts/create-model-eval-role.py
```

No region on the command line, deliberately. Two things about the invocation:

- **The region is pinned in the script and `AWS_REGION` is ignored.** This host exports
  `AWS_REGION=us-west-2`, which is not a governed tier, and the trust policy embeds the
  region in `aws:SourceArn` — so a role built from an ambient region would silently refuse
  every job. The script therefore defaults to `us-east-1` regardless of the environment.
  To target a different region, set `MODEL_EVAL_REGION`, and note that the bucket, the
  role's `SourceArn` and the evaluation job must all agree.
- **The script is idempotent.** Every create is guarded by a read, and the security
  controls (public-access block, encryption, versioning, both policies, the trust policy)
  are re-applied unconditionally — so re-running repairs drift on a bucket that predates
  them rather than failing. A verified re-run prints
  `bucket created this run : False` / `role created this run : False`.

It prints a verification block read back **from AWS**, not from the request it just sent,
and exits non-zero if any control does not read back as expected. A green `VERIFIED` is
the only evidence the run succeeded; an API call that did not raise is not.

---

## Point AVA at it — the step this document was missing

**Creating the resources does not make the product able to use them.** Added 2026-11-11
after exactly that gap was measured: the role, the bucket and the probe dataset had existed
since 2026-11-02 and **six `ava-probe-*` evaluation jobs had completed** against them, yet
`POST /govern/evals/jobs?apply=true` still refused with *"No dataset given and
`GOVERN_EVAL_PROBE_DATASET_S3_URI` is unset, so there is nothing to evaluate against"*. A
script could do what the product could not, for nine days, because this document stopped at
`VERIFIED` and never named the four settings.

`backend/src/core/config.py` defaults all of these to `""` **on purpose** — with no role and
no dataset the submit endpoint refuses rather than guessing, because the thing it would be
guessing about costs money. Empty is the right default for a fresh deployment and the wrong
state for a machine where the resources exist.

| Setting | Value | Notes |
|---|---|---|
| `GOVERN_EVAL_ROLE_ARN` | `arn:aws:iam::<your-account-id>:role/AVAGovernModelEvalRole` | **Unset means submission is refused outright.** Embeds the account id — see the warning below. |
| `GOVERN_EVAL_PROBE_DATASET_S3_URI` | `s3://ava-govern-model-eval-<hash>/evaluation-datasets/<dataset>.jsonl` | Build it with `scripts/build-eval-probe-dataset.py`. Point at the **object**, not the prefix. |
| `GOVERN_EVAL_OUTPUT_S3_URI` | `s3://ava-govern-model-eval-<hash>/evaluation-output/` | Trailing slash; the role can write only under this prefix. |
| `GOVERN_EVAL_JUDGE_MODEL_ID` | e.g. `us.amazon.nova-pro-v1:0` | Unset means judge-based metrics cannot run. Use the **`us.`-prefixed inference profile id**. |
| `GOVERN_EVAL_PROBE_METRICS` | *leave unset* | Its default is already `Correctness,Faithfulness,Harmfulness,Refusal`. Setting it duplicates a value that has one owner. |

### Two traps, both of which have cost time in this repo

**`.env` is not enough, and it lies convincingly.** A variable in `.env` that the compose
file never references **does not reach the container**, while `.env` "plainly showing" the
value makes it look configured. `AGENT_REGISTRY_*` was lost exactly this way — see the
comment at `docker-compose.yaml:206`. Put these in the backend service's `environment:`
block. Verify with the only honest statement of what a container receives:

```bash
cd platform/control_plane
docker compose config | grep GOVERN_EVAL     # expect 4 lines
docker compose exec -T backend sh -c 'env | grep -c GOVERN_EVAL'
```

Never verify by reading `.env`. And never pass `-f docker-compose.yaml` — naming a file
explicitly replaces the whole list and silently drops `docker-compose.override.yaml`.

**`GOVERN_EVAL_ROLE_ARN` embeds the account id, so keep it out of tracked files.** In an ARN
the id is a bare 12-digit run between colons, so `scripts/scan-staged-secrets.sh` *would*
catch it — but the scanner should not be the only thing between that value and a push. Set
it in an untracked, gitignored file (`docker-compose.override.yaml` here) or inject it from
the environment at deploy time.

### Confirm the product can now plan a run

This call is free: `apply` is pinned false, so it cannot bill.

```bash
curl -s -X POST 'http://localhost:8000/api/v1/govern/evals/jobs?apply=false' \
  -H 'Content-Type: application/json' \
  -d '{"model_ids":["us.amazon.nova-micro-v1:0"]}'
```

What good looks like: `role_arn_configured: true`, `dataset_readable: true`, `live: true`,
`record_count` matching your dataset, a non-null `dataset_version_id` (the probe is pinned
by S3 VersionId so a drift series cites immutable bytes), and a `total_estimate.usd`.
Measured on the reference account 2026-11-11 for nova-micro: **$0.3916** — 150 model
inferences plus 600 judge inferences, the judge being read once *per metric*. If
`role_arn_configured` or `dataset_readable` is `false`, the wiring above did not take
effect; re-read `docker compose config`, not `.env`.

One cosmetic thing worth knowing so it does not read as a bug: the planned `model_id` is the
**canonical** id (`amazon.nova-micro-v1:0`) while the id actually submitted to Bedrock is
the one you passed (`us.amazon.nova-micro-v1:0`). The canonical form is used for the job
name and for comparing runs across time; `_create_job` receives the original, so the
inference-profile prefix is preserved.

---

## The trust policy, and the condition that matters

```json
{
  "Effect": "Allow",
  "Principal": { "Service": "bedrock.amazonaws.com" },
  "Action": "sts:AssumeRole",
  "Condition": {
    "StringEquals": { "aws:SourceAccount": "<your-account-id>" },
    "ArnEquals": {
      "aws:SourceArn": "arn:aws:bedrock:us-east-1:<your-account-id>:evaluation-job/*"
    }
  }
}
```

AWS documents the `Condition` block as **"(Recommended)"**. Treat it as required. Without
it the trust policy says "any Bedrock, acting for anyone, may assume this role" — the
classic confused-deputy shape. `aws:SourceAccount` restricts it to your account and
`aws:SourceArn` restricts it to **evaluation jobs**, so the role cannot be borrowed by a
different Bedrock feature in the same account.

---

## Why these policies are narrower than AWS's sample

The sample in
[`model-eval-service-roles.html`](https://docs.aws.amazon.com/bedrock/latest/userguide/model-eval-service-roles.html)
grants **16 action entries**, its Bedrock statement alone spanning **8 resource classes**.
This role grants **10 action entries across 3 resource classes**, with **zero bare-`"*"`
resources** — the figure the script prints and gates on. (Entries, not distinct actions:
`s3:GetObject` is counted twice because it is granted on two different prefixes, which is
the point.) Nothing was dropped on a guess — each omission has a reason:

| Omitted | Why |
|---|---|
| `sagemaker:InvokeEndpoint` | no SageMaker endpoint is ever an evaluation target here |
| `bedrock:CreateModelInvocationJob`, `StopModelInvocationJob` | batch inference, not evaluation |
| `bedrock:GetProvisionedModelThroughput` | no provisioned throughput in this account |
| `bedrock:GetImportedModel` | no imported models |
| `bedrock:GetPromptRouter` | routers are not an evaluation target |
| `marketplace/model-endpoint/all-access` | no marketplace endpoints |
| `sagemaker:*HumanLoop`, the second SageMaker service role | **human-based** jobs only — see below |

If you later evaluate a SageMaker endpoint, an imported model or a marketplace endpoint,
you must add the corresponding action and resource. The failure mode is an
`AccessDeniedException` on job creation, not a silently degraded result.

### One place the AWS sample is simply wrong, and this role differs

AWS's example lists the **bare bucket ARN** as the `Resource` for `s3:GetObject` and
`s3:PutObject`:

```json
"Action": ["s3:GetObject", "s3:PutObject", ...],
"Resource": ["arn:aws:s3:::model_evaluation_job_output"]
```

Object actions do not match a bucket ARN. They need `arn:aws:s3:::bucket/*`. Copying that
sample yields a role that either fails at write time or — if someone "fixes" it by adding
`s3:*` — grants far more than intended. This role splits them properly:

- bucket-level actions (`ListBucket`, `GetBucketLocation`, `ListBucketMultipartUploads`)
  on `arn:aws:s3:::<bucket>`, additionally conditioned with `s3:prefix` so a list cannot
  enumerate the whole bucket
- object actions on `arn:aws:s3:::<bucket>/<prefix>/*`, and `GetObject` on the dataset
  prefix is **read-only** — the role cannot write to its own input

---

## CORS: not required, and the docs will tell you otherwise

Two Bedrock help-panel pages state that the output bucket "must have required CORS
permissions added to it". Those are the **human-based** evaluation selectors. The
authoritative page is explicit:

> CORS permissions are only required on the Amazon S3 output bucket for **human-based**
> model evaluation jobs created using the Amazon Bedrock console... **Automated model
> evaluation jobs do not require CORS configuration.**
>
> — [`model-evaluation-security-cors.html`](https://docs.aws.amazon.com/bedrock/latest/userguide/model-evaluation-security-cors.html)

AVA runs automatic (including judge-model) jobs, so **no CORS rule is configured**, and
the verification step asserts its absence rather than its presence. If you add human-based
evaluation later you will need this, and only then:

```json
[{ "AllowedMethods": ["GET"],
   "AllowedOrigins": ["https://mturk-console-template-preview-hooks.s3.amazonaws.com"] }]
```

---

## Encryption: SSE-S3, and the KMS upgrade path

The bucket uses **SSE-S3 (AES256) with bucket keys**, not SSE-KMS. That is a deliberate
trade, not an oversight: AWS's own service-role doc notes that a KMS-encrypted bucket
requires **additional IAM actions on this role plus key-policy elements**, which widens
the grant surface for the same at-rest guarantee.

To move to a customer-managed key:

1. Create the key and set the bucket's default encryption to `aws:kms` with it.
2. Add `kms:Decrypt`, `kms:GenerateDataKey` to `AVAGovernModelEvalRole`, scoped to that
   key ARN.
3. Add the role as a principal in the **key policy** — the IAM grant alone is not enough.
4. Re-run the script; it will not revert your encryption setting, but confirm the
   verification block still reads green.

---

## Before you run a job: it costs money

An evaluation job is **billed for inference on every prompt**, and a judge-model job is
billed for the judge's inference **as well**. There is no dry run — running the evaluation
is the measurement. Scope the dataset before scaling it.

It also emits Bedrock invocation telemetry, so an evaluation run **moves the token and
invocation counts** that the Govern cost and model surfaces report as fleet activity. That
is expected; it is not contamination, but do not be surprised by a step change after a
large job.

---

## Verify an existing setup

```bash
AWS_REGION=us-east-1 aws iam get-role --role-name AVAGovernModelEvalRole \
  --query 'Role.AssumeRolePolicyDocument.Statement[0].Condition'
AWS_REGION=us-east-1 aws iam list-role-policies --role-name AVAGovernModelEvalRole
AWS_REGION=us-east-1 aws s3api get-public-access-block --bucket ava-govern-model-eval-<hash>
```

What good looks like: both `aws:SourceAccount` and `aws:SourceArn` present in the
condition; exactly two inline policies; all four public-access-block flags `true`.

Note the asymmetry: **the AWS CLI does read `AWS_REGION`**, so these commands need it
spelled out even though the script does not. IAM is global and would answer regardless,
but the `s3api` call would hit whatever region the environment supplies.

Re-running the script is the easier check — it reports the same things and exits non-zero
on drift.

---

## The recurring probe (cadence), and three bugs that made it a no-op

Added 2026-11-11. The weekly probe had **no documentation at all** while being defined in
*two* places, and it carried three defects that would each have lost jobs silently. It had
never fired, so none of them had ever been observed.

### What it is

```
EventBridge Scheduler  ava-govern-model-eval-probe   cron(0 6 ? * MON *) UTC
        │  Target.Input carries models / dataset / output / roleArn / judge / metricNames
        ▼
Step Functions         ava-govern-model-eval-probe   STANDARD, Map over models
        │  per model: CreateEvaluationJob -> Wait 300s -> GetEvaluationJob -> terminal?
        ▼
Bedrock evaluation jobs, named ava-sched-<model>-<date>
```

Scoring and drift are **not** done here. `GET /govern/model-drift` computes them from the
leaderboard on read, so there is exactly one implementation of the drift logic.

### TWO DEFINITIONS, ONE RESOURCE — the script is authoritative

| File | Role |
|---|---|
| `scripts/create-eval-automation.py` | **Authoritative.** Holds `JOB_NAME_EXPR`, a Python mirror of the name arithmetic (`job_name_for`), and `assert_job_names_valid`, which refuses to deploy a bad name. |
| `infrastructure/environments/dev/model-eval-automation.tf` | Mirror. Embeds the same expression, fully expanded. |

They had drifted into carrying identical bugs, which is the shape that let those bugs
survive: two files, neither checked against the other. `backend/tests/test_eval_automation_job_names.py`
now asserts the expressions are **equal**, so neither can be fixed alone. Change the
script first, then copy the expanded expression into the Terraform.

### The three defects, so they are not reintroduced

1. **The job name was invalid.** `jobName` must match `[a-z0-9](-*[a-z0-9]){0,62}` — read
   from botocore's service model, not inferred. The name interpolated
   `<aws.scheduler.scheduled-time>` **raw**, which AWS documents as `2022-03-22T18:59:43Z`:
   two colons and an uppercase `T`/`Z`. Every `CreateEvaluationJob` call was rejected.
   *Now:* the stamp is split on `T` and only the **date** reaches the name. That is unique
   per firing **because the cadence is weekly** — a sub-daily cadence would need the time
   back, and the test asserts the real names rather than trusting that sentence.
2. **The job name was not unique.** It read model segment **index 1**, which for a
   `us.`-prefixed inference-profile id is the *vendor*: `us.anthropic.claude-sonnet-5` →
   `anthropic`. Two of the three configured models are Anthropic, so two names were
   identical. The expression had been written for *unprefixed* ids, where index 1 is the
   model; the payload sends prefixed ones.
   *Now:* index **2**, with any `:` suffix dropped, so `us.amazon.nova-pro-v1:0` →
   `nova-pro-v1`. **This depends on the `us.` prefix**, and `assert_job_names_valid`
   refuses any model without it rather than failing at runtime with
   `States.IntrinsicFailure`.
3. **One idempotency token for every job in the firing.** `ClientRequestToken` was
   `$$.Execution.Name`, constant across the whole Map. AWS: *"If this token matches a
   previous request, Amazon Bedrock ignores the request, but does not return an error."*
   So jobs 2..N were discarded in silence and the poller watched job 1 finish.
   *Now:* the token is the same expression as the name — per model, and still
   deterministic, so a Step Functions retry recomputes an identical token and cannot
   double-bill.

**Why all three were invisible, and the thing to remember:** `Submit` catches `States.ALL`
into `RecordFailure`, which is a **`Succeed`** state. A firing that created *zero* jobs
therefore ends as `SUCCEEDED` — and that is exactly the number
`GET /govern/evals/automation` reports from `states:ListExecutions`. Its own
`stale_drift_reason` tells the reader to "check the execution counts below before assuming
the configuration is at fault", which would have pointed away from the cause. **Do not
treat a SUCCEEDED execution as evidence that jobs were created**; count the jobs.

### The judge is PINNED, and must not be "aligned" to older baselines

`JUDGE = us.anthropic.claude-haiku-4-5-20251001-v1:0`. Two constraints, and they conflict
in a way worth stating:

- The judge is **part of the measurement**, so changing it invalidates every prior point in
  a series.
- The judge **must not be an evaluated model** — nothing may grade itself. `nova-pro` is in
  `MODELS`, so it cannot be the judge.

**CORRECTED 2026-11-11, same day.** This said: *"The 2026-11-02 baseline probes used
`nova-pro` as judge. That makes them not comparable to anything this cadence produces …
the first judgeable drift series needs two firings of this cadence."* **Five of the six
did, not all six** — measured with
`aws bedrock list-evaluation-jobs --query "jobSummaries[?starts_with(jobName,'ava-probe')].{Name:jobName,Judge:evaluatorModelIdentifiers}"`.
`ava-probe-amazon-nova-pro-v1-0-*` was graded by **`claude-haiku-4-5`**, i.e. the
schedule's own judge — necessarily, because nova-pro may not grade itself. So the
conclusion was wrong in the module's favour and is restated below.

The tempting fix — point the schedule at `nova-pro` to match the majority of baselines —
would make `nova-pro` grade itself. **The correct fix is structural**, and it is now built:
the drift series identity is `(model, metric set, judge)`
(`core.model_drift.series_by_comparable_identity`), and `compare` **raises** on a
cross-judge pair, so a judge change can never be published as model drift even if the
configuration drifts. A test also asserts the judge is never also in `MODELS`.

**What the first firing on 2026-11-16 will actually produce**, per model, at 150 vs 150
records and a 13.4-day span (so both the sample and span guards pass):

| scheduled model | baseline judge | verdict |
|---|---|---|
| `nova-pro` | `claude-haiku-4-5` — same | **one genuine measured drift series**, the module's first |
| `claude-sonnet-5` | `nova-pro` — differs | split, with the other judge and its job named |
| `claude-haiku-5-5` | `nova-pro` — differs | split, with the other judge and its job named |

So one judgeable series arrives on the FIRST firing, not the second. Before the identity
fix all three would have passed both guards and published `measured` verdicts under a Live
badge, and **two of those three would have been pure judge artefacts**.

How much that mattered, measured on existing data: `claude-3-7-sonnet-20250219-v1:0` has a
pair whose baseline was graded **by itself** and whose latest was graded by `nova-pro`.
Pooled across judges the published `quality_delta` is **+0.0975**; with the judge held
constant it is **-0.0027**. The sign flips and the magnitude is 36x, and the only caveat
printed was a sample mismatch — so a reader was told the entire difference was sampling.
(That also means the rule "nothing may grade itself" already has a historical violation in
this account's data; judge-scoping isolates it into its own series instead of letting it
contaminate a comparison.)

### Verify without billing

A real firing bills inference per record per model, plus the judge once per metric. To
check the expressions resolve correctly instead, run one state in isolation with
`TestState` and a **deliberately non-existent** service role, so the call fails *after*
parameters resolve:

```python
r = sfn.test_state(definition=json.dumps(submit_state_without_retry_catch_next),
                   roleArn=<the state machine's own role>,
                   input=json.dumps({... "roleArn": "arn:aws:iam::<acct>:role/no-such-role" ...}),
                   inspectionLevel="TRACE")
json.loads(r["inspectionData"]["afterParameters"])["JobName"]
```

Expect `status: FAILED` with `Bedrock.AccessDeniedException` — that is the safety
mechanism, not a problem — and a resolved `JobName`. Confirm nothing was created with
`aws bedrock list-evaluation-jobs --query "jobSummaries[?starts_with(jobName,'ava-sched')]"`.

`TestState` is **not in this host's AWS CLI**; use boto3 (>= 1.43.118 confirmed working).

### Cost and state

Every firing bills. The schedule is created **DISABLED** on purpose, so running the script
cannot silently start a weekly spend. Check state and the cost basis AVA derives from the
payload with `GET /govern/evals/automation`, which reads `scheduler:GetSchedule` plus
`states:DescribeStateMachine` and `states:ListExecutions` live.

---

## Teardown

Nothing auto-expires. To remove:

```bash
AWS_REGION=us-east-1 aws s3 rm s3://ava-govern-model-eval-<hash> --recursive
AWS_REGION=us-east-1 aws s3api delete-bucket --bucket ava-govern-model-eval-<hash>
AWS_REGION=us-east-1 aws iam delete-role-policy --role-name AVAGovernModelEvalRole --policy-name AVAGovernModelEvalS3
AWS_REGION=us-east-1 aws iam delete-role-policy --role-name AVAGovernModelEvalRole --policy-name AVAGovernModelEvalBedrockInvoke
AWS_REGION=us-east-1 aws iam delete-role --role-name AVAGovernModelEvalRole
```

**Versioning is enabled**, so `s3 rm --recursive` leaves non-current versions behind and
`delete-bucket` will fail with `BucketNotEmpty`. Delete the versions too, or empty the
bucket from the console. Evaluation results are the evidence behind any model claim you
have made, so consider whether they should be retained rather than deleted.

---

## Resource tags

All resources carry `Project=AVA-Govern`, `Component=model-evaluation`,
`ManagedBy=ava-govern`, `CostCenter=ava-govern-model-eval`.

Tags only become cost-allocation dimensions once **activated from the payer account** —
a member account gets `Cost allocation tags are managed at the payer account level`.
Activation is not retroactive and takes up to 24 hours.
