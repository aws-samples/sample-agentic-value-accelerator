"""Govern SageMaker — live SageMaker control evaluation data.

Read-through (no DynamoDB): the source of truth is AWS itself —
sagemaker:ListModels, sagemaker:ListEndpoints, sagemaker:ListModelPackages,
sagemaker:ListProcessingJobs for Clarify jobs.

Follows the govern slice convention: honest live/source/note flags,
graceful live=False fallback that never raises.
"""

from __future__ import annotations

from typing import Dict, List, Optional

from pydantic import BaseModel, Field


class SageMakerModel(BaseModel):
    """One SageMaker model, from ListModels."""

    # The `model_*` fields here and on the sibling models in this file are the
    # SageMaker API's own names for AI model artifacts (model name/ARN, model package,
    # model card) - meaningful domain vocabulary, not pydantic internals. Pydantic
    # reserves the `model_` prefix, so the namespace guard is disabled deliberately;
    # renaming these fields would break the API contract the frontend reads.
    model_config = {"protected_namespaces": ()}

    model_name: str = Field(..., description="The model name")
    model_arn: str = Field("", description="The model ARN")
    creation_time: Optional[str] = Field(None, description="ISO8601 creation time")
    enable_network_isolation: bool = Field(False, description="Whether network isolation is enabled")


class SageMakerModelsResponse(BaseModel):
    """The account's SageMaker models (sagemaker:ListModels)."""

    models: List[SageMakerModel] = Field(default_factory=list)
    total: int = 0
    live: bool
    source: str
    note: Optional[str] = None


class SageMakerEndpoint(BaseModel):
    """One SageMaker inference endpoint, from ListEndpoints."""

    endpoint_name: str = Field(..., description="The endpoint name")
    endpoint_arn: str = Field("", description="The endpoint ARN")
    endpoint_status: str = Field("", description="InService | Creating | Updating | Failed | etc.")
    creation_time: Optional[str] = Field(None, description="ISO8601 creation time")
    last_modified_time: Optional[str] = Field(None, description="ISO8601 last modified time")


class SageMakerEndpointsResponse(BaseModel):
    """The account's SageMaker inference endpoints (sagemaker:ListEndpoints)."""

    endpoints: List[SageMakerEndpoint] = Field(default_factory=list)
    total: int = 0
    in_service: int = Field(0, description="Count with status == InService")
    creating: int = Field(0, description="Count with status == Creating")
    updating: int = Field(0, description="Count with status == Updating")
    failed: int = Field(0, description="Count with status == Failed")
    live: bool
    source: str
    note: Optional[str] = None


class ModelPackageSummary(BaseModel):
    """One registered model package from the SageMaker Model Registry."""

    model_config = {"protected_namespaces": ()}

    model_package_name: str = Field(..., description="The model package name")
    model_package_arn: str = Field("", description="The model package ARN")
    model_package_group_name: Optional[str] = Field(None, description="The model package group name")
    model_package_version: Optional[int] = Field(None, description="Version number within the group")
    model_approval_status: str = Field("", description="PendingManualApproval | Approved | Rejected")
    model_package_status: str = Field("", description="Pending | InProgress | Completed | Failed | Deleting")
    creation_time: Optional[str] = Field(None, description="ISO8601 creation time")


class ModelRegistryResponse(BaseModel):
    """The account's registered model packages (sagemaker:ListModelPackages)."""

    packages: List[ModelPackageSummary] = Field(default_factory=list)
    total: int = 0
    approved: int = Field(0, description="Count with approval_status == Approved")
    pending_approval: int = Field(0, description="Count with approval_status == PendingManualApproval")
    rejected: int = Field(0, description="Count with approval_status == Rejected")
    live: bool
    source: str
    note: Optional[str] = None


class ClarifyJob(BaseModel):
    """One SageMaker Clarify processing job for bias/explainability analysis."""

    job_name: str = Field(..., description="The processing job name")
    job_arn: str = Field("", description="The processing job ARN")
    job_status: str = Field("", description="InProgress | Completed | Failed | Stopping | Stopped")
    creation_time: Optional[str] = Field(None, description="ISO8601 creation time")
    processing_end_time: Optional[str] = Field(None, description="ISO8601 end time")
    exit_message: Optional[str] = Field(None, description="Exit message if failed/stopped")
    failure_reason: Optional[str] = Field(None, description="Failure reason if failed")


