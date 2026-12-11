"""aws_errors — one definition of "which AWS error was that".

WHY THIS EXISTS. Three services had already grown their own private `_err_code`:

    services/govern_agentcore_service.py:266
    services/govern_assurance_reads.py:174
    services/govern_automated_reasoning_service.py:129

Adding a fourth copy is the shape `core/model_pricing.py` was created to end - three
per-1K rate tables that disagreed, where the same model cost 3x more depending on which
service answered. An error classifier is lower stakes than a rate table, but it drifts the
same way: one copy learns to fall back to the exception type, another does not, and two
surfaces then describe the same AccessDenied differently.

So new code uses this. **The three existing copies are deliberately NOT migrated in the
change that introduced this file** - that would touch three unrelated services in a commit
about cost controls, and a refactor bundled into a feature is how a regression gets
attributed to the wrong thing. They should migrate; this is the target.

CLASSIFY FROM THE CODE, NEVER THE MESSAGE. Message text is unstable across services and
regions; the code is contractual. That reasoning is the same as the copies above and as
`govern_data_source_probes`, which owns the DENIAL_CODES set.
"""

from __future__ import annotations

import re

#: Phrases that mark an `AccessDeniedException` as a SERVICE-level refusal rather than a
#: missing IAM grant. Matched against the error MESSAGE, which contradicts this module's
#: own "classify from the code, never the message" rule - deliberately, because the CODE
#: is identical in both cases and the message is the only thing that differs at all.
#:
#: The constraint that makes message matching safe here is the same one
#: `govern_data_source_probes._NOT_ENABLED_HINTS` states: a match may only ever move a
#: refusal from one non-green classification to another non-green one. It can never
#: promote anything to "measured", so a false match costs precision in a remediation
#: hint, never correctness in a count.
#:
#: THIS TUPLE IS A DELIBERATE PARTIAL DUPLICATE of `_NOT_ENABLED_HINTS` in
#: `services/govern_data_source_probes.py`, and the duplication is enforced in one
#: direction by `tests/test_govern_cspm_standards.py::
#: test_service_refusal_hints_are_a_subset_of_the_probe_hints`. `core` must not import a
#: service, and migrating the probe registry's copy into here is a refactor of a
#: 1500-line shared module that does not belong in a feature change - the same reasoning
#: this file's docstring already gives for not migrating the three `_err_code` copies.
#: The probe tuple is the superset; every anchor here must also be there, so the two
#: cannot silently disagree about a shared phrase.
SERVICE_REFUSAL_HINTS = (
    "not enabled",
    "not subscribed",
    "no such subscription",
    "must enable",
    # Measured live 2026-11-21 on securitylake:ListDataLakes, and the proof is what makes
    # this the canonical anchor: the SAME call run as an `AdministratorAccess` principal
    # returns the IDENTICAL message. An Admin principal cannot be missing an IAM action,
    # so no policy edit can fix it.
    #
    # "your account" IS the discriminator. An IAM denial names the PRINCIPAL and the
    # ACTION; a service refusal talks about the account and names no action. Anchoring on
    # the shorter "is not authorized to perform this operation" would be wrong - that
    # substring also appears inside IAM-shaped messages, and the demotion would then hide
    # real IAM gaps behind an `enable-service` hint.
    "your account is not authorized to perform this operation",
)

#: An IAM denial names the principal AND the action:
#:   "User: arn:aws:sts::<account>:assumed-role/<role>/<session> is not authorized to
#:    perform: securityhub:GetAdhocInsightResults"
#: The colon after "perform" is load-bearing - it is what separates this from the service
#: refusal above, which ends the sentence at "this operation".
_IAM_DENIAL_SHAPE = re.compile(
    r"is\s+not\s+authorized\s+to\s+perform\s*:\s*[a-z0-9-]+:[A-Za-z0-9]+"
)

