"""The compliance control catalog, loaded from the generated artifact.

WHY THIS MODULE EXISTS
----------------------
There used to be two hand-maintained control catalogs and they disagreed:

  - ``COMPLIANCE_CENTER_FRAMEWORKS`` in
    ``frontend/src/components/govern/mockData.ts`` - 15 frameworks, 826 controls, each with
    an id, a label and a section. This is the checklist a user actually reads, and the
    ``framework_id`` + ``control_id`` pair an attestation is stored under comes from it.
  - ``FRAMEWORK_META`` in ``api/routes/govern_compliance.py`` - the same 15 framework ids
    written out again, with ``total_controls`` as integer literals totalling 301.

``total_controls`` is the denominator for ``coverage_pct`` / ``assessed_pct`` on
``/govern/compliance/posture`` and ``/frameworks/{id}/summary``, so the two sides reported
two different estate sizes for the same estate - ``nist-ai-rmf`` as 15 controls against the
checklist's 62, ``cri-fs-ai-rmf`` as 45 against 274. Worse than the counts, they disagreed
on the control IDS, so an attestation written against a checklist control id was absent
from the backend's denominator and an attestation the backend counted could resolve to no
row on screen.

Editing the integers to agree would have been the more misleading of the two states: the
denominator would match while the ids still did not. So the frontend catalog is now the
single SOURCE OF TRUTH and this side DERIVES from it.
``frontend/scripts/generate-compliance-catalog.mjs`` loads the real TypeScript module and
writes ``src/data/compliance_catalog.json``; this module reads that file. Nothing about the
catalog is authored here any more.

Drift is held shut from both ends:
  - ``frontend/src/tests/test_compliance_catalog_drift.test.ts`` re-runs the derivation and
    compares it byte-for-byte with the committed JSON, so editing mockData.ts without
    regenerating fails the frontend suite.
  - ``tests/test_govern_compliance_catalog.py`` asserts this module and ``FRAMEWORK_META``
    agree with the artifact, that every framework the UI can PUT against is still
    registered, and that every control id the auto-detector writes exists in the catalog.

WHAT THE ARTIFACT DELIBERATELY DOES NOT CONTAIN
-----------------------------------------------
Control ``status``. Every one of the 826 statuses in mockData.ts is a seeded literal
authored to show the shape of an obligation. Shipping them here would let an API response
return a seeded ``pass`` with the authority of a server, and the frontend's
``measured | attested | seeded`` basis would have nothing left to discriminate. This side
is told which controls EXIST; it is never told how they are doing. Statuses on this side
come only from the attestation store.

FAILURE MODE
------------
A missing, unparseable or wrong-schema artifact raises at import. That is deliberate: this
catalog is the membership gate for every attestation write, and a backend that silently
started up with an empty catalog would 404 every PUT while looking healthy.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Dict, FrozenSet, List, Mapping, Optional, Tuple

# Dockerfile copies backend/src/ to /app/src/, so the artifact resolves identically in the
# container and on a host checkout. Same convention as
# api/routes/service_approval.py::_SAR_SLUGS_PATH.
CATALOG_PATH = Path(__file__).resolve().parents[1] / "data" / "compliance_catalog.json"

#: Bumped by complianceCatalogSource.ts only when the JSON SHAPE changes. Refusing an
#: unexpected version is what stops a shape change from half-landing across the two sides.
EXPECTED_SCHEMA_VERSION = 1

REGEN_COMMAND = (
    "cd platform/control_plane/frontend && node scripts/generate-compliance-catalog.mjs"
)


class ComplianceCatalogError(RuntimeError):
    """The catalog artifact is missing or does not match what this module expects."""


def _fail(detail: str) -> "ComplianceCatalogError":
    return ComplianceCatalogError(
        f"{detail} (path: {CATALOG_PATH}). Regenerate with: {REGEN_COMMAND}"
    )


def _load() -> dict:
    try:
        raw = CATALOG_PATH.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise _fail("Compliance catalog artifact not found") from exc

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise _fail(f"Compliance catalog artifact is not valid JSON: {exc}") from exc

    version = data.get("schema_version")
    if version != EXPECTED_SCHEMA_VERSION:
        raise _fail(
            f"Compliance catalog schema_version is {version!r}, "
            f"expected {EXPECTED_SCHEMA_VERSION}"
        )

    frameworks = data.get("frameworks")
    if not isinstance(frameworks, list) or not frameworks:
        raise _fail("Compliance catalog artifact declares no frameworks")

    # The artifact carries its own counts. Verifying them against a recount is not
    # paranoia about JSON: it is the one check that catches a hand-edit of this file,
    # which is the exact practice this module was created to end.
    counted_controls = sum(
        len(cat.get("controls", []))
        for fw in frameworks
        for cat in fw.get("categories", [])
    )
    if data.get("framework_count") != len(frameworks):
        raise _fail(
            f"Compliance catalog declares framework_count={data.get('framework_count')!r} "
            f"but contains {len(frameworks)} frameworks"
        )
    if data.get("control_count") != counted_controls:
        raise _fail(
            f"Compliance catalog declares control_count={data.get('control_count')!r} "
            f"but contains {counted_controls} controls"
        )

    return data


_DATA = _load()

#: Provenance strings copied straight out of the artifact, so an error message or an API
#: response can name the generator rather than describing it.
GENERATED_FROM: str = _DATA.get("generated_from", "")
SCHEMA_VERSION: int = _DATA["schema_version"]

#: The frameworks, in the order the UI lists them. Read-only by convention; the module
#: hands out tuples and frozensets below for anything a caller is likely to index.
FRAMEWORKS: Tuple[dict, ...] = tuple(_DATA["frameworks"])

FRAMEWORK_COUNT: int = len(FRAMEWORKS)
CONTROL_COUNT: int = _DATA["control_count"]

#: Framework id -> display metadata and the control total, derived.
#:
#: ``name`` is the SHORT name, because that is what ``framework_name`` is rendered as: a
#: label on GovernanceCommandCenter's compliance bars and in the Reports rollup. Using the
#: short name makes the API agree with the tab the UI already shows for that framework
#: instead of diverging from it. ``full_name`` is the unambiguous instrument name
#: ('Colorado AI Act (SB 26-189)', 'NAIC AI Systems Evaluation Tool') and is what
#: ``GET /govern/compliance/catalog`` serves, so the specific citation is still reachable
#: over the API - it is simply not forced into a chart label.
CATALOG_FRAMEWORK_META: Dict[str, Dict[str, object]] = {}

#: Framework id -> the control ids it contains. The membership set an attestation's
#: ``control_id`` either is or is not in; there is no third answer and no inference.
CONTROL_IDS: Dict[str, FrozenSet[str]] = {}

#: Framework id -> section citation -> the control ids carrying it.
#:
#: Used ONLY to diagnose an unresolvable stored attestation (see
#: ``api/routes/govern_compliance.py``'s reconciliation endpoint). It is not a resolution
#: table and nothing joins through it: three stored ``nist-ai-rmf`` rows hold section
#: strings ("GOVERN 1.6") where the id is "NIST-GV-1.6", and naming that correspondence in
#: a report is useful, while silently rewriting a stored key would change what a coverage
#: number counts without anyone asking for it.
SECTION_INDEX: Dict[str, Dict[str, Tuple[str, ...]]] = {}

for _fw in FRAMEWORKS:
    _fw_id = _fw["id"]
    _ids: List[str] = []
    _sections: Dict[str, List[str]] = {}
    for _cat in _fw["categories"]:
        for _ctrl in _cat["controls"]:
            _ids.append(_ctrl["id"])
            _section = _ctrl.get("section")
            if _section:
                _sections.setdefault(_section, []).append(_ctrl["id"])

    CATALOG_FRAMEWORK_META[_fw_id] = {
        "name": _fw["short_name"],
        "full_name": _fw["name"],
        "total_controls": len(_ids),
    }
    CONTROL_IDS[_fw_id] = frozenset(_ids)
    SECTION_INDEX[_fw_id] = {k: tuple(v) for k, v in _sections.items()}

del _fw, _fw_id, _ids, _sections, _cat, _ctrl, _section


def is_known_control(framework_id: str, control_id: str) -> bool:
    """True when ``control_id`` is a control of ``framework_id`` in the catalog."""
    return control_id in CONTROL_IDS.get(framework_id, frozenset())


def controls_matching_section(framework_id: str, section: str) -> Tuple[str, ...]:
    """Control ids whose ``section`` citation equals ``section``. Empty when none do.

    Diagnostic only - see ``SECTION_INDEX``.
    """
    return SECTION_INDEX.get(framework_id, {}).get(section, ())


def framework_payload(framework_id: str, *, include_controls: bool = True) -> Optional[dict]:
    """The catalog entry for one framework, shaped for an API response.

    Returns ``None`` for an unknown id rather than raising, so a route can turn it into a
    404 with its own message.
    """
    for fw in FRAMEWORKS:
        if fw["id"] != framework_id:
            continue
        meta: Mapping[str, object] = CATALOG_FRAMEWORK_META[framework_id]
        payload = {
            "id": framework_id,
            "name": meta["name"],
            "full_name": meta["full_name"],
            "total_controls": meta["total_controls"],
        }
        if include_controls:
            payload["categories"] = [
                {
                    "name": cat["name"],
                    "controls": [dict(ctrl) for ctrl in cat["controls"]],
                }
                for cat in fw["categories"]
            ]
        else:
            payload["category_names"] = [cat["name"] for cat in fw["categories"]]
        return payload
    return None
