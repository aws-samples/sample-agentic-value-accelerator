"""Accounting gate over `ComplianceFramework` and the four tables keyed by it.

WHY THIS FILE EXISTS. Adding a member to `ComplianceFramework` is one line, and NOTHING in
the app fails if you stop there. Every read of the framework-keyed tables is `.get(fw, ...)`
with a fallback, so an un-enrolled member reaches the API as a 200 with `control_count: 0`,
`description: ""`, `coverage_percentage: 0.0` and an auditor-facing export statement reading
"covering 0 of 0 controls ... (0.0% coverage)". None of that is an error; all of it is a
claim. The failure mode is a surface drawing a red 0% dial for a framework nobody assessed.

So the property asserted here is an ACCOUNTING IDENTITY rather than a cardinality pin:
every enum member is in exactly one of {mapped, deliberately unmapped}, and carries a
display name and a non-empty description either way. A cardinality pin (`== 8`) would
freeze today's count and still let a new member ship un-enrolled, which is the actual
defect.

MUTATIONS THIS FILE IS GRADED AGAINST (all confirmed RED before it was trusted, 2026-11-30):
  1. add an enum member and nothing else            -> test_every_framework_is_either_mapped_or_declared_unmapped
  2. remove a FRAMEWORK_DISPLAY_NAMES entry         -> test_every_framework_has_a_display_name
  3. remove a `_get_framework_description` entry    -> test_every_framework_has_a_nonempty_description
  4. enrol a framework in BOTH tables               -> test_every_framework_is_either_mapped_or_declared_unmapped
  5. register an empty list in FRAMEWORK_MAPPINGS   -> test_no_framework_is_mapped_to_an_empty_control_set
  6. file a ControlMapping under the wrong key      -> test_every_control_mapping_is_filed_under_its_own_framework
  7. flip `mapped=False` to `True` on the zero path -> test_an_unmapped_framework_reports_itself_unmapped
  8. restore the coverage-claiming attestation      -> test_an_unmapped_export_asserts_no_coverage
  9. drop the CRI disambiguation from the name      -> test_the_cri_profile_is_distinguished_from_the_cri_fs_ai_rmf
"""

from __future__ import annotations

import pytest

from models.govern_compliance_evidence import (
    FRAMEWORK_DISPLAY_NAMES,
    ComplianceFramework,
)
from services.govern_compliance_evidence_service import (
    FRAMEWORK_MAPPINGS,
    UNMAPPED_FRAMEWORKS,
    GovernComplianceEvidenceService,
)

ALL_FRAMEWORKS = list(ComplianceFramework)


@pytest.fixture(scope="module")
def service() -> GovernComplianceEvidenceService:
    return GovernComplianceEvidenceService(region="us-east-1")


# ───────────────────────── the accounting identity ─────────────────────────


def test_every_framework_is_either_mapped_or_declared_unmapped() -> None:
    """The identity. Exactly one of the two tables claims each framework.

    `.get(fw, [])` everywhere means "in neither table" is silent, and a framework in BOTH
    would have a stated reason for being unmapped while actually carrying mappings - a
    comment that contradicts the code it sits beside.
    """
    mapped = {fw for fw, rows in FRAMEWORK_MAPPINGS.items() if rows}
    unmapped = set(UNMAPPED_FRAMEWORKS)

    in_neither = set(ALL_FRAMEWORKS) - mapped - unmapped
    assert not in_neither, (
        "These frameworks have no control mappings and no recorded reason: "
        f"{sorted(f.value for f in in_neither)}. Either add ControlMapping rows to "
        "FRAMEWORK_MAPPINGS, or enrol the framework in UNMAPPED_FRAMEWORKS with the reason "
        "it carries none. Leaving it out makes the API publish an unexplained 0%."
    )

    in_both = mapped & unmapped
    assert not in_both, (
        f"{sorted(f.value for f in in_both)} are in BOTH FRAMEWORK_MAPPINGS and "
        "UNMAPPED_FRAMEWORKS. Remove the UNMAPPED_FRAMEWORKS entry once a framework is "
        "mapped, or its stated reason contradicts its own control set."
    )

    # Stale-entry direction: a reason for a framework that no longer exists.
    orphans = unmapped - set(ALL_FRAMEWORKS)
    assert not orphans, f"UNMAPPED_FRAMEWORKS names non-members: {orphans}"


def test_no_framework_is_mapped_to_an_empty_control_set() -> None:
    """An empty list registered in FRAMEWORK_MAPPINGS evades the identity above.

    `{fw for fw, rows in ... if rows}` would not count it as mapped, but a reader of
    FRAMEWORK_MAPPINGS sees the key present and concludes it is handled. Empty means
    UNMAPPED_FRAMEWORKS, and nothing else.
    """
    empty = [fw.value for fw, rows in FRAMEWORK_MAPPINGS.items() if not rows]
    assert not empty, (
        f"{empty} are registered in FRAMEWORK_MAPPINGS with an empty control set. Move "
        "them to UNMAPPED_FRAMEWORKS with a reason instead."
    )


