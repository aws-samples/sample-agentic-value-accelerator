"""Deployment data models"""

import json
import os
from pydantic import BaseModel, Field, field_validator
from typing import List, Optional, Dict, Any, Tuple
from enum import Enum
from datetime import datetime
import uuid

# Single source of truth for the `uc-<10 hex>` registered-use-case id shape. Lives in
# core/ (which imports nothing but re/typing/pydantic) rather than in a service, so a
# model can validate a scope anchor without dragging a DynamoDB client into the import
# graph. Do not re-derive the regex here: two copies drift and the mismatch would only
# surface at runtime, on a join that silently returns nothing.
from core.use_case_scope import normalize_uc_id

# The canonical masking helpers, used by `DeploymentResponse` below to strip
# account-derived data at the RESPONSE boundary while the internal `Deployment` record
# keeps the real values. Same import discipline as core.use_case_scope: core/ imports
# nothing but `re`, so this adds no client or config to the model import graph.
from core.security_utils import mask_account_id, mask_arn

# Per-key handling for the free-form `outputs` map. Same import discipline again: core/
# holds the key classification (and the single copy of the runtime-ARN key list that
# `services/deployment_service.py` also reads), so the response model can mask it without
# importing a service.
from core.deployment_outputs import mask_outputs

# Default deployment region. Derived from the AWS_REGION env var (set on the
# backend task) so deployments land in the account's actual region. A hardcoded
# "us-east-1" default previously shadowed this and made use-case CodeBuild deploys
# init the tf-state S3 backend in the wrong region (301 redirect failures).
_DEFAULT_REGION = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"

#: The `Deployment.aws_account` placeholder default. A record written before an account
#: was resolved carries this literal string. `DeploymentResponse` reports it as ``None``,
#: not as the word: an unmeasured input is EXCLUDED, never defaulted. Passing "unknown"
#: through would leave a field that was never measured indistinguishable from one that
#: was, and a client cannot tell those apart.
#:
#: Applied to the two bare ACCOUNT fields only. `Deployment.s3_bucket` carries the same
#: default but is deliberately left alone: the response declares it a required `str`, the
#: UI prints `s3://<bucket>/<key>` from it, and it holds no account-derived data (see
#: `deployment_service._generate_bucket_name`). Narrowing it would be a separate contract
#: change with no disclosure behind it.
_UNMEASURED = "unknown"


def _coerce_str_dict(v: Any) -> Dict[str, str]:
    """Tolerate DDB records whose `outputs` field was persisted as a JSON string
    by older pipeline versions. Coerce to Dict[str, str] or fall back to empty.
    """
    if v is None:
        return {}
    if isinstance(v, dict):
        return {k: str(val) for k, val in v.items()}
    if isinstance(v, str):
        try:
            parsed = json.loads(v)
            if isinstance(parsed, dict):
                return {k: str(val) for k, val in parsed.items()}
        except (json.JSONDecodeError, TypeError):
            pass
        return {}
    return {}


def normalize_scope_use_case_id(v: Any) -> Optional[str]:
    """Normalise the scope anchor (`scope_use_case_id`) on the way into a model.

    Three outcomes, deliberately distinct:

    * absent / None / blank -> ``None``. The attribute is then OMITTED from the
      DynamoDB item (see ``DeploymentService._to_item``) rather than written as a
      NULL or an empty string. There is no "unknown" sentinel: a placeholder in a
      join key is a fabricated join.
    * a ``uc-<10 lowercase hex>`` id, in any case and with surrounding whitespace
      -> the canonical lowercase form, which is what ``pk = USECASE#<id>`` needs.
    * anything else -> ``ValueError``, surfacing as a 422 on the API boundary.

    That last case is a rejection, not a drop, on purpose. Coercing a malformed
    anchor to ``None`` would make the record read as *unattributed* when the caller
    believed they had attributed it, and "no scope" is a claim that must only be
    made about a record where no scope was supplied. The same strictness applies on
    the read path (``Deployment(**item)``): an out-of-shape stored value cannot join
    to anything, so failing loudly beats hydrating a row that quietly reports itself
    as unscoped.
    """
    if v is None:
        return None
    if not isinstance(v, str):
        raise ValueError("scope_use_case_id must be a uc- id string, or omitted")
    if not v.strip():
        return None
    normalized = normalize_uc_id(v)
    if normalized is None:
        raise ValueError(
            "scope_use_case_id must be a registered use case id of the form "
            "uc-<10 lowercase hex chars>"
        )
    return normalized


