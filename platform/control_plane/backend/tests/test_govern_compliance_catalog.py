"""The two compliance control catalogs must not be able to drift apart again.

THE DEFECT THIS FILE EXISTS FOR
-------------------------------
The Compliance Center had two hand-maintained control catalogs:

  - ``COMPLIANCE_CENTER_FRAMEWORKS`` in
    ``frontend/src/components/govern/mockData.ts`` - 15 frameworks, 826 controls with ids,
    labels and section citations. The checklist a user actually reads, and the source of
    the ``control_id`` an attestation is stored under.
  - ``FRAMEWORK_META`` in ``api/routes/govern_compliance.py`` - the same 15 framework ids
    with ``total_controls`` written out as integers, totalling 301.

They disagreed on counts (``nist-ai-rmf`` 15 vs 62, ``cri-fs-ai-rmf`` 45 vs 274) and on
control IDS. ``total_controls`` is the denominator of ``coverage_pct`` / ``assessed_pct``,
so the module reported two estate sizes for one estate.

The fix made the frontend catalog authoritative and this side derived, through the
generated artifact ``src/data/compliance_catalog.json``. These tests are the half of the
anti-drift gate that lives on this side; the other half is
``frontend/src/tests/test_compliance_catalog_drift.test.ts``, which re-runs the derivation
and compares it byte-for-byte with the artifact.

WHAT IS PINNED, AND WHY EACH ONE WOULD OTHERWISE ROT
----------------------------------------------------
1. ``FRAMEWORK_META`` is exactly the catalog plus the three alias ids - no extra entry, no
   missing one, no count that is not a real control count. A reintroduced literal fails.
2. The WRITE GATE still admits every framework id that was registered before the change.
   ``FRAMEWORK_META`` membership is what the attestation PUT checks, so an id dropped here
   404s a write that used to succeed. The 18 ids are listed as data on purpose: deriving
   the expectation from the same dict under test would assert nothing.
3. The 24 attestations actually stored on the live backend still resolve exactly as they
   did - the 14 that worked keep working, and the 10 that did not are named individually
   rather than being allowed to quietly change in either direction.
4. The CONTROL ID CONTRACT in ``services/govern_compliance_service.py``: every control id
   the auto-detector writes exists in the catalog, with one documented exception. That
   contract has been a comment since 2026-09-14 and nothing enforced it.
5. Statuses are NOT in the artifact. A control status in the source catalog is a seeded
   literal, and serving one from this side would dress reference data as an assessment.
6. Alias entries cannot be given a different name from their canonical twin. That used to
   be an instruction in a comment; it is now structural, and this proves it.
"""

from __future__ import annotations

import ast
import json
import pathlib

import pytest

from api.routes import govern_compliance as routes
from core import compliance_catalog


# ─────────────────────────── 1. Artifact <-> module ───────────────────────────


def test_artifact_is_self_consistent():
    """The artifact's own declared counts match a recount of its contents.

    The loader already enforces this at import; asserting it here is what turns a
    hand-edit of the JSON into a named test failure instead of a backend that will not
    start with a message nobody reads.
    """
    data = json.loads(compliance_catalog.CATALOG_PATH.read_text(encoding="utf-8"))

    counted_frameworks = len(data["frameworks"])
    counted_controls = sum(
        len(cat["controls"]) for fw in data["frameworks"] for cat in fw["categories"]
    )

    assert data["framework_count"] == counted_frameworks
    assert data["control_count"] == counted_controls
    assert data["schema_version"] == compliance_catalog.EXPECTED_SCHEMA_VERSION
    # Non-vacuity: an empty or truncated artifact would satisfy every equality above.
    assert counted_frameworks > 1
    assert counted_controls > 100


def test_artifact_names_its_generator():
    """A reader of the JSON alone can tell it is generated and how to regenerate it.

    Without this the artifact looks like another authored catalog, which is how the
    duplication starts over.
    """
    data = json.loads(compliance_catalog.CATALOG_PATH.read_text(encoding="utf-8"))
    assert "mockData.ts" in data["generated_from"]
    assert "generate-compliance-catalog" in data["regenerate_with"]
    assert "generate-compliance-catalog" in compliance_catalog.REGEN_COMMAND


