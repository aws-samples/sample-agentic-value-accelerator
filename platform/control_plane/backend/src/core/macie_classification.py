"""ONE classifier for Amazon Macie sensitive-data detections.

WHY THIS MODULE EXISTS. Two services classified the same Macie detections two
different ways and rendered the results on the same page:

  * `govern_macie_service.py` classified from Macie's OWN
    `sensitiveData[].category` (`_detection_class`) and from the finding type
    suffix (`_finding_type_class`).
  * `govern_data_sensitivity_service.py` read `sd["category"]` into a local and
    never used it, classifying instead by substring match on the detection TYPE
    NAME, with a Credentials keyword list of PASSWORD / SECRET / API_KEY / TOKEN /
    CREDENTIAL.

MEASURED CONSEQUENCE (by me, 2026-11-02, via a paginated
`macie2:list_managed_data_identifiers` in us-east-1 — 166 identifiers, 1 page,
loop ran to an absent nextToken). Macie publishes exactly 9 identifiers in the
CREDENTIALS category:

    AWS_CREDENTIALS, GCP_API_KEY, HTTP_BASIC_AUTH_HEADER, JSON_WEB_TOKEN,
    OPENSSH_PRIVATE_KEY, PGP_PRIVATE_KEY, PKCS, PUTTY_PRIVATE_KEY,
    STRIPE_CREDENTIALS

FIVE of those nine — HTTP_BASIC_AUTH_HEADER, OPENSSH_PRIVATE_KEY,
PGP_PRIVATE_KEY, PKCS, PUTTY_PRIVATE_KEY — match none of the old keywords, so a
leaked private key was filed "Other" (grey, unremarkable) by one card while the
sibling card on the same page filed the same finding "Credentials" from the
authoritative category. A disagreement between two cards is worse than either
answer alone: the reader cannot tell which to act on.

THE RULE THIS MODULE ENFORCES. `sensitiveData[].category` is Macie's own verdict
and it is the classifier. The detection type name is used for ONE documented
refinement and nothing else (see PHI below). When the category is absent or is
not a value Macie publishes, the detection is UNCLASSIFIED — it is excluded from
any chart and its count disclosed, never defaulted into a reassuring or a
residual bucket. `None` is the return value for that, and `None` is not "Other".

THE CATEGORY ENUM IS CLOSED AND VERIFIED. Four values, read out of the installed
botocore macie2 model (shape `SensitiveDataItemCategory`,
macie2/2020-01-01/service-2.json.gz): FINANCIAL_INFORMATION,
PERSONAL_INFORMATION, CREDENTIALS, CUSTOM_IDENTIFIER. Every member of
`SensitiveDataItem` is OPTIONAL (the shape declares no `required` list), which is
why the absent-category arm is a real arm and not defensive decoration.

PHI IS A REFINEMENT INSIDE PERSONAL_INFORMATION, NOT AN INFERENCE OVER IT.
Macie has no PHI category; its own documentation for `category` says
PERSONAL_INFORMATION covers "personal health information, such as health
insurance identification numbers" alongside ordinary PII. Splitting PHI out is
therefore a refinement WITHIN a Macie verdict, and it is applied only when Macie
already said PERSONAL_INFORMATION. It is never applied to CUSTOM_IDENTIFIER,
whose names are customer-authored and would make keyword matching a guess about
someone else's naming scheme.

THE OLD PHI KEYWORD LIST WAS HALF DEAD AND MISSED THREE REAL IDENTIFIERS, which
is exactly what you get from a list written from memory instead of from the API.
Checked against the 166 live identifier ids:

  dead (match nothing Macie publishes): NPI, DEA_, HCPCS, MEDICAID, PATIENT,
      DIAGNOSIS, PRESCRIPTION
  missed (filed PII when they are health identifiers): UK_NHS_NUMBER,
      USA_NATIONAL_PROVIDER_IDENTIFIER (the real NPI id spells it out),
      USA_NATIONAL_DRUG_CODE

`PHI_IDENTIFIERS` below is therefore the measured exact set, and
`PHI_KEYWORDS` is a deliberately small forward-compatibility net for identifiers
AWS adds after this was measured. Exact first, keywords second.
"""

from __future__ import annotations

from typing import Optional

# Returned by nothing here — this is the LABEL a caller uses when
# `detection_class` returns None, so the two services spell it the same way.
UNCLASSIFIED = "Unclassified"

# Macie's four published categories -> AVA's display class. The labels match
# `govern_macie_service._FINDING_TYPE_CLASS` on purpose: the two cards sit on one
# page and a reader comparing them must be comparing the same vocabulary.
MACIE_CATEGORY_CLASS: dict[str, str] = {
    "PERSONAL_INFORMATION": "PII",
    "FINANCIAL_INFORMATION": "PCI/Financial",
    "CREDENTIALS": "Credentials",
    "CUSTOM_IDENTIFIER": "Custom",
}