def test_every_framework_has_a_display_name() -> None:
    """`FRAMEWORK_DISPLAY_NAMES.get(fw, fw.value)` renders the raw slug on a miss.

    "nist-sp-800-53-r5" as a framework's human name looks like a data bug to a user and
    like a satisfied field to a type checker, so the omission has to fail here.
    """
    missing = [fw.value for fw in ALL_FRAMEWORKS if fw not in FRAMEWORK_DISPLAY_NAMES]
    assert not missing, f"No FRAMEWORK_DISPLAY_NAMES entry for: {missing}"

    orphans = {fw for fw in FRAMEWORK_DISPLAY_NAMES} - set(ALL_FRAMEWORKS)
    assert not orphans, f"FRAMEWORK_DISPLAY_NAMES names non-members: {orphans}"

    blank = [fw.value for fw in ALL_FRAMEWORKS if not FRAMEWORK_DISPLAY_NAMES[fw].strip()]
    assert not blank, f"Blank display name for: {blank}"


@pytest.mark.parametrize("framework", ALL_FRAMEWORKS, ids=lambda f: f.value)
def test_every_framework_has_a_nonempty_description(
    framework: ComplianceFramework, service: GovernComplianceEvidenceService
) -> None:
    """`_get_framework_description` returns "" for an unknown framework.

    The frontend types this field as a non-optional string, so "" renders as a description
    that exists and says nothing - indistinguishable from a framework whose description is
    genuinely short.
    """
    description = service._get_framework_description(framework)
    assert description.strip(), (
        f"{framework.value} has no description. Add one to _get_framework_description; an "
        "empty string reaches the frontend as a satisfied field."
    )


def test_every_control_mapping_is_filed_under_its_own_framework() -> None:
    """A ControlMapping carries its own `framework`, so the dict key can disagree with it.

    This is a copy-paste defect with a compliance consequence: a mapping filed under the
    wrong key credits one framework's control to another framework's coverage figure, and
    the row still renders correctly because the surface reads `mapping.control_id`.
    """
    mismatched = [
        (key.value, mapping.framework.value, mapping.control_id)
        for key, rows in FRAMEWORK_MAPPINGS.items()
        for mapping in rows
        if mapping.framework is not key
    ]
    assert not mismatched, (
        "These ControlMapping rows are filed under a framework that is not their own "
        f"(key, mapping.framework, control_id): {mismatched}"
    )


def test_no_control_mapping_exists_for_a_declared_unmapped_framework() -> None:
    """The anti-fabrication property, stated over the data rather than over a comment.

    UNMAPPED_FRAMEWORKS exists because a crosswalk nobody verified is worse than a gap. If
    a mapping ever appears for one of these frameworks, the reason beside it has become a
    false statement - and the whole point of the entry is that AVA is NOT claiming to
    assess the instrument.
    """
    for framework in UNMAPPED_FRAMEWORKS:
        rows = FRAMEWORK_MAPPINGS.get(framework, [])
        assert not rows, (
            f"{framework.value} is declared unmapped but carries {len(rows)} ControlMapping "
            "rows. If the instrument's control text has now been read, delete the "
            "UNMAPPED_FRAMEWORKS entry in the same change."
        )


# ───────────────────── what the surfaces are told ─────────────────────


@pytest.mark.parametrize("framework", sorted(UNMAPPED_FRAMEWORKS), ids=lambda f: f.value)
def test_an_unmapped_framework_reports_itself_unmapped(
    framework: ComplianceFramework, service: GovernComplianceEvidenceService
) -> None:
    """`mapped=False` is the only thing separating "not assessed" from "assessed, 0%".

    Without it the payload for an unmapped framework is byte-identical to a fully-mapped
    framework whose every control failed collection.
    """
    coverage = service.get_framework_coverage(framework)

    assert coverage.mapped is False
    assert coverage.unmapped_reason, (
        f"{framework.value} reports mapped=False with no reason, so a reader is told the "
        "zeros mean nothing but not why."
    )
    # The zeros are still zeros - this gate is about their LABEL, not their value.
    assert coverage.total_controls == 0
    assert coverage.coverage_percentage == 0.0


@pytest.mark.parametrize(
    "framework",
    sorted(fw for fw, rows in FRAMEWORK_MAPPINGS.items() if rows),
    ids=lambda f: f.value,
)
def test_a_mapped_framework_reports_itself_mapped(
    framework: ComplianceFramework, service: GovernComplianceEvidenceService
) -> None:
    """The other direction, so `mapped` cannot be hardcoded False and pass the suite."""
    coverage = service.get_framework_coverage(framework)

    assert coverage.mapped is True
    assert coverage.unmapped_reason is None
    assert coverage.total_controls == len(FRAMEWORK_MAPPINGS[framework])


