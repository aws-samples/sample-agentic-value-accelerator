"""AVA's PII-control posture: what is CONFIGURED to detect or redact personal data.

This models a CONFIGURATION posture, never a detection result. Nothing in this
module, or in the service behind it, reads a prompt, a completion, a log event
body, or any other piece of customer content — so no field here can ever carry a
detected PII value. That is a deliberate design constraint and not an omission:
see the service docstring for why scanning logged prompts was rejected.

Three independent surfaces, each separately measurable and separately deniable:

  1. GUARDRAIL CONFIGURATION — of the Bedrock guardrails in the governed region,
     which configure a `sensitiveInformationPolicy`, over which PII entity types,
     and with what action.
  2. CONTENT CAPTURE — whether prompt/response text is being written anywhere at
     all. This is the SCOPE of claims 1 and 3: a redaction control over content
     nobody logs is a different and weaker claim than one over content that is.
  3. LOGGED-CONTENT REDACTION — whether the CloudWatch Logs destination carries a
     data protection policy, and crucially whether that policy only AUDITS or
     actually DEIDENTIFIES.

BLOCK and ANONYMIZE ARE NOT THE SAME CLAIM and are never merged in this module.
A guardrail that blocks a request containing a card number refuses to answer; one
that anonymizes it answers with the number masked. Both are defensible controls
and they are not interchangeable in a regulatory conversation, so every count that
touches action keeps them apart. The repo's existing rollups do not: every chip,
tile and control verdict over `pii_entities` is `length > 0`, which renders a
12-entity ANONYMIZE guardrail and a 1-entity BLOCK guardrail identically.

A THIRD action exists and is the reason the census has a bucket for it. Bedrock's
`GuardrailSensitiveInformationAction` enum is BLOCK | ANONYMIZE | **NONE**. An
entity configured NONE is enumerated in the policy and does nothing. Separately,
`inputEnabled`/`outputEnabled` can switch an entity off on either direction. So
"has a sensitiveInformationPolicy" does not imply anything is acted on, which is
why `inert_count` exists alongside the action split.
"""

from __future__ import annotations

from typing import Dict, List, Optional

from pydantic import BaseModel, Field


class GuardrailPiiRow(BaseModel):
    """One guardrail's PII configuration, or the honest record of a failed read.

    `measured` is the field to test first. When it is False every other field
    except `read_error_code` is None, and None here means "we did not look" — it
    must never render as a zero or as "no PII policy". A guardrail whose
    GetGuardrail was denied, or that fell outside the fan-out cap, is exactly as
    unknown as one in a region nobody configured.
    """

    guardrail_id: str
    name: str
    version: str
    measured: bool = Field(
        ..., description="GetGuardrail answered for this guardrail. False => every field below is None."
    )
    read_error_code: Optional[str] = Field(
        None, description="AWS error code, or 'cap'/'deadline' when the fan-out bound stopped the read"
    )

    has_sensitive_information_policy: Optional[bool] = None
    pii_entity_count: Optional[int] = None
    pii_entity_types: Optional[List[str]] = None
    regex_count: Optional[int] = None
    #: Action -> number of entities+regexes carrying it. Keys are drawn from
    #: Bedrock's own enum (BLOCK / ANONYMIZE / NONE); an action AWS adds later
    #: appears here verbatim rather than being folded into a known bucket.
    action_counts: Optional[Dict[str, int]] = None
    #: Entities/regexes switched off on BOTH input and output. Configured, inert.
    disabled_both_directions: Optional[int] = None
    inert: Optional[bool] = Field(
        None,
        description="Has a policy, but nothing in it can act (every action NONE, or everything disabled both ways)",
    )


class GuardrailPiiCensus(BaseModel):
    """How many guardrails are in each measured PII-configuration state.

    Counted, never ORed — the shape `ConnectorCensus` settled on in
    multicloud_connector_service after `live = any(...)` folded six independent
    providers into one bit.

    Two invariants hold exactly, and the tests assert them:

        measured + unmeasured == total
        with_pii_policy + without_pii_policy == measured

    `unmeasured` is excluded from BOTH sides of the second one on purpose. A
    guardrail whose config could not be read is not a guardrail without a PII
    policy; counting it as one would manufacture a finding out of a denial. This
    is why `PiiControlPostureResponse.guardrail_census` is Optional rather than a
    zeroed census: when nothing was measured there is no ratio to publish.

    The four action buckets PARTITION `with_pii_policy` — every guardrail with a
    policy lands in exactly one, and they sum to it:

      action_block_only      every acting entity/regex is BLOCK (refuse the request)
      action_anonymize_only  every acting entity/regex is ANONYMIZE (answer, masked)
      action_mixed           both appear in the same guardrail
      action_none_only       nothing is set to act at all

    `inert_count` is deliberately NOT part of that partition. It answers a
    different question — can anything in this policy actually fire — and so it
    overlaps the buckets: `action_none_only` is always inert, and a BLOCK-only
    guardrail with every entity disabled on both directions is inert too.

    `entity_types_available` is read from botocore's own `GuardrailPiiEntityType`
    enum at runtime, not hardcoded, so the denominator cannot drift from the SDK
    the process is actually calling AWS with.
    """

    total: int = Field(..., description="Guardrails returned by ListGuardrails")
    measured: int = Field(..., description="Guardrails whose GetGuardrail answered")
    unmeasured: int = Field(..., description="Denied, errored, or stopped by the fan-out bound")

    with_pii_policy: int
    without_pii_policy: int

    action_block_only: int
    action_anonymize_only: int
    action_mixed: int
    action_none_only: int

    inert_count: int = Field(
        ..., description="Overlaps the action buckets; has a policy that cannot fire"
    )

    entity_types_configured: int = Field(
        ..., description="Distinct PII entity types seen across measured guardrails"
    )
    entity_types_available: int = Field(
        ..., description="Size of botocore's GuardrailPiiEntityType enum — the real denominator"
    )