def test_artifact_carries_no_control_statuses():
    """HONESTY INVARIANT. Not one control in the artifact may carry an assessed status.

    Every status in the source catalog is a seeded literal. If one reaches this side it
    can be returned by an API response, and a seeded `pass` with a server behind it is
    indistinguishable from a measured one - which is the exact category error the
    `measured | attested | seeded` basis was introduced to prevent.
    """
    data = json.loads(compliance_catalog.CATALOG_PATH.read_text(encoding="utf-8"))
    forbidden = {"status", "evidence", "owner", "lastReviewed", "dueDate", "basis"}
    offenders = [
        (fw["id"], ctrl["id"], sorted(forbidden.intersection(ctrl)))
        for fw in data["frameworks"]
        for cat in fw["categories"]
        for ctrl in cat["controls"]
        if forbidden.intersection(ctrl)
    ]
    assert offenders == [], f"assessment fields leaked into the catalog artifact: {offenders}"


def test_control_ids_are_unique_within_a_framework():
    """A duplicated id would make one of the two controls permanently unattestable.

    Attestations are keyed ``framework_id`` + ``control_id``, so two controls sharing an
    id share one attestation row and the second silently mirrors the first.
    """
    for fw in compliance_catalog.FRAMEWORKS:
        ids = [c["id"] for cat in fw["categories"] for c in cat["controls"]]
        duplicates = sorted({i for i in ids if ids.count(i) > 1})
        assert duplicates == [], f"{fw['id']} has duplicate control ids: {duplicates}"


# ─────────────────────────── 2. FRAMEWORK_META is derived ───────────────────────────

#: Every framework id that was registered in FRAMEWORK_META before the catalogs were
#: unified, recorded as DATA. FRAMEWORK_META membership is the attestation write gate, so
#: an id missing from it turns a working PUT into a 404 - the specific regression the
#: 'osfi-e23' / 'naic-ai' / 'colorado-ai-act' entries were added to fix once already.
#: Derived expectations would make this test incapable of failing.
PREVIOUSLY_REGISTERED_FRAMEWORK_IDS = frozenset(
    {
        "sr26-2",
        "nist-ai-rmf",
        "eu-ai-act",
        "data-sensitivity",
        "aws-rai-lens",
        "cri-fs-ai-rmf",
        "iso-42001",
        "owasp-llm-top10",
        "finos-air",
        "osfi-e23",
        "naic-ai",
        "colorado-ai-act",
        "mitre-atlas",
        "nist-genai-profile",
        "hkma-art",
        # The three second spellings. Nothing in the UI calls them; they stay registered
        # because removing one 404s an id that used to answer.
        "osfi-e-23",
        "naic-model-bulletin",
        "colorado-sb-205",
    }
)


#: THE LIST'S OWN SIZE AND MEMBERSHIP, PINNED - because the test below used to be a set
#: difference over the list itself, which cannot fail when you DELETE an entry: the entry's
#: check disappears and the difference simply gets smaller. Found by a repo-wide audit on
#: 2026-11-05 (recorded in 41309030) and called "the purest instance" of the shape;
#: re-confirmed before this fix by deleting 'osfi-e23', which left the file at 36 passed.
#:
#: WHY A CARDINALITY PIN RATHER THAN A CROSS-CHECK. There is no independent population to
#: enumerate, and every candidate was checked:
#:   * ``CATALOG_FRAMEWORK_META | FRAMEWORK_ALIAS_IDS`` is CIRCULAR.
#:     ``govern_compliance.py:206`` builds ``FRAMEWORK_META`` as a comprehension over
#:     ``CATALOG_FRAMEWORK_META`` and then copies the three aliases into it, so a derived
#:     expectation restates the code under test. That identity is already asserted, nearly
#:     tautologically, by ``test_framework_meta_is_exactly_the_catalog_plus_aliases``.
#:     The value THIS list adds is precisely that it is NOT derived: it is the only thing
#:     that fails when the catalog and ``FRAMEWORK_META`` shrink TOGETHER.
#:   * ``assessment/assessmentFrameworkCatalog.ts`` is a DIFFERENT inventory - 12 wizard
#:     frameworks overlapping the catalog on 8 - and names the alias ids only in prose.
#:   * The pre-unification ``FRAMEWORK_META`` blob is a historical fact reachable only
#:     through git history, which a test may not depend on (a tarball clone has none).
#: So the only device left is to make the size and the membership explicit. Adding an id is
#: free; shrinking the list has to be argued for in a diff.
_EXPECTED_PREVIOUSLY_REGISTERED = [
    "aws-rai-lens",
    "colorado-ai-act",
    "colorado-sb-205",
    "cri-fs-ai-rmf",
    "data-sensitivity",
    "eu-ai-act",
    "finos-air",
    "hkma-art",
    "iso-42001",
    "mitre-atlas",
    "naic-ai",
    "naic-model-bulletin",
    "nist-ai-rmf",
    "nist-genai-profile",
    "osfi-e-23",
    "osfi-e23",
    "owasp-llm-top10",
    "sr26-2",
]


