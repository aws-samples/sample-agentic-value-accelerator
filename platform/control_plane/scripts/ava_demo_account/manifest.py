"""The portable manifest: what was read from the live account, in a form safe to inspect.

══════════════════════════════════════════════════════════════════════════════════════════
WHY THE ACCOUNT ID IS TOKENISED RATHER THAN MASKED
══════════════════════════════════════════════════════════════════════════════════════════

The manifest is full of ARNs, and every ARN carries an account id. This repo treats a bare
12-digit account id in any artefact as a leak, and has already had one get past a CLEAN
scanner because it was embedded inside a resource name rather than standing alone.

MASKING WOULD BREAK THE TOOL: a masked ARN cannot be rewritten into a working target ARN,
so the seed step would need the real id from somewhere else anyway. So the manifest
TOKENISES instead -- every occurrence of the source account id becomes `{{SRC_ACCOUNT}}`,
and `rehydrate()` substitutes the TARGET id at seed time. Two properties fall out of that:

  * the manifest cannot leak the source account id, because the id is not in it;
  * an ARN that still names the source account after rehydration is impossible, because
    the source id never survived export. A seeder cannot accidentally point a demo resource
    at a live one.

Region is tokenised the same way and for the same reason: a demo account in a different
region would otherwise inherit `us-east-1` ARNs that resolve to nothing.

══════════════════════════════════════════════════════════════════════════════════════════
WHAT IS DELIBERATELY NOT IN HERE
══════════════════════════════════════════════════════════════════════════════════════════

* SECRET VALUES. `guards.assert_no_secret_reads` makes that checkable. Secret NAMES are
  configuration and are carried; the operator fills the values in the demo account.
* COST EXPLORER DATA. There is no write API for it -- verified against the AWS docs: Cost
  Explorer cannot even be ENABLED via API, current-month data appears ~24h after enabling,
  and it only ever reflects real metered usage. Exporting spend would produce a file whose
  only possible use is fabricating a figure under a Live badge.
* INVOCATION LOG HISTORY. `PutLogEvents` rejects events older than 14 days (AWS API
  reference, verified 2026-11-18), so a 30-day history cannot be written into the demo
  account at all. The `activity` module generates real recent traffic instead.
* CLOUDWATCH METRIC HISTORY. `PutMetricData` accepts timestamps up to two weeks back, but
  points 24h or older "can take at least 48 hours to become available" to
  `GetMetricData` -- so backfilled metrics are not visible in time for a demo anyway.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List

#: The placeholder the source account id is replaced with. Chosen to be obviously a
#: placeholder in any diff and impossible to mistake for an account id.
SRC_ACCOUNT_TOKEN = "{{SRC_ACCOUNT}}"
SRC_REGION_TOKEN = "{{SRC_REGION}}"

#: Manifest format version. Bumped when the shape changes, so a seed run against an older
#: manifest fails loudly instead of half-applying.
MANIFEST_VERSION = 1


@dataclass
class Manifest:
    """One export. `sections` is keyed by exporter name, e.g. `dynamodb`, `guardrails`."""

    version: int = MANIFEST_VERSION
    exported_at: str = ""
    #: Masked, for a human reading the file. NEVER the full id -- see the module docstring.
    source_account_masked: str = ""
    source_region: str = ""
    sections: Dict[str, Any] = field(default_factory=dict)
    #: Things the exporter could not read, NAMED rather than silently absent. A section
    #: missing because a service is not enabled and a section missing because the exporter
    #: crashed are different facts, and a seed run needs to tell them apart.
    gaps: List[Dict[str, str]] = field(default_factory=list)

    def add_gap(self, section: str, reason: str) -> None:
        self.gaps.append({"section": section, "reason": reason})

    def to_json(self) -> str:
        return json.dumps(
            {
                "version": self.version,
                "exported_at": self.exported_at,
                "source_account_masked": self.source_account_masked,
                "source_region": self.source_region,
                "sections": self.sections,
                "gaps": self.gaps,
            },
            indent=2,
            sort_keys=True,
            default=str,
        )


def mask_account(account_id: str) -> str:
    if len(account_id) != 12:
        return account_id
    return f"{account_id[:4]}****{account_id[-4:]}"


def tokenise(obj: Any, source_account: str, source_region: str) -> Any:
    """Replace the source account id and region with tokens, recursively.

    Operates on the STRUCTURE rather than on a serialised blob, so a key or a value nested
    anywhere is covered -- an account id inside an ARN inside a policy document inside a
    DynamoDB item is the realistic case, and a top-level string replace over the whole file
    would also corrupt any legitimate 12-digit number that happened to match.

    The region substitution is bounded to ARN-ish and endpoint-ish contexts on purpose: the
    bare string "us-east-1" appears in prose, tags and model ids where rewriting it would
    be wrong. ARNs and log-group paths are the places a region must follow the target.
    """
    if isinstance(obj, str):
        out = obj.replace(source_account, SRC_ACCOUNT_TOKEN) if source_account else obj
        if source_region:
            # Only inside an ARN or a region-qualified endpoint. `arn:aws:svc:REGION:...`
            out = re.sub(rf"(arn:aws[a-z-]*:[a-z0-9-]*:){re.escape(source_region)}(:)",
                         rf"\1{SRC_REGION_TOKEN}\2", out)
            out = re.sub(rf"\.{re.escape(source_region)}\.amazonaws\.com",
                         f".{SRC_REGION_TOKEN}.amazonaws.com", out)
        return out
    if isinstance(obj, dict):
        return {tokenise(k, source_account, source_region):
                tokenise(v, source_account, source_region) for k, v in obj.items()}
    if isinstance(obj, list):
        return [tokenise(v, source_account, source_region) for v in obj]
    return obj


def rehydrate(obj: Any, target_account: str, target_region: str) -> Any:
    """Substitute the TARGET account and region back in. The inverse of `tokenise`."""
    if isinstance(obj, str):
        return (obj.replace(SRC_ACCOUNT_TOKEN, target_account)
                   .replace(SRC_REGION_TOKEN, target_region))
    if isinstance(obj, dict):
        return {rehydrate(k, target_account, target_region):
                rehydrate(v, target_account, target_region) for k, v in obj.items()}
    if isinstance(obj, list):
        return [rehydrate(v, target_account, target_region) for v in obj]
    return obj


def assert_no_raw_account_id(manifest_json: str, source_account: str) -> None:
    """RAISE if the source account id survived tokenisation anywhere in the manifest.

    The load-bearing check, run at write time. Tokenisation walks a structure, so anything
    the walk missed -- a bytes value, a number, an id embedded with separators -- would
    otherwise reach the file. This repo has had exactly that: a real account id got past a
    clean secret scanner because it sat inside a resource name rather than standing alone.
    """
    if source_account and source_account in manifest_json:
        raise RuntimeError(
            "REFUSED to write the manifest: the source account id survived tokenisation. "
            "Something in the exported structure is not a str/dict/list (bytes? a number?) "
            "and the walk did not reach it."
        )

    # ── the second check, NARROWED TO ACCOUNT-ID POSITIONS ──
    #
    # A first version refused ANY bare 12-digit run, and against the real account it fired
    # on three FALSE POSITIVES, none of them an account id:
    #
    #   ae-637xxxxxx694                                   an audit event id
    #   Amazon-Bedrock-IAM-Role-20260205T111xxxxxx123     a console role name (timestamp)
    #   AmazonSageMakerBedrockModelConsumptionRole-...    an AWS-generated role name
    #
    # A GATE THAT CRIES WOLF ON CORRECT DATA GETS DISABLED, which is this repo's recorded
    # reason for narrowing `reasonInParagraph` after it flagged three innocent files. So
    # this looks only where an account id can actually BE: the 5th field of an ARN, and the
    # handful of keys AWS uses for one. A 12-digit run inside a resource NAME is not an
    # account id and must not be treated as one.
    arn_accounts = set(re.findall(
        r'arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:(\d{12}):', manifest_json))
    keyed_accounts = set(re.findall(
        r'"(?:accountId|AccountId|account_id|Account|OwnerId|owner)"\s*:\s*"(\d{12})"',
        manifest_json))
    foreign = arn_accounts | keyed_accounts
    if foreign:
        raise RuntimeError(
            f"REFUSED to write the manifest: {len(foreign)} account id(s) appear in an ARN "
            f"account field or an account-id key without being tokenised. A rehydrated ARN "
            f"naming another account would wire a demo resource to a live one."
        )


def write_manifest(path: Path, manifest: Manifest, source_account: str) -> Path:
    """Serialise, verify no raw account id survived, then write."""
    manifest.exported_at = datetime.now(timezone.utc).isoformat()
    manifest.source_account_masked = mask_account(source_account)
    blob = manifest.to_json()
    assert_no_raw_account_id(blob, source_account)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(blob.encode("utf-8"))
    return path


def read_manifest(path: Path) -> Manifest:
    data = json.loads(path.read_text(encoding="utf-8"))
    version = data.get("version")
    if version != MANIFEST_VERSION:
        raise RuntimeError(
            f"manifest version {version} is not {MANIFEST_VERSION}. Re-export rather than "
            f"seeding from it: a shape change half-applied is worse than not applying."
        )
    return Manifest(
        version=version,
        exported_at=data.get("exported_at", ""),
        source_account_masked=data.get("source_account_masked", ""),
        source_region=data.get("source_region", ""),
        sections=data.get("sections", {}),
        gaps=data.get("gaps", []),
    )