class ContentCaptureState(BaseModel):
    """Whether prompt/response text is being written anywhere — the SCOPE of the rest.

    This is not a control. It is the denominator question for the other two
    surfaces: Bedrock Guardrails act at inference time and are unaffected by
    logging, but a *logged-content* redaction claim is only meaningful if content
    is logged, and a guardrail PII claim is only reassuring if you also know
    whether the text is being retained somewhere afterwards.

    `measured` False means GetModelInvocationLoggingConfiguration could not be
    read. Note the one subtlety this API has: when logging is NOT configured it
    answers HTTP 200 with no `loggingConfig`. That is an ANSWER, so `measured`
    stays True and `logging_configured` records the absence.
    """

    measured: bool
    read_error_code: Optional[str] = None
    logging_configured: Optional[bool] = None
    text_delivery_enabled: Optional[bool] = Field(
        None, description="textDataDeliveryEnabled — True means prompt/completion bodies ARE retained"
    )
    destinations: Optional[List[str]] = Field(
        None, description="'cloudwatch-logs' and/or 's3'; a CloudWatch large-data S3 sink counts as cloudwatch-logs"
    )
    log_group_present: Optional[bool] = None


class LoggedContentRedactionState(BaseModel):
    """Does the logged content actually get masked — not merely watched.

    This exists because "a data protection policy is attached" is NOT the same
    control as "logged PII is masked", and AVA's existing NR-02 posture finding
    cannot tell them apart: it tests `bool(policyDocument)` and reports `met`. A
    CloudWatch Logs data protection policy whose statements carry only an `Audit`
    operation DETECTS personal data and emits findings while leaving every byte of
    it in the log group verbatim. Only a `Deidentify` operation masks.

    So the two are reported as separate booleans and `audit_only` is a distinct,
    nameable state rather than a flavour of "met".

    `managed_identifier_count` is published WITHOUT a denominator, on purpose.
    CloudWatch Logs exposes no API that enumerates its managed data identifiers,
    so there is no measurable total to divide by. Macie's
    `list_managed_data_identifiers` is a DIFFERENT service's catalogue and using
    it as the denominator here would be a fabricated ratio.

    `destinations_without_policy_mechanism` records the honest asymmetry: a data
    protection policy is a CloudWatch Logs feature. The S3 invocation-log sink has
    no equivalent, so when S3 is a destination that copy of the content is
    unredacted by this mechanism no matter what the policy says.
    """

    measured: bool
    read_error_code: Optional[str] = None
    log_group_checked: Optional[bool] = None
    policy_present: Optional[bool] = None
    deidentify: Optional[bool] = Field(
        None, description="A Deidentify operation is present — content is actually masked"
    )
    audit_only: Optional[bool] = Field(
        None, description="Findings are emitted and nothing is masked. NOT the same control."
    )
    managed_identifier_count: Optional[int] = Field(
        None, description="Distinct managed data identifiers across statements. No denominator exists — see docstring."
    )
    statement_count: Optional[int] = None
    destinations_without_policy_mechanism: List[str] = Field(default_factory=list)


class PiiControlPostureResponse(BaseModel):
    """AVA's configured PII-control posture across three independent surfaces.

    `live` is the honest FLOOR, not a completeness claim: True when at least one
    of the three surfaces answered. That floor on its own is not enough — three
    independent reads reduced to one boolean is how a single readable surface
    badges a whole panel live while two denials vanish into the OR. So the
    envelope counts its sources, exactly as `AgentCorePostureResponse` does with
    `categories_measured`/`categories_total`: a consumer MUST render
    `surfaces_measured` / `surfaces_total` next to any badge derived from `live`,
    and `note` names whichever surfaces went unread.

    `guardrail_census` is None — not a zeroed census — when no guardrail config
    could be read at all. There is no ratio to publish from zero measurements, and
    a census of zeros reads as "no guardrail configures PII protection", which is
    the opposite of what a total denial means.

    WHAT THIS RESPONSE DOES NOT CLAIM. Every number here is about whether a
    control is CONFIGURED. None of them says a control is ATTACHED to anything or
    is ENFORCING on a request path. Those are separate measurements and they live
    elsewhere: per-agent guardrail attachment is measured from
    `GetAgent.guardrailConfiguration` in govern_fleet_service, and on this estate
    it is zero. Reading a high `with_pii_policy` as PII protection for the fleet
    is the existence-as-coverage conflation this codebase keeps having to fix.
    """

    guardrail_census: Optional[GuardrailPiiCensus] = Field(
        None, description="None when zero guardrail configs could be read — NOT a census of zeros"
    )
    guardrails: List[GuardrailPiiRow] = Field(default_factory=list)
    content_capture: ContentCaptureState
    logged_content_redaction: LoggedContentRedactionState

    region: str
    live: bool = Field(
        ..., description="Floor: at least one of the three surfaces answered. NOT a completeness claim."
    )
    surfaces_measured: int = Field(0, description="Surfaces that answered")
    surfaces_total: int = Field(3, description="Surfaces attempted")
    source: str
    note: Optional[str] = None