def test_the_previously_registered_list_cannot_quietly_shrink():
    """Deleting an id from the list above must be a test failure, not a smaller difference."""
    assert sorted(PREVIOUSLY_REGISTERED_FRAMEWORK_IDS) == _EXPECTED_PREVIOUSLY_REGISTERED
    assert len(PREVIOUSLY_REGISTERED_FRAMEWORK_IDS) == 18
    for fw_id in PREVIOUSLY_REGISTERED_FRAMEWORK_IDS:
        assert fw_id.strip() == fw_id and fw_id, f"malformed framework id: {fw_id!r}"


@pytest.mark.parametrize("framework_id", sorted(PREVIOUSLY_REGISTERED_FRAMEWORK_IDS))
def test_write_gate_still_admits_every_previously_registered_framework(framework_id):
    """Parametrized so each id is a NAMED case in the run rather than one summed difference.

    The count pin above is what makes a deletion fail; this is what makes the survivor set
    legible when one does.
    """
    assert framework_id in routes.FRAMEWORK_META, (
        f"{framework_id!r} no longer passes the attestation write gate, so every PUT "
        f"against it now 404s"
    )


def test_the_write_gate_predicate_is_not_vacuous():
    """NON-VACUITY. ``in FRAMEWORK_META`` must actually be capable of rejecting an id.

    Without this, a ``FRAMEWORK_META`` that had become a defaultdict - or any container
    whose ``__contains__`` always answers True - would satisfy all 18 cases above while
    gating nothing.
    """
    assert "not-a-registered-framework" not in routes.FRAMEWORK_META
    assert "" not in routes.FRAMEWORK_META


def test_framework_meta_is_exactly_the_catalog_plus_aliases():
    expected = set(compliance_catalog.CATALOG_FRAMEWORK_META) | set(routes.FRAMEWORK_ALIAS_IDS)
    assert set(routes.FRAMEWORK_META) == expected


def test_every_total_controls_is_a_real_control_count():
    """No ``total_controls`` may be a number that is not the length of a control list.

    This is the assertion that a reintroduced integer literal fails. Editing the integers
    so the denominators agreed while the ids still did not was explicitly the wrong fix.
    """
    for fw_id, meta in routes.FRAMEWORK_META.items():
        canonical = routes.FRAMEWORK_ALIAS_TO_CANONICAL.get(fw_id, fw_id)
        assert meta["total_controls"] == len(compliance_catalog.CONTROL_IDS[canonical]), (
            f"{fw_id}: total_controls={meta['total_controls']} but the catalog lists "
            f"{len(compliance_catalog.CONTROL_IDS[canonical])} controls"
        )


def test_distinct_estate_equals_the_catalog():
    """The number /posture adds up is the catalog's own total, once.

    ``/posture`` sums ``total_controls`` over the non-alias ids. If that sum is not the
    catalog's ``control_count`` then either an alias is being double-counted or a
    framework is missing from the rollup.
    """
    distinct = sum(
        meta["total_controls"]
        for fw_id, meta in routes.FRAMEWORK_META.items()
        if fw_id not in routes.FRAMEWORK_ALIAS_IDS
    )
    assert distinct == compliance_catalog.CONTROL_COUNT


def test_alias_entries_cannot_diverge_from_their_canonical_twin():
    """``useReportsLiveData.ts`` dedupes posture rows by lowercased ``framework_name``.

    Two spellings of one framework with two different names resurrect the double-count the
    alias exclusion exists to prevent.
    """
    assert set(routes.FRAMEWORK_ALIAS_TO_CANONICAL) == set(routes.FRAMEWORK_ALIAS_IDS)
    for alias_id, canonical_id in routes.FRAMEWORK_ALIAS_TO_CANONICAL.items():
        assert canonical_id in compliance_catalog.CATALOG_FRAMEWORK_META, (
            f"alias {alias_id!r} points at {canonical_id!r}, which the catalog does not contain"
        )
        assert routes.FRAMEWORK_META[alias_id] == routes.FRAMEWORK_META[canonical_id]


# ─────────────────────────── 3. Stored attestation keys ───────────────────────────

