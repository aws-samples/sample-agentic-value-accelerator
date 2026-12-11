# AgentCore artifact retention: what went wrong and the proposed fix

> ## Status 2026-10-26: MOSTLY APPLIED. This is a historical writeup, not a to-do list.
>
> Measured by me on 2026-10-26 with three read-only calls against the live bucket
> (`get-bucket-versioning`, `get-bucket-lifecycle-configuration`, `list-objects-v2`).
> Nothing below was applied by this pass.
>
> | Item | State on 2026-10-26 | Evidence |
> |---|---|---|
> | **Proposed change 1 — enable versioning** | **DONE** | `get-bucket-versioning` returns `{"Status": "Enabled"}`. The doc body below still says it "returns an empty body"; that was true when written and is not true now. |
> | **The `DeleteOldBuilds` whole-bucket rule** | **GONE** | `get-bucket-lifecycle-configuration` returns `NoSuchLifecycleConfiguration`. The bucket now has **no lifecycle policy at all**. |
> | **Casualty 2 — eval history bleeding a day per day** | **STOPPED** | 33 objects under `hallucination-eval-results/`, spanning **32 distinct dates, 2026-09-25 through 2026-10-26**, plus `latest.json`. Nothing has expired since 2026-09-25, which dates the rule's removal to about 2026-10-02 — immediately after this doc was written. |
> | **Proposed change 2 — per-prefix replacement policy** | **NOT applied** | No lifecycle configuration exists, so neither `ExpireBuildArtifacts` nor `ExpireEvalResultNoncurrentVersionsOnly` is in place. |
> | **The open decision (`builds/` prefix vs enumerating per-agent prefixes)** | **STILL OPEN** | Unresolved, and now lower-urgency: with no policy at all, nothing is expiring. |
> | **Casualty 1 — 22 runtimes unupdatable** | **STILL TRUE, unrecovered** | `list-objects-v2 --delimiter /` returns **no `CommonPrefixes`**: the per-agent prefixes (`customer_care_teammate/`, `security-operations/`, ...) are still absent. Versioning was enabled too late to help — it creates no version for an object already expired. |
>
> **So what was actually taken was this doc's own "safe interim": enable versioning
> now, and delete the `DeleteOldBuilds` rule entirely.** That is the recommendation
> in [The open decision](#the-open-decision), and it was the right call.
>
> **What this means for you.** Do not re-apply change 1, and do not go hunting for a
> daily eval-history loss — both are resolved. The two things still live are the
> open prefix decision and the fact that the bucket is now **unbounded**: an
> unexpired bucket costs storage, which this doc judged the cheaper failure, but
> nobody has since revisited whether 32 days has become 320. Check the object count
> before assuming the trade is still the right one.

**Original status, kept for the record: PROPOSED, not applied.** Both changes below are
live-account writes on a bucket that another pipeline writes to. Review before applying.

> **Account id is masked throughout as `123456789012`.** Substitute your own.
> This file previously carried the live 12-digit account id in three places; see the
> handoff note at the foot of this document, because the repo's secret scanner does
> **not** catch an account id in this position.

## What happened

`bedrock-agentcore-codebuild-sources-123456789012-us-east-1` carries one lifecycle rule:

```json
{
  "ID": "DeleteOldBuilds",
  "Filter": {},                    // <-- empty filter = THE WHOLE BUCKET
  "Expiration": { "Days": 7 },
  "Status": "Enabled"
}
```

Versioning was never enabled (`get-bucket-versioning` returns an empty body), so expired objects
leave no noncurrent version and are unrecoverable.

> **As of 2026-10-26 versioning IS enabled** (`{"Status": "Enabled"}`) and the rule above no
> longer exists. The paragraph is kept in the past tense it was written in, because it is the
> explanation of why Casualty 1 is permanent. See the status header.

### Casualty 1: the deployment artifacts for 22 live AgentCore runtimes

Those runtimes reference keys in this bucket — `customer_care_teammate/deployment.zip`,
`security-operations/code-20260427095658.zip`, and so on. **Every one is gone.** The runtimes
still serve traffic (AgentCore unpacked the code at deploy time) but **cannot be updated**,
because `UpdateAgentRuntime` requires a code location and the object is absent.

Some keys are dated April. Those runtimes have been unupdatable for roughly five months.

### Casualty 2: evaluation history, still being destroyed daily

`hallucination-eval-results/` holds one `results.json` per day plus `latest.json`. Measured:

| Date observed | Oldest surviving | Window |
|---|---|---|
| 2026-10-01 | 2026-09-24 | 7 days |
| 2026-10-02 | 2026-09-25 | 7 days |
| **2026-10-26** | **2026-09-25** | **32 days — the bleed STOPPED** |

The window **was** a rolling 7 days, losing a day every day. This matters beyond
housekeeping: AGENTSEC05-BP01 step 8 asks for continuous evaluation with drift alarms, and
drift cannot be assessed against a week of history.

> **Resolved.** The 2026-10-26 row is the measurement that closes this casualty: the oldest
> surviving object is still 2026-09-25, unchanged across 24 days, so nothing has expired
> since the `DeleteOldBuilds` rule was removed. 33 objects, 32 distinct dates, through
> 2026-10-26 — so the daily eval job is also still running. History now accumulates instead
> of rolling, which is what step 8 needs. Reproduce with:
>
> ```bash
> aws s3api list-objects-v2 \
>   --bucket bedrock-agentcore-codebuild-sources-123456789012-us-east-1 \
>   --region us-east-1 --prefix hallucination-eval-results/ \
>   --query 'sort_by(Contents,&LastModified)[:3].[Key,LastModified]' --output text
> ```
>
> Do **not** use `--query 'KeyCount'` to count these: the CLI auto-paginates and `KeyCount`
> is per-page, so it returns `None` once there is more than one page. Count the keys.

## Proposed change 1: enable versioning

```bash
aws s3api put-bucket-versioning \
  --bucket bedrock-agentcore-codebuild-sources-123456789012-us-east-1 \
  --region us-east-1 \
  --versioning-configuration Status=Enabled
```

Makes a future accidental delete or expiry recoverable. Does nothing for what is already lost.

Cost note: versions are billed as stored objects, which is why the replacement lifecycle policy
below expires noncurrent versions rather than keeping them forever.

## Proposed change 2: replace the whole-bucket rule

The current rule cannot simply be narrowed with a "not this prefix" filter — S3 lifecycle has no
negative prefix match. So replace it with explicit per-prefix rules.

```json
{
  "Rules": [
    {
      "ID": "ExpireBuildArtifacts",
      "Status": "Enabled",
      "Filter": { "Prefix": "builds/" },
      "Expiration": { "Days": 90 },
      "NoncurrentVersionExpiration": { "NoncurrentDays": 30 }
    },
    {
      "ID": "ExpireEvalResultNoncurrentVersionsOnly",
      "Status": "Enabled",
      "Filter": { "Prefix": "hallucination-eval-results/" },
      "NoncurrentVersionExpiration": { "NoncurrentDays": 365 }
    }
  ]
}
```

What this does, and does not do:

- **Eval results are never expired.** Only superseded *versions* age out, after a year. The daily
  `results.json` files stop disappearing.
- **Build artifacts get 90 days instead of 7** — long enough that a runtime remains redeployable
  through a normal change cycle.
- **Nothing matches `Prefix: "builds/"` today.** The toolkit currently writes per-agent prefixes
  at the bucket root (`customer_care_teammate/...`). So this rule is inert until either the
  toolkit is pointed at a `builds/` prefix, or the rule is widened to the real prefixes.
  **This is the open decision** — see below.

## The open decision

Two ways to make the build rule actually cover build output:

1. **Point new deploys at a `builds/` prefix** and leave the rule as written. Cleanest, but
   depends on whether the AgentCore toolkit lets you set the S3 key prefix. That is one of the
   questions the toolkit inventory is answering; do not assume it does.
2. **Enumerate the real per-agent prefixes** in the rule. Works today, but needs a rule per agent
   (S3 allows 1,000 rules, so volume is fine) and must be updated whenever an agent is added —
   i.e. it will silently fail to cover a new agent, which is the same class of failure that
   caused this.

Option 1 is better if the toolkit supports it. Until that is known, the safe interim is: **enable
versioning now, and delete the `DeleteOldBuilds` rule entirely.** An unexpired bucket costs
storage; an expired one costs the ability to deploy.

## Do not apply blind

`put-bucket-lifecycle-configuration` **replaces** the entire configuration. Capture the current
policy first so the change is reversible:

```bash
aws s3api get-bucket-lifecycle-configuration \
  --bucket bedrock-agentcore-codebuild-sources-123456789012-us-east-1 \
  --region us-east-1 > lifecycle-backup.json
```

A mis-scoped rule here deletes production artifacts, which is precisely the failure being fixed.

As of 2026-10-26 there is **no lifecycle configuration to back up** — the call above returns
`NoSuchLifecycleConfiguration`. Applying any policy now is a create, not a replace, so there
is nothing to lose and nothing to capture. The warning stands for every subsequent change.

---

## Handoff: the secret scanner does not catch an account id in a resource name

Recorded here because this is the artefact the next author reads, and a correction that
lands only in a review comment gets re-introduced.

This file carried the live 12-digit AWS account id in three places — all three inside the
bucket name `bedrock-agentcore-codebuild-sources-<account>-us-east-1` — while being
**tracked and committed**, and `scripts/scan-staged-secrets.sh --worktree` reported clean.

The cause is the boundary class in the `aws-account-id-12-digit` rule:

```
aws-account-id-12-digit	(^|[^0-9A-Za-z_./-])[0-9]{12}([^0-9A-Za-z_./-]|$)
```

`-` and `.` are both **inside** the excluded set, so the digits must be preceded and
followed by something that is neither alphanumeric nor `_ . / -`. Measured 2026-10-26 by
running the rule directly against candidate strings:

| String | Result |
|---|---|
| `bedrock-agentcore-codebuild-sources-<account>-us-east-1` | **MISSED** |
| `<account>.dkr.ecr.us-east-1.amazonaws.com` | **MISSED** |
| `my-bucket-<account>` | **MISSED** |
| `Account: <account>` | matched |
| `arn:aws:iam::<account>:role/fixture` | matched |

So the rule covers prose and ARNs and misses **resource names**, which is where an account
id most often actually appears: S3 buckets, ECR registry URIs, log group paths. The
`--self-test` passes because its positive fixture is the space-delimited form
(`pos aws-account-id-12-digit "+Account: $acct"`) — the one shape that was never at risk.

**Proposed fix, not applied** (`scripts/scan-staged-secrets.sh` is outside this change's
scope, and per the repo rule a scanner pattern must not be edited without re-running
`--self-test`): drop `-` and `.` from both boundary classes, i.e.

- current: `(^|[^0-9A-Za-z_./-])[0-9]{12}([^0-9A-Za-z_./-]|$)`
- proposed: `(^|[^0-9A-Za-z_/])[0-9]{12}([^0-9A-Za-z_/]|$)`

and add the three MISSED rows above as positive self-test fixtures so the gate can fail.
Expect new false positives on hyphen/dot-delimited 12-digit runs — a UUID's last group is
12 hex and will match whenever it happens to be all digits, which the existing memory note
on this scanner already flags. Narrow those by content, never by re-widening the boundary.