class DeploymentStatus(str, Enum):
    PENDING = "pending"
    VALIDATING = "validating"
    PACKAGING = "packaging"
    DEPLOYING = "deploying"
    VERIFYING = "verifying"
    DEPLOYED = "deployed"
    DESTROYING = "destroying"
    DESTROYED = "destroyed"
    FAILED = "failed"
    ROLLED_BACK = "rolled_back"
    # Legacy statuses kept for backward compatibility with S3-only flow
    PACKAGED = "packaged"
    DELIVERED = "delivered"


VALID_TRANSITIONS = {
    DeploymentStatus.PENDING:     {DeploymentStatus.VALIDATING, DeploymentStatus.FAILED,
                                   DeploymentStatus.PACKAGED},  # PACKAGED for legacy S3 flow
    DeploymentStatus.VALIDATING:  {DeploymentStatus.PACKAGING, DeploymentStatus.FAILED},
    DeploymentStatus.PACKAGING:   {DeploymentStatus.DEPLOYING, DeploymentStatus.FAILED},
    DeploymentStatus.DEPLOYING:   {DeploymentStatus.VERIFYING, DeploymentStatus.FAILED},
    DeploymentStatus.VERIFYING:   {DeploymentStatus.DEPLOYED, DeploymentStatus.FAILED},
    DeploymentStatus.DEPLOYED:    {DeploymentStatus.DESTROYING},
    DeploymentStatus.DESTROYING:  {DeploymentStatus.DESTROYED, DeploymentStatus.FAILED},
    DeploymentStatus.DESTROYED:   set(),
    DeploymentStatus.FAILED:      {DeploymentStatus.DESTROYING, DeploymentStatus.PENDING},
    DeploymentStatus.ROLLED_BACK: set(),
    # Legacy transitions for S3-only flow
    DeploymentStatus.PACKAGED:    {DeploymentStatus.DELIVERED, DeploymentStatus.FAILED},
    # DELIVERED is not terminal: create_deployment delivers the bundle to S3 and only then
    # starts the Step Functions pipeline. If that start fails (e.g. the template declares no
    # onboarding job) the deployment has failed, and must be recordable as such — otherwise
    # update_status raises and masks the real cause behind a generic 500.
    DeploymentStatus.DELIVERED:   {DeploymentStatus.FAILED},
}


# ---------------------------------------------------------------------------
# Did this deployment ever provision anything?
# ---------------------------------------------------------------------------
# Needed by the destroy path. A template that declares no lifecycle jobs has NO destroy
# path at all (`PipelineService.start_destroy_pipeline` raises without an offboarding
# job, and packaging a bundle to S3 deletes nothing), so `POST /deployments/{id}/destroy`
# has to refuse. But "refuse" means two very different things depending on whether the
# record ever got as far as an IaC apply, and the dangerous mistake is to conflate them:
# telling an operator "nothing to destroy" about a record that did apply leaves real
# resources running and unowned.
#
# The two sets below partition DeploymentStatus together with FAILED, which is in
# NEITHER on purpose: FAILED says nothing about how far the deployment got, so it is
# resolved from the status HISTORY instead. `test_destroy_without_jobs.py` asserts the
# partition is total, so adding a status to the enum without classifying it fails a test
# rather than silently landing in the "nothing was provisioned" bucket.

# Reached before any IaC apply: the control plane packaged a bundle and delivered it to
# S3. No infrastructure exists yet.
PRE_PROVISION_STATUSES = frozenset({
    DeploymentStatus.PENDING,
    DeploymentStatus.VALIDATING,
    DeploymentStatus.PACKAGING,
    DeploymentStatus.PACKAGED,
    DeploymentStatus.DELIVERED,
})