# NOT in the enum as of the verification above. Kept because they are
# unambiguous if AWS ever widens it, and because dropping a mapping is a silent
# reclassification. A value that reaches neither table is UNCLASSIFIED, not
# "Other".
CATEGORY_ALIASES: dict[str, str] = {
    "PERSONAL_IDENTIFICATION": "PII",
    "PERSONAL_HEALTH_INFORMATION": "PHI",
    "PROTECTED_HEALTH_INFORMATION": "PHI",
}

# Measured exact set: every PERSONAL_INFORMATION identifier that is a health
# identifier, from the live 166-identifier list (2026-11-02, us-east-1).
PHI_IDENTIFIERS: frozenset[str] = frozenset({
    "CANADA_HEALTH_NUMBER",
    "EUROPEAN_HEALTH_INSURANCE_CARD_NUMBER",
    "FINLAND_EUROPEAN_HEALTH_INSURANCE_NUMBER",
    "FRANCE_HEALTH_INSURANCE_NUMBER",
    "MEDICAL_DEVICE_UDI",
    "UK_NHS_NUMBER",
    "USA_HEALTHCARE_PROCEDURE_CODE",
    "USA_HEALTH_INSURANCE_CLAIM_NUMBER",
    "USA_MEDICARE_BENEFICIARY_IDENTIFIER",
    "USA_NATIONAL_DRUG_CODE",
    "USA_NATIONAL_PROVIDER_IDENTIFIER",
    "US_DRUG_ENFORCEMENT_AGENCY_NUMBER",
})

# Forward-compatibility net only. Every entry here matches at least one live id
# today, so none of them is dead weight; the exact set above is what actually
# does the work.
PHI_KEYWORDS: tuple[str, ...] = (
    "HEALTH",     # 6 live ids
    "MEDICAL",    # MEDICAL_DEVICE_UDI
    "MEDICARE",   # USA_MEDICARE_BENEFICIARY_IDENTIFIER
    "NHS",        # UK_NHS_NUMBER
    "DRUG",       # USA_NATIONAL_DRUG_CODE, US_DRUG_ENFORCEMENT_AGENCY_NUMBER
)

# One palette, so a class is the same colour on both cards.
#
# There is deliberately no "Public" key and there never may be: "Macie reported
# no findings" is a measurement, "this data is public" is a classification nobody
# performed, and a reassuring emerald slice built out of the former is the
# fabrication this whole area was rewritten to kill.
#
# "Other" survives only as a `.get` fallback for a class string that is not a
# classification result (`_finding_type_class` still produces it from a finding
# TYPE suffix). `detection_class` cannot return it.
CLASS_COLORS: dict[str, str] = {
    "PII": "#8b5cf6",            # violet
    "PHI": "#ef4444",            # red
    "PCI/Financial": "#f59e0b",  # amber
    "Credentials": "#dc2626",    # red-600
    "Custom": "#3b82f6",         # blue
    "Multiple": "#0ea5e9",       # cyan
    "Other": "#94a3b8",          # slate
}


def detection_class(category: Optional[str], det_type: Optional[str] = None) -> Optional[str]:
    """Classify ONE Macie detection from Macie's own category.

    Returns a `CLASS_COLORS` key, or **None** when Macie did not say — which the
    caller must treat as UNCLASSIFIED (excluded and disclosed), never as "Other"
    and never as a zero.

    `det_type` is consulted for exactly one thing: splitting PHI out of
    PERSONAL_INFORMATION, which is a refinement inside a verdict Macie already
    gave. It is ignored for every other category.
    """
    cat = (category or "").strip().upper()
    if not cat:
        return None
    cls = MACIE_CATEGORY_CLASS.get(cat) or CATEGORY_ALIASES.get(cat)
    if cls is None:
        return None
    if cls == "PII" and is_phi_identifier(det_type):
        return "PHI"
    return cls


def is_phi_identifier(det_type: Optional[str]) -> bool:
    """True when this managed-data-identifier id is a health identifier.

    Exact measured set first; a short keyword net second for ids added after the
    set was measured.
    """
    dt = (det_type or "").strip().upper()
    if not dt:
        return False
    if dt in PHI_IDENTIFIERS:
        return True
    return any(k in dt for k in PHI_KEYWORDS)


def class_color(cls: Optional[str]) -> str:
    """Palette lookup that cannot KeyError, with slate as the only fallback."""
    return CLASS_COLORS.get(cls or "", CLASS_COLORS["Other"])