#: The 24 attestations held by the live backend, read from
#: ``GET /govern/compliance/frameworks/{id}/attestations`` on 2026-10-22, split by whether
#: the catalog contains the ``control_id`` they are stored under.
#:
#: These are DATA, not expectations derived from the code under test. The point is that
#: unifying the catalogs did not change which stored rows reach a control: the 14 that
#: resolved still resolve, and the 10 that did not are still named, so a future change
#: that orphans one of the 14 - or that quietly starts resolving one of the 10 - fails
#: here instead of moving a coverage number silently.
STORED_ATTESTATIONS_THAT_RESOLVE = (
    ("sr26-2", "GOV-1"),
    ("sr26-2", "USE-2"),
    ("owasp-llm-top10", "LLM01-1"),
    ("owasp-llm-top10", "LLM02-1"),
    ("owasp-llm-top10", "LLM03-1"),
    ("owasp-llm-top10", "LLM06-1"),
    ("owasp-llm-top10", "LLM07-1"),
    ("owasp-llm-top10", "LLM08-1"),
    ("owasp-llm-top10", "LLM10-1"),
    ("owasp-llm-top10", "LLM10-2"),
    ("finos-air", "AIR-OP-005"),
    ("finos-air", "AIR-OP-014"),
    ("finos-air", "AIR-OP-019"),
    ("finos-air", "AIR-SEC-010"),
)

#: The 10 that do not, and why. Three are stale rows holding the frontend's ``section``
#: string where its ``id`` was wanted, so the catalog can name the control they meant.
#: The other seven use ``AIR-D-###`` / ``AIR-P-###``, prefixes absent from the FINOS
#: taxonomy entirely - the real families are AIR-OP/SEC/RC and AIR-PREV/AIR-DET - so there
#: is no correct control to point them at and inventing one would fabricate an obligation
#: to host a measurement.
STORED_ATTESTATIONS_THAT_ORPHAN = {
    ("nist-ai-rmf", "GOVERN 1.6"): "NIST-GV-1.6",
    ("nist-ai-rmf", "MANAGE 3.1"): "NIST-MG-3.1",
    ("nist-ai-rmf", "MEASURE 1.1"): "NIST-MS-1.1",
    ("finos-air", "AIR-D-001"): None,
    ("finos-air", "AIR-D-002"): None,
    ("finos-air", "AIR-D-003"): None,
    ("finos-air", "AIR-P-001"): None,
    ("finos-air", "AIR-P-002"): None,
    ("finos-air", "AIR-P-003"): None,
    ("finos-air", "AIR-P-005"): None,
}


@pytest.mark.parametrize(("framework_id", "control_id"), STORED_ATTESTATIONS_THAT_RESOLVE)
def test_stored_attestation_keys_that_worked_still_resolve(framework_id, control_id):
    assert compliance_catalog.is_known_control(framework_id, control_id), (
        f"{framework_id}#{control_id} is a STORED attestation that used to reach a "
        f"control and no longer does - this orphans a real measurement"
    )


def test_the_fourteen_resolving_keys_are_the_whole_resolving_set():
    """Pins the COUNT as well as the membership, so neither side can move unnoticed."""
    assert len(STORED_ATTESTATIONS_THAT_RESOLVE) == 14
    assert len(STORED_ATTESTATIONS_THAT_ORPHAN) == 10


@pytest.mark.parametrize(
    ("key", "meant_control"), sorted(STORED_ATTESTATIONS_THAT_ORPHAN.items())
)
def test_orphaned_stored_keys_are_still_orphaned_and_diagnosable(key, meant_control):
    """An orphan must NOT silently start resolving, and the diagnosis must stay accurate.

    ``controls_matching_section`` is diagnostic only: nothing joins through it. A change
    that made these resolve would raise measured coverage from 14 rows to 17 without
    anyone deciding to, which is why this asserts the current, honest answer.
    """
    framework_id, control_id = key
    assert not compliance_catalog.is_known_control(framework_id, control_id)

    matches = compliance_catalog.controls_matching_section(framework_id, control_id)
    if meant_control is None:
        assert matches == (), (
            f"{framework_id}#{control_id} now matches a section ({matches}); it previously "
            f"had no correct target in the catalog"
        )
    else:
        assert matches == (meant_control,), (
            f"{framework_id}#{control_id} should name exactly one control by section"
        )


# ─────────────────────────── 4. CONTROL ID CONTRACT ───────────────────────────

