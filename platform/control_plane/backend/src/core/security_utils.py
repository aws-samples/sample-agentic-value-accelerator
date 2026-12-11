"""Security utilities for sanitizing sensitive data before frontend exposure.

Centralizes masking / redaction patterns so all govern services apply consistent
protection. Preserves governance utility (correlatable identifiers, severity,
resource types) while removing sensitive specifics (account IDs, full ARNs,
CVEs, IP addresses, internal naming).
"""

from __future__ import annotations

import re

# AWS 12-digit account ID pattern (standalone or in ARN). Digit lookarounds (not \b)
# so IDs adjacent to word chars like '_' are still masked — e.g. "AppTag_123456789012-x"
# — while a 12-digit run inside a longer number is left alone.
_ACCOUNT_ID = re.compile(r"(?<!\d)(\d{12})(?!\d)")

# Full ARN: arn:partition:service:region:account:resource
#
# The account segment is `[^:]*`, NOT `\d{12}`. Two measured reasons, both of which let an
# ARN through verbatim while this pattern insisted on twelve literal digits:
#
#   1. S3 ARNs have an EMPTY account segment - `arn:aws:s3:::sagemaker-us-east-1-<account>`
#      - so `\d{12}` never matched one, and an S3 ARN in an AWS error message survived
#      `mask_arn_in_text` untouched. That shape is not an edge case: AWS bakes the account
#      id into generated bucket names (SageMaker defaults, CDK/CloudFormation asset
#      buckets), so the id rode through inside the RESOURCE NAME.
#   2. An account segment that has ALREADY been masked is not twelve digits either. The
#      documented order is `mask_arn_in_text` BEFORE `mask_account_id` (see
#      `sanitize_error_message`), and inverting it used to be fatal: masking the id first
#      turned the segment into `************`, `\d{12}` stopped matching, and the whole
#      ARN - `assumed-role/<role>/<session>` included - survived into the output. Matching
#      any account segment makes the inverse merely redundant instead of a leak.
#
# Segment-delimited, so for an ordinary ARN the match is byte-identical to what `\d{12}`
# produced: `[^:]*` cannot cross the `:` that ends the account field.
_ARN = re.compile(r"arn:aws[a-z-]*:[^:]+:[^:]*:[^:]*:[^\s]+")

# CVE references (CVE-YYYY-NNNNN).
_CVE = re.compile(r"CVE-\d{4}-\d+", re.IGNORECASE)

# IPv4 addresses.
_IPV4 = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")

# S3 bucket names in paths/URLs.
_S3_BUCKET = re.compile(r"s3://[a-z0-9][a-z0-9.\-]{1,61}[a-z0-9]", re.IGNORECASE)

# Random session suffixes: name-<random hex/alnum 6+> → name-****
_SESSION_SUFFIX = re.compile(r"(-[a-f0-9]{6,})$", re.IGNORECASE)


def mask_account_id(text: str | None) -> str | None:
    """Replace AWS account IDs with ************."""
    if not text:
        return text
    return _ACCOUNT_ID.sub("************", text)


def mask_arn(arn: str | None) -> str | None:
    """Reduce a full ARN to its resource tail, then mask any account id left inside it.

    arn:aws:bedrock:us-east-1:123456789012:evaluation-job/my-job-id
    → my-job-id

    Preserves the meaningful resource identifier while hiding account/region.

    THE SECOND PASS IS NOT BELT-AND-BRACES. Dropping the ARN's account SEGMENT does
    nothing about an account id embedded in the resource NAME, and AWS service conventions
    bake one in routinely - SageMaker default buckets, CDK/CloudFormation asset buckets,
    several generated role names. Two shapes measured live against this account, both of
    which published the real 12-digit id before this pass existed:

      arn:aws:s3:::sagemaker-us-east-1-<account>   S3 ARNs have an EMPTY account segment,
                                                   so there was nothing to strip and the id
                                                   rode through inside the bucket name.
      AmazonSageMakerProvisioning-<account>        a bare resource name, which took the
                                                   non-ARN path and was returned verbatim.

    So the mask runs on BOTH paths. A caller handed an identifier it cannot classify can
    call this and know no account id survives, which is why the pass lives here rather than
    being re-implemented at each of the ~90 call sites (three had already grown their own
    copy). `mask_account_id` is length-preserving and idempotent, so a caller that still
    composes `mask_account_id(mask_arn(x))` is unaffected.

    What it does NOT do is rewrite ARNs found INSIDE free text - that is
    `mask_arn_in_text`, and a non-ARN string that may contain one should go through that
    first. Order matters there and only in one direction; see `_ARN`.
    """
    if not arn:
        return arn
    if not arn.startswith("arn:"):
        # Not an ARN, so there is no segment to reduce - but an account id can still be
        # sitting in the name, and returning it unchanged is how one shipped.
        return mask_account_id(arn)
    # Take the last segment after the final / or :
    tail = arn.rsplit("/", 1)[-1]
    tail = tail.rsplit(":", 1)[-1]
    return mask_account_id(tail)


def mask_arn_in_text(text: str | None) -> str | None:
    """Replace full ARNs in free text with [ARN:resource-tail]."""
    if not text:
        return text

    def _replace(m):
        arn = m.group(0)
        tail = mask_arn(arn)
        return f"[ARN:{tail}]"

    return _ARN.sub(_replace, text)