class ClarifyJobsResponse(BaseModel):
    """The account's SageMaker Clarify bias/explainability jobs."""

    jobs: List[ClarifyJob] = Field(default_factory=list)
    total: int = 0
    completed: int = Field(0, description="Count with status == Completed")
    in_progress: int = Field(0, description="Count with status == InProgress")
    failed: int = Field(0, description="Count with status == Failed")
    live: bool
    source: str
    note: Optional[str] = None


class ModelCard(BaseModel):
    """One SageMaker Model Card for model documentation/governance."""

    model_config = {"protected_namespaces": ()}

    model_card_name: str = Field(..., description="The model card name")
    model_card_arn: str = Field("", description="The model card ARN")
    model_card_status: str = Field("", description="Draft | PendingReview | Approved | Archived")
    model_id: Optional[str] = Field(None, description="Associated model ID")
    creation_time: Optional[str] = Field(None, description="ISO8601 creation time")
    last_modified_time: Optional[str] = Field(None, description="ISO8601 last modified time")
    security_config: Optional[str] = Field(None, description="Security config (KMS key ARN)")


class ModelCardsResponse(BaseModel):
    """The account's SageMaker Model Cards (sagemaker:ListModelCards)."""

    cards: List[ModelCard] = Field(default_factory=list)
    total: int = 0
    approved: int = Field(0, description="Count with status == Approved")
    pending_review: int = Field(0, description="Count with status == PendingReview")
    draft: int = Field(0, description="Count with status == Draft")
    archived: int = Field(0, description="Count with status == Archived")
    live: bool
    source: str
    note: Optional[str] = None


class LineageArtifact(BaseModel):
    """One SageMaker ML Lineage artifact (dataset, model, image, etc.), from ListArtifacts.

    ListArtifacts returns only summary fields — a summary does not include the
    rich Properties map (that requires DescribeArtifact per artifact). We surface
    the SourceUri in `properties` so the graph node has something meaningful to show.
    """

    artifact_arn: str = Field("", description="The artifact ARN")
    artifact_name: str = Field("", description="The artifact name (falls back to ARN when unnamed)")
    artifact_type: str = Field("", description="Artifact type, e.g. DataSet, Model, Image, Endpoint")
    source_uri: Optional[str] = Field(None, description="The artifact's source URI, if any")
    creation_time: Optional[str] = Field(None, description="ISO8601 creation time")
    last_modified_time: Optional[str] = Field(None, description="ISO8601 last modified time")
    properties: Dict[str, str] = Field(default_factory=dict, description="Artifact summary properties")


class LineageContext(BaseModel):
    """One SageMaker ML Lineage context (endpoint, model deployment, experiment), from ListContexts."""

    context_arn: str = Field("", description="The context ARN")
    context_name: str = Field("", description="The context name (falls back to ARN when unnamed)")
    context_type: str = Field("", description="Context type, e.g. Endpoint, ModelDeployment")
    source_uri: Optional[str] = Field(None, description="The context's source URI, if any")
    creation_time: Optional[str] = Field(None, description="ISO8601 creation time")
    last_modified_time: Optional[str] = Field(None, description="ISO8601 last modified time")
    properties: Dict[str, str] = Field(default_factory=dict, description="Context summary properties")


class LineageAssociation(BaseModel):
    """One directed edge between two SageMaker lineage entities, from ListAssociations."""

    source_arn: str = Field("", description="The source entity ARN")
    destination_arn: str = Field("", description="The destination entity ARN")
    association_type: str = Field("", description="ContributedTo | AssociatedWith | DerivedFrom | Produced | SameAs")
    source_type: Optional[str] = Field(None, description="Source entity type")
    destination_type: Optional[str] = Field(None, description="Destination entity type")


class ModelLineageResponse(BaseModel):
    """The account's SageMaker ML Lineage graph.

    Composed from sagemaker:ListArtifacts, sagemaker:ListContexts, and
    sagemaker:ListAssociations. An empty graph (no artifacts, contexts, or
    associations) is a valid, honest live result: it means ML Lineage tracking
    has produced no entities in this account/region yet — not an error.
    """

    artifacts: List[LineageArtifact] = Field(default_factory=list)
    contexts: List[LineageContext] = Field(default_factory=list)
    associations: List[LineageAssociation] = Field(default_factory=list)
    total: int = Field(0, description="artifacts + contexts + associations")
    live: bool
    source: str
    note: Optional[str] = None