#: ``finos-air`` / ``AIR-D-002``, written by the aws-config probe, is the single control id
#: the auto-detector emits that is deliberately NOT a catalog control. "N Config rules
#: active" evidences continuous configuration-compliance monitoring, and none of the 46
#: published FINOS AIR controls means that; the frontend annotates config-rules as an
#: auto-detect source only on NIST-MS-2.7, NIST-MG-3.1 and EU AI Act Art.15. The row stays
#: measured-but-undisplayable rather than being pointed at an approximate control. See the
#: long comment at its emit site in ``services/govern_compliance_service.py``.
AUTODETECT_IDS_DELIBERATELY_OUTSIDE_THE_CATALOG = frozenset({("finos-air", "AIR-D-002")})

#: Below this, the extractor has stopped finding the ids rather than the ids having gone.
#: Without it a refactor that moved the probe table out of the function body would make
#: the contract test pass by measuring nothing.
_MIN_EXTRACTED_AUTODETECT_IDS = 20


def _extract_autodetect_control_ids():
    """Static-read the ``(framework_id, control_id)`` pairs ``run_auto_detection`` writes.

    Read from the AST rather than by running the method: executing it means nine boto3
    probes, and the thing under test is which ids the source names, not what AWS answers.
    Two literal forms are used in that method and both are collected - a bare
    ``("finos-air", "AIR-SEC-010")`` tuple from the per-probe control lists, and an
    ``AutoDetectionResult(framework_id=..., control_id=...)`` call with constant kwargs.
    """
    source_path = (
        pathlib.Path(compliance_catalog.__file__).resolve().parents[1]
        / "services"
        / "govern_compliance_service.py"
    )
    tree = ast.parse(source_path.read_text(encoding="utf-8"))

    function = next(
        (
            node
            for node in ast.walk(tree)
            if isinstance(node, (ast.AsyncFunctionDef, ast.FunctionDef))
            and node.name == "run_auto_detection"
        ),
        None,
    )
    assert function is not None, (
        "run_auto_detection was renamed or moved; this test can no longer read the "
        "control ids the auto-detector writes and must be updated, not deleted"
    )

    pairs = set()
    for node in ast.walk(function):
        if (
            isinstance(node, ast.Tuple)
            and len(node.elts) == 2
            and all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in node.elts)
        ):
            pairs.add((node.elts[0].value, node.elts[1].value))
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "AutoDetectionResult"
        ):
            kwargs = {kw.arg: kw.value for kw in node.keywords}
            framework = kwargs.get("framework_id")
            control = kwargs.get("control_id")
            if isinstance(framework, ast.Constant) and isinstance(control, ast.Constant):
                pairs.add((framework.value, control.value))

    # Only pairs whose first element is a real framework id: a two-string tuple inside the
    # method could be anything.
    return {p for p in pairs if p[0] in compliance_catalog.CATALOG_FRAMEWORK_META}


def test_every_autodetected_control_id_exists_in_the_catalog():
    """THE CONTROL ID CONTRACT, finally executable.

    A control id the auto-detector invents is not a display bug. The write succeeds, the
    row is returned and counted into ``pass_count``, and the UI's merge simply misses - so
    the control keeps its SEEDED status while the page has already flipped to LIVE because
    the other attestations arrived. A seeded pass then renders under a Live badge and
    nothing logs it. 10 of 24 stored rows are exactly that, and the contract that was
    supposed to prevent it has been a comment with nothing behind it.
    """
    extracted = _extract_autodetect_control_ids()
    assert len(extracted) >= _MIN_EXTRACTED_AUTODETECT_IDS, (
        f"only {len(extracted)} auto-detect control ids could be read from the source; "
        f"the extractor is broken, so this test was about to pass without checking anything"
    )

    unknown = {
        pair
        for pair in extracted
        if not compliance_catalog.is_known_control(*pair)
    } - AUTODETECT_IDS_DELIBERATELY_OUTSIDE_THE_CATALOG

    assert unknown == set(), (
        f"the auto-detector writes attestations under control ids the catalog does not "
        f"contain, so each one stores a measurement that can never reach a control: "
        f"{sorted(unknown)}"
    )


def test_the_documented_exception_is_still_the_only_one_and_is_still_an_exception():
    """If AIR-D-002 ever becomes a real catalog control, this test says so.

    An exemption that silently stops being needed is how exemption lists grow.
    """
    extracted = _extract_autodetect_control_ids()
    for pair in AUTODETECT_IDS_DELIBERATELY_OUTSIDE_THE_CATALOG:
        assert pair in extracted, (
            f"{pair} is exempted from the catalog contract but the auto-detector no longer "
            f"writes it; remove the exemption"
        )
        assert not compliance_catalog.is_known_control(*pair), (
            f"{pair} is now a real catalog control, so the exemption is obsolete and the "
            f"probe should be attested against it"
        )