#: Refusal classifications. `remediation` strings match the vocabulary
#: `govern_data_source_probes` already publishes, so a surface can render either source's
#: hint with one mapping.
REFUSAL_IAM = "iam"
REFUSAL_SERVICE = "service"
REFUSAL_UNKNOWN = "unknown"

_DENIAL_CODES = frozenset({
    "AccessDenied",
    "AccessDeniedException",
    "AuthorizationError",
    "UnauthorizedException",
    "UnauthorizedOperation",
})


def classify_refusal(error_code: str | None, message: str | None) -> tuple[str, str]:
    """`(kind, remediation)` for a refused AWS read. Never raises.

    `kind` is one of `REFUSAL_IAM` / `REFUSAL_SERVICE` / `REFUSAL_UNKNOWN`, and
    `remediation` is `"grant-iam"` / `"enable-service"` / `"none"`.

    WHAT THIS DOES AND DOES NOT ESTABLISH, because the distinction is the whole reason it
    exists. An `AccessDeniedException` does NOT imply an IAM gap. This repo has a measured
    case - `securitylake:ListDataLakes` - where an `AdministratorAccess` principal
    received the identical denial, which proves no IAM change could have helped, and the
    `grant-iam` hint the tile carried was worse than no hint at all: the grant changes
    nothing and suspicion then falls on the policy rather than on the hint.

    So this reports what the message SHAPE says, and that is a weaker claim than "the
    grant is missing". `REFUSAL_IAM` means "AWS named a principal and an action", which is
    the only evidence available without a second `iam:SimulatePrincipalPolicy` call.

    THE KNOWN FALSE POSITIVE, measured by me on 2026-11-30 against the demo account, and
    recorded here rather than papered over: `securityhub:GetFindingStatisticsV2` returns
    `AccessDeniedException` with
    `"User: arn:...:assumed-role/Admin/... is not authorized to perform:
    securityhub:GetAdhocInsightResults"` - fully IAM-shaped, naming principal and action -
    to a principal holding `AdministratorAccess`. That is a Security Hub V2 feature the
    account has not enabled, not a policy gap. `REFUSAL_IAM` is therefore the *shape*, and
    a caller must not render it as "your policy is missing this action".
    """
    code = (error_code or "").strip()
    text = message or ""
    if code and code not in _DENIAL_CODES:
        return REFUSAL_UNKNOWN, "none"
    lowered = text.lower()
    if any(hint in lowered for hint in SERVICE_REFUSAL_HINTS):
        return REFUSAL_SERVICE, "enable-service"
    if _IAM_DENIAL_SHAPE.search(text):
        return REFUSAL_IAM, "grant-iam"
    if code in _DENIAL_CODES:
        # Denied, but the message names neither a principal+action nor an enablement
        # phrase. Guessing either way is how a wrong remediation ships, so neither is
        # offered.
        return REFUSAL_UNKNOWN, "none"
    return REFUSAL_UNKNOWN, "none"


def err_code(err: BaseException) -> str:
    """The structured AWS error code, or `''` when the exception does not carry one.

    `''` rather than None so a caller can treat it as a string without a guard. But note
    the trap that caused a real defect: `''` is FALSY while not being None, so a sentinel
    of `if code is None` behaves differently from `if not code`. A failed read once blocked
    a write correctly while suppressing the explanation, because the code was `''`.

    **Use `err_label` when the value is going into a human-readable note**, so an
    exception without a structured code still names something.
    """
    response = getattr(err, "response", None)
    if not isinstance(response, dict):
        return ""
    error = response.get("Error")
    if not isinstance(error, dict):
        return ""
    return error.get("Code", "") or ""


def err_label(err: BaseException) -> str:
    """A non-empty label for any exception: the AWS code, else the exception type name.

    For every message a human reads. `err_code` alone can return `''`, which produces
    notes like "describe_budgets failed ()" - technically accurate and useless. This
    guarantees the note names something a reader can search for.
    """
    return err_code(err) or type(err).__name__