class SmDriftViolation(BaseModel):
    """One SageMaker Model Monitor data-quality constraint violation.

    Sourced from a monitor run's constraint_violations.json — each entry maps a
    baseline constraint that the analyzed capture failed (feature_name →
    feature, constraint_check_type → check_type, plus the human description).
    """

    feature: str = Field("", description="The feature that violated a baseline constraint (feature_name)")
    check_type: str = Field("", description="The constraint check that failed (constraint_check_type)")
    description: str = Field("", description="Human-readable violation description")


class SmDriftFeatureStat(BaseModel):
    """One feature's REAL baseline profile, and its drift against the current run
    IF a current run's statistics exist.

    ── WHY `current` AND `drift_pct` ARE SO OFTEN NULL, AND WHY THAT IS NOT A BUG ───────
    This used to report only features present in BOTH the baseline and the monitor-run
    statistics. Measured 2026-11-16: `monitor-results/` in this account contains ONLY
    `constraint_violations.json`. There is no `monitor-results/statistics.json` -- the
    backend's own log says so on every read (`NoSuchKey ... monitor-results/
    statistics.json`). So the intersection was always EMPTY, `feature_stats` came back
    `[]` on a `live: true` response, and the 13,568 bytes of real per-feature baseline
    statistics SageMaker actually computed were read and then discarded.

    The baseline alone is worth publishing: it is a real SageMaker-computed profile over
    300 records. So a row is now emitted for every feature in the BASELINE, and the
    drift fields stay null when there is nothing to compare against. `drift_pct: None`
    means NOT COMPUTED, never "no drift" -- a 0.0 there would assert a measured match
    between a baseline and a current run that does not exist.
    """

    feature: str = Field(..., description="The feature name")
    baseline: Optional[float] = Field(None, description="Baseline numerical_statistics.mean")
    current: Optional[float] = Field(None, description="Monitor-run numerical_statistics.mean, null when no monitor-run statistics.json exists")
    drift_pct: Optional[float] = Field(None, description="(current-baseline)/baseline*100. Null means NOT COMPUTED, never 'no drift'")
    #: The rest of the real baseline profile, so the row stands on its own when there is
    #: no current run to diff against. All from `numerical_statistics` in statistics.json.
    baseline_std_dev: Optional[float] = Field(None, description="Baseline numerical_statistics.std_dev")
    baseline_min: Optional[float] = Field(None, description="Baseline numerical_statistics.min")
    baseline_max: Optional[float] = Field(None, description="Baseline numerical_statistics.max")
    inferred_type: Optional[str] = Field(None, description="SageMaker's inferred_type for the feature")