def mask_aws_error(err: str | None) -> str | None:
    """Mask an AWS/botocore error string for a LOG LINE. A log is not exempt.

    A botocore message routinely quotes the full ARN of the calling principal AND of the
    resource - `User: arn:aws:sts::<account>:assumed-role/<role>/<session> is not
    authorized to perform: <action> on resource: <arn>` - which is why the rule in this
    repo is that every AWS error string reaching a response *or a log* goes through the
    masking helpers. Log sinks are shipped, searched and shared; "it only goes to the log"
    is where three of these leaks were sitting.

    Distinct from `sanitize_error_message`, which is for a RESPONSE: that one additionally
    strips file paths and truncates to 100 characters, which is right for a published
    string and wrong for a log line an operator has to diagnose from. This keeps the full
    message and the AWS error code intact and removes only the identifiers.

    THE ORDER IS LOAD-BEARING AND ONLY WORKS ONE WAY. ARNs first, then bare account ids.
    Run `mask_account_id` first and the ARN's account segment becomes asterisks; the ARN
    pattern then has to tolerate that to still match, and the role and session names
    survive into the output. `_ARN` was widened so the inverse is merely redundant rather
    than a leak, but write it in this order anyway - the widening is a backstop, not a
    licence.
    """
    return mask_account_id(mask_arn_in_text(err))


def mask_identity(ident: str | None) -> str | None:
    """Mask a caller identity for the frontend.

    Preserves governance signal (recognizable role/user name, correlatable
    across events) while redacting sensitive parts (full ARNs, account IDs,
    random STS session suffixes).

    Rules:
    - Reduce full ARN/path to its last segment (role name / session name).
    - Mask trailing random tokens: name-<random> → name-****
    - Plain IAM usernames pass through, minus any embedded account id.

    The account-id pass runs LAST, and that order is load-bearing in the opposite direction
    to `_ARN`'s: the random-token test is `any(c.isdigit())`, so masking first would turn a
    12-digit session suffix into asterisks, the test would stop firing, and the suffix would
    be published as if it were a role name. Deciding first and masking second keeps both.

    Without the pass this leaked the same way `mask_arn` did. `AmazonSageMakerProvisioning-
    <account>` happened to be caught by the random-token rule, but
    `sagemaker-us-east-1-<account>-x` was not (the trailing token is one character, so the
    rule declines) and neither was `<role>-<account>-<session>`, where only the session was
    masked and the id sat in `parts[0]`.
    """
    if not ident:
        return ident
    # Reduce a full ARN / path to its last segment (role name / session name).
    tail = ident.rsplit("/", 1)[-1].rsplit(":", 1)[-1]
    # Mask a trailing random token: name-<random> → name-****
    parts = tail.rsplit("-", 1)
    if len(parts) == 2 and len(parts[1]) >= 6 and any(c.isdigit() for c in parts[1]):
        return f"{mask_account_id(parts[0])}-****"
    return mask_account_id(tail)


def mask_cve(text: str | None) -> str | None:
    """Replace CVE identifiers with [CVE-REDACTED]."""
    if not text:
        return text
    return _CVE.sub("[CVE-REDACTED]", text)


def mask_ip(text: str | None) -> str | None:
    """Replace IPv4 addresses with [IP-REDACTED]."""
    if not text:
        return text
    return _IPV4.sub("[IP-REDACTED]", text)


def mask_s3_bucket(text: str | None) -> str | None:
    """Replace S3 bucket URIs with s3://[bucket]."""
    if not text:
        return text
    return _S3_BUCKET.sub("s3://[bucket]", text)


def sanitize_finding_title(title: str | None, max_len: int = 150) -> str | None:
    """Sanitize a security finding title for frontend display.

    Removes CVEs, IPs, ARNs, account IDs, S3 buckets. Preserves the nature of
    the finding (severity, resource type, issue category) while removing
    specifics that aid reconnaissance.
    """
    if not title:
        return title
    out = title
    out = mask_arn_in_text(out)
    out = mask_cve(out)
    out = mask_ip(out)
    out = mask_s3_bucket(out)
    out = mask_account_id(out)
    return out[:max_len] if len(out) > max_len else out


def sanitize_error_message(err: str | None, max_len: int = 100) -> str | None:
    """Sanitize an error message for frontend exposure.

    Strips sensitive details (paths, ARNs, account IDs) to prevent information
    disclosure through error responses.
    """
    if not err:
        return err
    out = err
    out = mask_arn_in_text(out)
    out = mask_account_id(out)
    # Remove file paths that might leak internal structure.
    out = re.sub(r"(/[a-zA-Z0-9_\-./]+)+", "[path]", out)
    return out[:max_len] if len(out) > max_len else out


def mask_budget_name(name: str | None) -> str | None:
    """Mask a budget name to hide internal organizational structure.

    Keeps first word + initial of subsequent words:
    'DevOps-AI-Agent-Development' → 'DevOps-A-A-D'
    """
    if not name:
        return name
    parts = re.split(r"[-_\s]+", name)
    if len(parts) <= 1:
        return name
    return f"{parts[0]}-" + "-".join(p[0].upper() if p else "" for p in parts[1:])


def mask_log_group(log_group: str | None) -> bool:
    """Return whether logging is enabled rather than exposing the log group name."""
    return bool(log_group)