# Only reachable by entering the apply stage. Any of these, current or historical, means
# resources were created or may have been created part-way.
POST_PROVISION_STATUSES = frozenset({
    DeploymentStatus.DEPLOYING,
    DeploymentStatus.VERIFYING,
    DeploymentStatus.DEPLOYED,
    DeploymentStatus.DESTROYING,
    DeploymentStatus.DESTROYED,
    DeploymentStatus.ROLLED_BACK,
})


class ProvisioningEvidence(str, Enum):
    """Three buckets, never two.

    UNKNOWN is not a nicer spelling of NEVER_PROVISIONED. A record that cannot say what
    it provisioned is an unmeasured input, and an unmeasured input is excluded, not
    defaulted to the benign reading. The destroy path turns UNKNOWN into a refusal that
    says so, which is the only answer that cannot silently orphan a live resource.
    """
    PROVISIONED = "provisioned"
    NEVER_PROVISIONED = "never_provisioned"
    UNKNOWN = "unknown"


def classify_provisioning_evidence(
    deployment: "Deployment",
) -> "Tuple[ProvisioningEvidence, str]":
    """Read the deployment record for evidence that an IaC apply ran.

    Returns the verdict and a reason naming the evidence it was drawn from. The reason is
    composed ONLY from enum member values, counts and field names — never from a stored
    free-text field (`deployment_name`, `error_message`, `failed_stage`). Those are
    attacker- or pipeline-supplied, they reach a 409 body and a log line verbatim, and a
    CR/LF in one would forge a log record. An operator who needs them can read them off
    `GET /deployments/{id}/status`, which already returns them.

    Nothing here calls AWS. The verdict is a statement about the RECORD, not about the
    account: PROVISIONED means "this record says resources were created", not "they are
    still there". That distinction is why the destroy path refuses instead of reporting a
    teardown it did not perform.
    """
    positive = []
    if deployment.outputs:
        positive.append(f"the record carries {len(deployment.outputs)} IaC output(s)")
    if deployment.execution_arn:
        positive.append("a Step Functions execution is recorded against it")
    if deployment.build_id:
        positive.append("a CodeBuild build is recorded against it")

    history_raw = [entry.status for entry in (deployment.status_history or [])]

    # `status` is typed as the enum so pydantic has already rejected an unknown value;
    # `StatusHistoryEntry.status` is a plain str, so a stored history entry can hold
    # anything, and an unrecognised one is unplaceable rather than harmless.
    recognised = []
    unrecognised_count = 0
    for raw in history_raw:
        try:
            recognised.append(DeploymentStatus(raw))
        except ValueError:
            unrecognised_count += 1

    current = DeploymentStatus(deployment.status)
    reached = set(recognised) | {current}
    post = sorted(s.value for s in reached & POST_PROVISION_STATUSES)
    if post:
        positive.append(f"its lifecycle reached {', '.join(post)}")

    if positive:
        return ProvisioningEvidence.PROVISIONED, "; ".join(positive)

    if unrecognised_count:
        return ProvisioningEvidence.UNKNOWN, (
            f"{unrecognised_count} of its {len(history_raw)} status-history entries name a "
            "status this control plane does not recognise, so its lifecycle cannot be "
            "placed either side of the apply stage"
        )

    if not history_raw:
        return ProvisioningEvidence.UNKNOWN, (
            f"its status is '{current.value}' but it carries no status history at all, so "
            "there is no record of how far it got; that is a row written outside "
            "Deployment.transition_to, which appends an entry on every transition"
        )

    if deployment.failed_stage:
        # Set only by `DeploymentService.record_failure_stage`, from the Step Functions
        # state name. This control plane has no mapping from a state name to "had the
        # apply started", so the stage is evidence that cannot be placed — reported as
        # unchecked rather than resolved in the benign direction.
        return ProvisioningEvidence.UNKNOWN, (
            "it records a failed pipeline stage, and this control plane has no mapping "
            "from a pipeline stage name to whether the apply had already started (see "
            "failed_stage on GET /deployments/{id}/status)"
        )

    return ProvisioningEvidence.NEVER_PROVISIONED, (
        f"every one of its {len(history_raw)} status-history entries is a pre-apply status "
        f"({', '.join(sorted({s.value for s in recognised}))}), it names no failed pipeline "
        "stage, and it carries no execution, build or IaC outputs"
    )