class ModelMonitorResponse(BaseModel):
    """SageMaker Model Monitor data-quality drift — baseline vs analyzed capture.

    Model Monitor *scheduling* is in AWS maintenance mode for this account, so
    drift is computed by an on-demand analyzer processing job whose output lands
    in S3. This response reads the baseline constraints/statistics and the run's
    constraint_violations.json + statistics.json.

    live=True only when the violations OR statistics files are readable (real
    drift data present). When the analyzer job exists/running but has produced no
    output yet, live=False with an honest 'drift results pending' note. When
    nothing exists, live=False with source 'unavailable-fallback'. Violations are
    NEVER fabricated.
    """

    monitor_configured: bool = Field(False, description="True when the analyzer processing job exists")
    monitored_endpoint: Optional[str] = Field(None, description="The endpoint the monitor observes")
    baseline_features: int = Field(0, description="Number of features in the baseline constraints.json")
    violations: List[SmDriftViolation] = Field(default_factory=list)
    violations_count: int = Field(0, description="len(violations)")
    feature_stats: List[SmDriftFeatureStat] = Field(default_factory=list)
    last_run_status: Optional[str] = Field(None, description="Analyzer ProcessingJobStatus")
    last_run: Optional[str] = Field(None, description="ISO8601 ProcessingEndTime, when available")
    #: `dataset.item_count` from the baseline statistics.json -- the number of records
    #: SageMaker actually computed the baseline over. Publishes the DENOMINATOR of every
    #: mean in `feature_stats`; a per-feature mean with no record count behind it is not
    #: quotable.
    baseline_record_count: Optional[int] = Field(None, description="Records the baseline was computed over")
    #: False when `monitor-results/statistics.json` is absent, which is the state in this
    #: account. Lets a consumer tell "drift was computed and is zero" from "drift was
    #: never computed" WITHOUT having to infer it from null drift_pct values.
    current_statistics_present: bool = Field(
        False, description="True when a monitor-run statistics.json was readable"
    )
    #: WHEN EACH ARTIFACT WAS WRITTEN, added 2026-11-17, and there are TWO because they
    #: answer different questions and can differ by months.
    #:
    #: `last_run` above is the analyzer JOB's `ProcessingEndTime`. That is not the age of
    #: the evidence: a job can re-run today and re-read a baseline written in June, and
    #: the job's end time would then look like the vintage of numbers far older. Until
    #: these fields existed the artifacts had NO age on the wire at all -- the service
    #: read each object's body and discarded the `LastModified` that `get_object` returns
    #: in the same response, so this costs no extra AWS call.
    #:
    #: Kept SEPARATE rather than reduced to one "age": the baseline statistics are where
    #: every `feature_stats` mean comes from, the constraint violations are where
    #: `violations_count` comes from. One number for both would publish one artifact's
    #: vintage as the other's.
    #:
    #: `None` means the object was not readable, NEVER that it is current.
    baseline_written_at: Optional[str] = Field(
        None,
        description=(
            "ISO8601 S3 LastModified of baseline statistics.json -- the denominator-bearing "
            "artifact behind every feature mean. None when unreadable, never 'now'."
        ),
    )
    violations_written_at: Optional[str] = Field(
        None,
        description=(
            "ISO8601 S3 LastModified of monitor-results constraint_violations.json -- the "
            "artifact behind violations_count. None when unreadable, never 'now'."
        ),
    )
    #: ALWAYS SET on a live response. See `DATASET_CAVEAT` in the service: the statistics
    #: are real SageMaker output over a SYNTHETIC dataset, and those are two different
    #: claims. Same device as `govern_model_attribution_service.DATASET_CAVEAT`, for the
    #: same reason and on the same features.
    dataset_caveat: Optional[str] = Field(None, description="Synthetic-dataset caveat; render it beside the numbers")
    live: bool
    source: str
    note: Optional[str] = None


class FeatureAttribution(BaseModel):
    """One feature's exact Shapley value for one explained instance."""

    feature: str
    shap_value: float = Field(
        description=(
            "The EXACT Shapley value, not a sampled estimate. Signed: positive pushes the "
            "prediction up relative to the baseline. Meaningless without `baseline_value` "
            "-- phi is defined relative to a reference point."
        )
    )
    value: float = Field(description="The instance's value for this feature.")
    baseline_value: float = Field(description="The reference value it was contrasted with.")


class FeatureAttributionResponse(BaseModel):
    """Exact Shapley attributions from real endpoint invocations.

    AWS'S DOCUMENTED REPLACEMENT FOR CLARIFY, which refuses new customers -- see
    `services/govern_model_attribution_service.py` for the ValidationException and the
    `clarify-availability-change` citation. Computed exactly rather than by the `shap`
    library's sampling, because four features is 16 coalitions.
    """

    instance: List[float] = Field(default_factory=list)
    attributions: List[FeatureAttribution] = Field(default_factory=list)
    baseline: List[float] = Field(
        default_factory=list,
        description=(
            "The reference point. A MODELLING CHOICE, not a measurement, and it changes "
            "every attribution -- returned rather than left implicit."
        ),
    )
    baseline_prediction: Optional[float] = None
    instance_prediction: Optional[float] = None
    efficiency_gap: Optional[float] = Field(
        default=None,
        description=(
            "|sum(shap) - (f(x) - f(baseline))|. The Shapley efficiency axiom requires "
            "this to be zero, and it is zero to within the FLOATING-POINT ACCUMULATION "
            "FLOOR -- measured 0.0 on CPython 3.12 and 1.11e-16 (one double epsilon) "
            "through the 3.11 container, same code and inputs. COMPARE IT TO A "
            "TOLERANCE, NEVER TO 0: an equality check would paint a correct "
            "computation red. A gap above ~1e-9 means the computation is WRONG rather "
            "than imprecise, because there is no sampling here to be imprecise about."
        ),
    )
    endpoint_calls: int = 0
    dataset_caveat: str = Field(
        description=(
            "REQUIRED, not optional. The attributions are real and the model's features "
            "are synthetic, and those are different claims. Carried on the response so it "
            "cannot be dropped in transit."
        )
    )
    live: bool
    source: str
    note: Optional[str] = None
    method: str