def test_the_framework_list_carries_the_mapped_flag_with_the_count(
    service: GovernComplianceEvidenceService,
) -> None:
    """`control_count: 0` alone is ambiguous; the list endpoint must disambiguate it.

    This is the payload behind the "Supported frameworks" cards, which render the count
    verbatim. Asserted over the real response rather than the tables so a change that
    stops populating the field is caught.
    """
    rows = {row["id"]: row for row in service.list_frameworks().frameworks}

    assert set(rows) == {fw.value for fw in ALL_FRAMEWORKS}, (
        "The frameworks endpoint does not enumerate the enum exactly."
    )

    for framework in ALL_FRAMEWORKS:
        row = rows[framework.value]
        expected_mapped = bool(FRAMEWORK_MAPPINGS.get(framework, []))
        assert row["mapped"] is expected_mapped, framework.value
        assert row["control_count"] == len(FRAMEWORK_MAPPINGS.get(framework, []))
        # Every zero-count row must explain itself.
        if row["control_count"] == 0:
            assert row["unmapped_reason"], (
                f"{framework.value} reports 0 controls with no reason attached."
            )


@pytest.mark.parametrize("framework", sorted(UNMAPPED_FRAMEWORKS), ids=lambda f: f.value)
def test_an_unmapped_export_asserts_no_coverage(
    framework: ComplianceFramework, service: GovernComplianceEvidenceService
) -> None:
    """The attestation statement is the string most likely to leave the payload.

    It gets copied into auditor documents, where `mapped: false` in a sibling field does
    not travel with it. So the coverage CLAIM has to be absent from the prose itself, not
    merely contradicted elsewhere in the response.
    """
    statement = service.export_evidence(framework).attestation_statement

    assert "0 of 0 controls" not in statement, (
        "The export asserts coverage over an estate of zero controls. An unmapped "
        f"framework must not produce a coverage claim.\nStatement: {statement}"
    )
    assert "0.0% coverage" not in statement
    assert "NO COVERAGE IS ASSERTED OR DENIED" in statement, (
        "The unmapped export must say outright that no coverage is claimed, or a reader "
        f"infers one from the zeros.\nStatement: {statement}"
    )
    # The reason must travel with the statement for the same reason the disclaimer does.
    assert UNMAPPED_FRAMEWORKS[framework][:40] in statement


# ───────────────── the recorded conflation this must not repeat ─────────────────


def test_the_cri_profile_is_distinguished_from_the_cri_fs_ai_rmf() -> None:
    """`cri-profile` and the catalog's `cri-fs-ai-rmf` are two different CRI publications.

    Merging them is a RECORDED DEFECT: a surface called the Financial Services AI RMF a
    "Risk Profile", and that conflation is what produced its wrong organisation name and an
    invented cloud-hosting emphasis. The two ids now ship in one product, on surfaces that
    read both, so the distinction has to be in the rendered NAME - a comment does not reach
    the screen.
    """
    display = FRAMEWORK_DISPLAY_NAMES[ComplianceFramework.CRI_PROFILE]

    assert "cri-fs-ai-rmf" in display.lower() or "fs ai rmf" in display.lower(), (
        "The CRI Profile's display name does not distinguish it from the CRI FS AI RMF. "
        f"Got: {display!r}. These are separate instruments and the product renders both."
    )
    # And the reason must not quietly become an AI-framework claim.
    reason = UNMAPPED_FRAMEWORKS[ComplianceFramework.CRI_PROFILE]
    assert "cri-fs-ai-rmf" in reason, (
        "The CRI Profile's unmapped reason should name the instrument it is NOT."
    )


def test_the_two_new_frameworks_are_absent_from_the_compliance_catalog() -> None:
    """These were added HERE and not to the 15-framework catalog, deliberately.

    The catalog is AVA's regulatory-scope vocabulary and the source of
    `core.use_case_declarations.REGULATORY_FRAMEWORKS`, so a term in it becomes something
    an operator can declare a use case "in scope of". Neither instrument has had its
    controls read, so neither can carry catalog controls, and a catalog framework with no
    controls would report a 0/0 estate on the Compliance Center.

    This also pins the id spellings against the catalog so a future catalog addition cannot
    silently create a second spelling of either instrument - the failure recorded for
    `osfi-e-23` / `osfi-e23`.
    """
    from core.compliance_catalog import CATALOG_FRAMEWORK_META

    for framework in (
        ComplianceFramework.NIST_SP_800_53_R5,
        ComplianceFramework.CRI_PROFILE,
    ):
        assert framework.value not in CATALOG_FRAMEWORK_META, (
            f"{framework.value} is now in the compliance catalog as well as the Evidence "
            "Chain enum. Decide which surface owns it: two framework lists answering with "
            "different control counts under one id is the defect core/compliance_catalog.py "
            "exists to prevent."
        )

    # The near-miss that must stay distinct.
    assert "cri-fs-ai-rmf" in CATALOG_FRAMEWORK_META, (
        "The catalog no longer carries cri-fs-ai-rmf, so the disambiguation asserted above "
        "is now describing an instrument this product does not model. Re-check both."
    )