class StatusHistoryEntry(BaseModel):
    status: str
    timestamp: str
    message: Optional[str] = None


class DeploymentCreate(BaseModel):
    deployment_name: str = Field(..., min_length=1, max_length=100)
    template_id: str
    iac_type: str
    framework_id: Optional[str] = None
    aws_region: str = Field(default_factory=lambda: _DEFAULT_REGION)
    parameters: Dict[str, Any] = Field(default_factory=dict)
    target_account_id: Optional[str] = None
    target_role_arn: Optional[str] = None
    # Registered-use-case scope anchor (uc-<10 hex>, models/prioritization.py). Optional
    # and never inferred: a caller that does not supply it gets None, because deriving it
    # from template_id="foundry-<slug>" would be a guess, and a wrong guess moves this
    # deployment's spend onto another initiative's dashboard. Distinct from the
    # `use_case_id` attribute other tables carry, which holds a Foundry slug.
    scope_use_case_id: Optional[str] = None

    @field_validator("scope_use_case_id", mode="before")
    @classmethod
    def _validate_scope_use_case_id(cls, v: Any) -> Optional[str]:
        return normalize_scope_use_case_id(v)


class Deployment(BaseModel):
    deployment_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    deployment_name: Optional[str] = "unknown"
    template_id: Optional[str] = "unknown"
    iac_type: Optional[str] = "terraform"
    framework_id: Optional[str] = None
    aws_account: Optional[str] = "unknown"
    aws_region: Optional[str] = Field(default_factory=lambda: _DEFAULT_REGION)
    s3_bucket: Optional[str] = "unknown"
    s3_key: Optional[str] = None
    parameters: Dict[str, Any] = Field(default_factory=dict)
    status: DeploymentStatus = DeploymentStatus.PENDING
    status_history: List[StatusHistoryEntry] = Field(default_factory=list)
    error_message: Optional[str] = None
    failed_stage: Optional[str] = None
    execution_arn: Optional[str] = None
    build_id: Optional[str] = None
    outputs: Dict[str, str] = Field(default_factory=dict)
    target_account_id: Optional[str] = None
    target_role_arn: Optional[str] = None
    # See DeploymentCreate.scope_use_case_id. Promoted to a top-level DynamoDB attribute
    # automatically, because _to_item splats the whole model — but only when it is set;
    # _to_item strips it otherwise so the attribute stays sparse.
    scope_use_case_id: Optional[str] = None
    created_by: str = "system"
    created_at: str = Field(default_factory=lambda: datetime.utcnow().isoformat())
    updated_at: str = Field(default_factory=lambda: datetime.utcnow().isoformat())

    @field_validator("outputs", mode="before")
    @classmethod
    def _coerce_outputs(cls, v: Any) -> Dict[str, str]:
        return _coerce_str_dict(v)

    @field_validator("scope_use_case_id", mode="before")
    @classmethod
    def _validate_scope_use_case_id(cls, v: Any) -> Optional[str]:
        return normalize_scope_use_case_id(v)

    def transition_to(self, new_status: DeploymentStatus, message: Optional[str] = None):
        current = DeploymentStatus(self.status)
        if new_status not in VALID_TRANSITIONS.get(current, set()):
            raise ValueError(f"Invalid transition: {current} -> {new_status}")
        self.status = new_status
        self.updated_at = datetime.utcnow().isoformat()
        self.status_history.append(StatusHistoryEntry(
            status=new_status.value, timestamp=self.updated_at, message=message
        ))


class DeploymentResponse(BaseModel):
    """What a client is allowed to see of a deployment. NOT the internal record.

    THE SPLIT IS THE POINT, AND IT IS WHY THE MASK LIVES HERE. Four fields on
    `Deployment` above hold account-derived data that the deploy path cannot run without:

      * `aws_account` is passed to CodeBuild as the `AWS_ACCOUNT` environment variable
        (`services/pipeline_service.py::_build_codebuild_env_vars`). Masking the STORED
        field breaks every deploy.
      * `target_account_id` and `target_role_arn` go into the Step Functions input
        (`_build_sfn_input`) and from there to `sts assume-role` in the cross-account
        deploy script. Masking the stored values breaks every cross-account deploy.
      * `execution_arn` is presence evidence for `classify_provisioning_evidence`, which
        the destroy path uses to decide whether refusing is safer than reporting a
        teardown it did not perform.

    So the internal record keeps the real values and the RESPONSE does not carry them.
    The validators below are the boundary. They live on the model rather than at each
    call site because `DeploymentResponse(**deployment.dict())` is constructed at nine
    sites across four route modules - api/routes/deployments.py x5 (POST /deployments,
    POST /{id}/destroy, POST /{id}/retry, GET /deployments, GET /deployments/{id}),
    applications.py x2, app_factory.py, frontier_agents.py - and a per-site mask would
    leave some paths publishing and the next site added would default to wrong.

    Every consumer of `aws_account` was checked before narrowing it, and all of them are
    DISPLAY-ONLY; none builds an ARN, bucket name, console URL or secret id from it:

      * frontend/src/components/DeploymentDetail.tsx (route /deployments/:id) renders it
        as a labelled value in the Configuration card.
      * frontend/src/components/govern/data/useDataGovernance.ts maps it to `awsAccount`,
        rendered as text by AgentDataProfiles.tsx (route /govern/data/agents). That same
        hook already assigns the literal `'shared'` to the field for guardrail rows, so a
        non-account string there is pre-existing behaviour, not a new shape.
      * the same hook's `AccessControlEntry.awsAccount` has no renderer at all.

    `target_account_id` and `target_role_arn` are WRITTEN by DeploymentCreate.tsx and read
    back by nothing. `execution_arn` is read only as a presence check
    (`deployment?.execution_arn != null` in DeploymentDetail.tsx, `if (result.execution_arn)`
    in DeploymentCreate.tsx); `mask_arn` keeps a non-empty tail, so both still work.

    NOT masked here, deliberately, each for a stated reason:
      * `aws_region` - not account-derived, and it is the honest region tier of the record.
      * `s3_bucket` - minted by `deployment_service._generate_bucket_name` as
        `fsi-<template>-<timestamp>`, which has no account id in it by construction, and
        the UI prints `s3://<bucket>/<key>` from it.
      * `aws_region` and `s3_bucket` only. `outputs` IS masked, but PER KEY rather than
        wholesale - see the validator below and `core/deployment_outputs.py`. A blanket
        mask over that map would break the callers that address resources with it
        (DeploymentDetail.tsx opens `outputs.ui_url` / `outputs.AmplifyUrl` /
        `outputs.operator_app_url` and gates a download on `outputs.source_zip_key`),
        which is why it is the one field here with a classification table behind it
        instead of a single rule.
    """

    deployment_id: str
    deployment_name: str
    template_id: str
    iac_type: str
    framework_id: Optional[str] = None
    # Masked, and nullable BECAUSE the null is the only honest answer for a record whose
    # account was never resolved. Was `str` (required) with an "unknown" default upstream.
    aws_account: Optional[str] = None
    aws_region: str
    s3_bucket: str
    s3_key: Optional[str] = None
    status: str
    status_history: List[StatusHistoryEntry] = []
    error_message: Optional[str] = None
    failed_stage: Optional[str] = None
    # Reduced to its resource tail. Both known consumers test presence only.
    execution_arn: Optional[str] = None
    build_id: Optional[str] = None
    outputs: Dict[str, str] = Field(default_factory=dict)
    target_account_id: Optional[str] = None
    target_role_arn: Optional[str] = None
    # Echoed back so a caller can see what scope was actually recorded. None here means
    # the record carries no anchor, which is a fact about this deployment only — it says
    # nothing about whether the slug-to-use-case mapping was readable.
    #
    # DELIBERATELY UNVALIDATED, unlike `DeploymentCreate.scope_use_case_id` (:296) and
    # `Deployment.scope_use_case_id` (:335), which both run `normalize_scope_use_case_id`.
    # Asked again 2026-11-29 and the answer did not change; recorded here because this is
    # where a reader notices the asymmetry, and until now the only statement of it was a
    # comment in a TypeScript gate:
    #
    #   * This is an OUTBOUND ECHO of a value that has already passed the inbound
    #     validator. All nine `DeploymentResponse(**deployment.dict())` sites pass a
    #     `Deployment`, whose validator has run - on the write AND on the read, since
    #     `Deployment(**item)` is how a stored record is hydrated. A malformed value
    #     therefore cannot arrive here without having already raised.
    #   * The class docstring's "the next site added would default to wrong" argument is
    #     about the MASKS, and that asymmetry is principled rather than accidental: an
    #     unmasked field DISCLOSES an account id, which is irreversible, while an
    #     unvalidated echo at worst mirrors back a value the server already holds and that
    #     no client can store without passing `DeploymentCreate` first.
    #   * The count is PINNED at two in `frontend/src/tests/
    #     test_deployment_use_case_attribution.test.ts` ("validates the anchor on both
    #     INBOUND hops"), so adding a third validator here is RED, by design, and
    #     overturning the decision means re-pinning that gate and rewriting its reason -
    #     not just adding six lines below.
    scope_use_case_id: Optional[str] = None
    created_by: str
    created_at: str
    updated_at: str

    @field_validator("outputs", mode="before")
    @classmethod
    def _coerce_and_mask_outputs(cls, v: Any) -> Dict[str, str]:
        """Coerce the stored map, then mask it PER KEY.

        The coercion runs first and it is also what settles the nesting question. A stored
        `outputs` value really can be a DynamoDB map or list - the CodeBuild post_build
        step hands the dict straight to a boto3 RESOURCE `update_item`, whose serialiser
        maps a Python dict to `M` and a list to `L`, and the `deploy.sh` branch bypasses
        `merge_outputs.py` (which would have stringified it) entirely. But it cannot be
        nested HERE: `_coerce_str_dict` applies `str(value)` per entry, so a nested value
        arrives at the mask as a Python repr string. The DISPLAY pass still finds an ARN or
        an account id inside that string, because it works on text rather than on shape -
        pinned by test, since the alternative (recursing into containers) would be dead
        code against a `Dict[str, str]` field.

        Per key and not wholesale because clients address resources with some of these
        values; `core/deployment_outputs.py` carries the classification and the reasoning,
        including why an UNRECOGNISED key is masked rather than passed through.
        """
        return mask_outputs(_coerce_str_dict(v))

    @field_validator("aws_account", "target_account_id", mode="before")
    @classmethod
    def _mask_account_field(cls, v: Any) -> Optional[str]:
        """Strip a twelve-digit account id out of a bare account field.

        `mask_account_id` is idempotent and length-preserving, so re-validating an
        already-masked response (pydantic does this whenever one is round-tripped) is a
        no-op rather than a second pass that mangles the value.

        `mode="before"` so this runs on the raw value from `deployment.dict()`, i.e. on
        the real id, and the field's declared `Optional[str]` then validates the OUTPUT.
        A `mode="after"` validator would work too but would not see a non-str input.
        """
        if v is None:
            return None
        text = str(v).strip()
        if not text or text == _UNMEASURED:
            # Not "unknown", not "" and not a zero-filled placeholder that reads like a
            # real account. The field is absent, because the account is not known.
            return None
        return mask_account_id(text)

    @field_validator("execution_arn", "target_role_arn", mode="before")
    @classmethod
    def _mask_arn_field(cls, v: Any) -> Optional[str]:
        """Reduce an ARN field to its resource tail.

        `mask_arn` drops the account SEGMENT and then runs an account-id pass over the
        tail as well, so an account id baked into the resource NAME (an AWS convention,
        not an edge case) does not ride through. It is also safe on a value it cannot
        classify as an ARN - that path masks too - which matters because `target_role_arn`
        is caller-supplied and need not be well formed.
        """
        if v is None:
            return None
        text = str(v).strip()
        if not text:
            return None
        return mask_arn(text)
