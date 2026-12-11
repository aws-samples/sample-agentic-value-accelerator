"""REQ-18 `evidence_complete`: is this use case's compliance-evidence package complete?

WIRED BY CALLING A READ THAT WAS BUILT FOR IT AND HAD NO CALLER.
`GovernComplianceEvidenceService.use_case_evidence` opens with "THE ENTRY POINT
`models/govern_use_case_gates.py` REQ-18 WAS MISSING" - so the store side was finished and
nothing reached it.

THE RECORDED BLOCKER WAS HALF STALE, THE THIRD IN THREE ITERATIONS. It read:

    "AVA's evidence store is control-scoped, not use-case-scoped:
     `GovernComplianceEvidenceService` keys every item on (framework, control id) and
     carries no use-case field, so the five artefacts this requirement counts cannot be
     gathered for one use case. Counting the account's whole evidence corpus against a
     per-use-case threshold would let one use case's package be satisfied by another's
     artefacts."

  * The FIRST half is false. `EvidenceItem.scope_use_case_id` exists,
    `PK_USE_CASE_EVIDENCE = "USECASE_CHAIN_EVIDENCE"` is a real partition, and
    `use_case_evidence` / `all_use_case_evidence` are real reads.
  * The SECOND half is permanent, and this evaluator honours it: nothing counts the
    account's corpus and the verdict is per use case by construction.

## THE MOST IMPORTANT TEST IN THIS FILE IS THE ONE ABOUT `threshold`

`spec.threshold` is **5** - the source platform's `anchored_item_count >= 5`. The store
refuses that predicate in terms: *"a count of what somebody happened to record has its own
population as its denominator: five of anything satisfies it, and the five WRONG things
satisfy it identically"*. So does this evaluator, and
`test_a_package_with_five_anchored_items_is_NOT_met_on_the_count_alone` is what stops a
future author "fixing" the evaluator to use the threshold that is sitting right there on the
spec. That would be the source defect reintroduced, and it would look like tidying up.

## WHAT IS AND IS NOT COVERED

These tests drive the REAL `GovernUseCaseGateService` with a fake evidence service, so the
accessor, the scope-keyed memo and the evaluator are exercised together. They do NOT
re-implement the completeness predicate - that lives in the store and has its own tests.
What is pinned here is the MAPPING from the store's three package verdicts and seven
blockers onto the gate's three-valued vocabulary, which is this module's decision.

## THE BLOCKER KINDS MOVED ON 2026-12-02, AND THE DIFFERENCE IS LOAD-BEARING

`UnmeasurableKind` gained `NOT_DECLARED` and `NOT_DURABLE`, both carved out of
`READ_FAILED` - so `scope-not-supplied` and `store-not-durable` no longer report a broken
store for conditions in which the read worked perfectly. Four tests here pinned the old
mapping and were updated; each one says in its own docstring what it used to assert and why
that was wrong, because a test updated silently is indistinguishable from a test that was
always weak.

TWO SEPARATIONS MUST SURVIVE ANY FUTURE EDIT, and they are asserted rather than described:
`not-declared` (an OMISSION - nobody answered) is distinct from `no-population` (an ASSESSED
"none apply" - a COMPLETED governance step), and distinct from `read-failed` (a store an
engineer must go and fix). Collapsing the first pair lets an unanswered question read as a
finished assessment, which is the source platform's defect
`govern_use_case_gates` records as "the absence of the mapping is read as the absence of the
obligation". Collapsing the second pair is what sent somebody to the wrong surface.
`test_the_blockers_reachable_on_INDETERMINATE_map_to_PAIRWISE_DISTINCT_kinds` generalises
both: no two blockers an operator can actually hit may share a kind, because each one names
a different fix.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, List, Optional

import pytest

from models.govern_compliance_evidence import (
    EvidencePackageBlocker,
    EvidencePackageVerdict,
)
from core.use_case_scope import DeclaredGovernance
from models.govern_use_case_gates import RequirementVerdict, UnmeasurableKind
from models.govern_use_case_lifecycle import LifecycleStage
from services.govern_use_case_gate_service import (
    _EVIDENCE_BLOCKER_KIND,
    GovernUseCaseGateService,
)

from test_govern_use_case_gates import UC, _FakePortfolio, _declared, _row

REQ = "REQ-18"
#: REQ-18 is on the Reviewed gate. Derived rather than assumed in
#: `test_req_18_really_sits_on_the_stage_these_tests_use`, because a test written against
#: the wrong stage finds the requirement out of scope and passes vacuously.
STAGE = LifecycleStage.REVIEWED
FRAMEWORKS = ["soc2", "eu-ai-act"]


@dataclass
class _Package:
    """Stands in for `UseCaseEvidencePackage`, carrying only what the evaluator reads.

    `package_verdict` DEFAULTS TO THE REAL ENUM, not to the string `"complete"`, and that
    is not cosmetic. The store sends `EvidencePackageVerdict` members, so a fixture passing
    strings everywhere would leave the PRODUCTION shape exercised by nothing - and the
    first version of this file did exactly that, which is how `_enum_value`'s strict
    predecessor (`getattr(v, "value", None)`, returning None for a plain string) passed its
    own tests while reporting every real verdict as "vocabulary has moved".
    `test_a_plain_string_verdict_reads_the_same_as_the_enum` covers the other shape.
    """

    package_verdict: Any = EvidencePackageVerdict.COMPLETE
    blockers: List[Any] = field(default_factory=list)
    required_count: Optional[int] = 19
    satisfied_count: int = 19
    in_scope_frameworks: List[str] = field(default_factory=lambda: list(FRAMEWORKS))
    anchored_item_count: int = 19
    measured_item_count: int = 19
    durable: bool = True


class _FakeEvidence:
    """Records the scope it was asked with, so the denominator can be asserted.

    IT HONOURS THE STORE'S `scope-not-supplied` ARM, and that is not padding - it is what
    makes one of the tests below mean anything. The first version returned its canned
    package whatever scope it was handed, so
    `test_an_undeclared_framework_list_does_not_reach_the_store_as_an_empty_scope`
    reported MET and the test was asserting against the fixture's own stub rather than
    against the code. The real store documents this arm explicitly ("no framework scope
    supplied -> SCOPE_NOT_SUPPLIED"), so a fake that ignores the scope is not a simpler
    fake, it is a wrong one.
    """

    def __init__(self, package: Any = None, raises: bool = False) -> None:
        self._package = package if package is not None else _Package()
        self._raises = raises
        self.calls: List[tuple] = []

    def use_case_evidence(self, use_case_id, *, in_scope_frameworks=None):
        self.calls.append((use_case_id, tuple(in_scope_frameworks or ())))
        if self._raises:
            raise RuntimeError("compliance table unavailable")
        if not in_scope_frameworks:
            return _Package(
                package_verdict=EvidencePackageVerdict.INDETERMINATE,
                blockers=[EvidencePackageBlocker.SCOPE_NOT_SUPPLIED],
                required_count=None,
                satisfied_count=0,
                in_scope_frameworks=[],
            )
        return self._package


class _ReturnsNone(_FakeEvidence):
    def use_case_evidence(self, use_case_id, *, in_scope_frameworks=None):
        self.calls.append((use_case_id, tuple(in_scope_frameworks or ())))
        return None


#: `_UNDECLARED` EXISTS BECAUSE THE SHARED FIXTURE CANNOT EXPRESS IT.
#:
#: `test_govern_use_case_gates._declared` collapses `regulatory_frameworks=None` into
#: `["sr26-2"]` - its body is `regulatory_frameworks if regulatory_frameworks is not None
#: else ["sr26-2"]` - so `None` means "use the default", not "undeclared". Its own docstring
#: says a test should "opt into the gap by passing None explicitly", and for the three LIST
#: fields that is not true: there is no value that reaches the model as `None`.
#:
#: Found by a test that reported MET while asserting UNMEASURABLE. The shared fixture is NOT
#: changed here - a dozen unrelated tests depend on `None` meaning "declared", and flipping
#: it would quietly alter what they exercise, which is the hazard that fixture's docstring
#: is itself warning about. So this one case builds `DeclaredGovernance` directly.
_UNDECLARED = object()


def _svc(
    evidence: Any,
    *,
    frameworks: Any = None,
    stage: LifecycleStage = STAGE,
) -> GovernUseCaseGateService:
    if frameworks is _UNDECLARED:
        declared = DeclaredGovernance(
            use_case_id=UC,
            name="Loan underwriting",
            business_owner="Credit Risk",
            selected_model_id="anthropic.claude-sonnet-4-5",
            deployment_regions=["us-east-1"],
            data_classifications=["confidential"],
            regulatory_frameworks=None,
        )
    else:
        declared = _declared(
            use_case_id=UC,
            regulatory_frameworks=(
                list(FRAMEWORKS) if frameworks is None else frameworks
            ),
        )
    return GovernUseCaseGateService(
        portfolio_service=_FakePortfolio([_row(use_case_id=UC, stage=stage)], {UC: declared}),
        compliance_evidence_service=evidence,
    )


def _result(svc: GovernUseCaseGateService):
    report = svc.get_readiness(UC)
    matches = [r for r in report.requirements if r.id == REQ]
    assert len(matches) == 1, f"{REQ} appears {len(matches)} times"
    return matches[0]


def _indeterminate(blocker: EvidencePackageBlocker, **over) -> _Package:
    base = {
        "package_verdict": EvidencePackageVerdict.INDETERMINATE,
        "blockers": [blocker],
        "required_count": None,
        "satisfied_count": 0,
    }
    base.update(over)
    return _Package(**base)


# ═════════════════════════ the population is real ═════════════════════════


def test_req_18_really_sits_on_the_stage_these_tests_use():
    """Guards every test below from passing vacuously on an out-of-scope requirement."""
    from models.govern_use_case_gates import GATE_REQUIREMENTS

    ids = [r.id for r in GATE_REQUIREMENTS[STAGE].requirements]
    assert REQ in ids, f"{REQ} is not on the {STAGE.value} gate; it is on {ids}"


# ═════════════════════════ the three package verdicts ═════════════════════════


def test_a_complete_package_satisfies_the_requirement():
    result = _result(_svc(_FakeEvidence(_Package())))
    assert result.verdict is RequirementVerdict.MET, result.reason
    # The verdict must carry its denominator, or "complete" is unauditable.
    assert "19" in result.observed
    assert "soc2" in result.observed


def test_an_incomplete_package_is_unmet_and_names_the_shortfall():
    result = _result(
        _svc(
            _FakeEvidence(
                _Package(package_verdict=EvidencePackageVerdict.INCOMPLETE, required_count=19, satisfied_count=12)
            )
        )
    )
    assert result.verdict is RequirementVerdict.UNMET
    assert result.unmeasurable_kind is None
    assert "12" in result.observed and "19" in result.observed
    # And the actionable half must say how short, not just that it is short.
    assert "7" in (result.reason or ""), result.reason


def test_the_unmet_reason_excludes_illustrative_and_expired_items_explicitly():
    """An operator who records an illustrative item and sees no movement needs to know why."""
    result = _result(
        _svc(_FakeEvidence(_Package(package_verdict=EvidencePackageVerdict.INCOMPLETE, satisfied_count=3)))
    )
    reason = (result.reason or "").lower()
    assert "illustrative" in reason and "expired" in reason


# ═════════════════════════ THE THRESHOLD TRAP ═════════════════════════


def test_a_package_with_five_anchored_items_is_NOT_met_on_the_count_alone():
    """THE MOST IMPORTANT TEST HERE. `spec.threshold` is 5 and must not be the predicate.

    This package has `anchored_item_count=9` - comfortably over the source's threshold of
    five - and is INCOMPLETE, because the controls those nine items are anchored to are not
    the controls this use case's frameworks require. The source platform's
    `len(evidence) >= 5` passes it. The gate must not.

    A future author who notices `threshold=5` sitting unused on the spec and "fixes" the
    evaluator to compare against it reintroduces the defect REQ-18's own `source_defect`
    records, and it would look like tidying up. This is the test that stops them.
    """
    result = _result(
        _svc(
            _FakeEvidence(
                _Package(
                    package_verdict=EvidencePackageVerdict.INCOMPLETE,
                    required_count=19,
                    satisfied_count=2,
                    anchored_item_count=9,
                    measured_item_count=9,
                )
            )
        )
    )
    assert result.verdict is RequirementVerdict.UNMET, (
        "a package with 9 anchored items was graded on the COUNT rather than on whether "
        "the required controls are satisfied - the source defect, reintroduced"
    )


def test_a_complete_package_with_FEWER_than_five_items_is_still_met():
    """The threshold trap cuts both ways: a small framework needs few controls.

    A use case subject to one narrow framework can be genuinely complete on two items. A
    count-based predicate would report it incomplete forever, which is the mirror-image
    error and sends an operator to record evidence nothing requires.
    """
    result = _result(
        _svc(
            _FakeEvidence(
                _Package(
                    package_verdict="complete",
                    required_count=2,
                    satisfied_count=2,
                    anchored_item_count=2,
                    measured_item_count=2,
                    in_scope_frameworks=["soc2"],
                )
            )
        )
    )
    assert result.verdict is RequirementVerdict.MET, result.reason


# ═════════════════════════ every blocker maps, and the map is total ═════════════════════


def test_the_blocker_map_is_total_over_the_enum():
    """A NEW BLOCKER MUST FAIL A TEST RATHER THAN LAND IN A FALLBACK.

    The compliance workstream owns `EvidencePackageBlocker`, so "a member this module has
    never seen" is the expected case rather than an edge one. The map has no `.get` default
    at the decision point for exactly that reason, and this asserts it by iterating the
    enum rather than by listing the members a second time here.
    """
    missing = [b.value for b in EvidencePackageBlocker if b.value not in _EVIDENCE_BLOCKER_KIND]
    assert missing == [], (
        f"blockers with no mapped UnmeasurableKind: {missing}. A new blocker must be given "
        f"a kind deliberately, not absorbed by a default."
    )
    # And nothing mapped that is not a real member, which is the stale-entry direction a
    # hand-kept dict always forgets.
    stale = [k for k in _EVIDENCE_BLOCKER_KIND if k not in {b.value for b in EvidencePackageBlocker}]
    assert stale == [], f"mapped blockers that no longer exist: {stale}"


@pytest.mark.parametrize(
    "blocker,kind",
    [
        # UPDATED 2026-12-02 for the two kinds that were added to `UnmeasurableKind`. Both
        # entries previously read `READ_FAILED`, and both were WRONG in the same direction:
        # they reported a broken store for a condition in which the read worked.
        (EvidencePackageBlocker.SCOPE_NOT_SUPPLIED, UnmeasurableKind.NOT_DECLARED),
        (EvidencePackageBlocker.NO_FRAMEWORK_IN_SCOPE, UnmeasurableKind.NO_POPULATION),
        (EvidencePackageBlocker.FRAMEWORK_NOT_IN_STORE, UnmeasurableKind.PARTIAL_COVERAGE),
        (EvidencePackageBlocker.READ_FAILED, UnmeasurableKind.READ_FAILED),
        (EvidencePackageBlocker.STORE_NOT_DURABLE, UnmeasurableKind.NOT_DURABLE),
        # THESE TWO ARE DEFENSIVE ENTRIES AND THEIR `READ_FAILED` IS DELIBERATE, so do not
        # "correct" them alongside the pair above. Both blockers arrive from the store with
        # `package_verdict == "incomplete"`, and the evaluator handles that as a MEASURED
        # UNMET naming the shortfall - the blocker->kind map is consulted ONLY on
        # `indeterminate`. So these rows exercise an arm that normal operation cannot reach,
        # which is exactly why they are pinned: a future author re-kinding them would be
        # editing code nothing executes, and this table is where that shows up.
        (EvidencePackageBlocker.EVIDENCE_NOT_RECORDED, UnmeasurableKind.READ_FAILED),
        (EvidencePackageBlocker.EVIDENCE_ILLUSTRATIVE_ONLY, UnmeasurableKind.READ_FAILED),
    ],
)
def test_each_blocker_produces_its_mapped_kind(blocker, kind):
    result = _result(_svc(_FakeEvidence(_indeterminate(blocker))))
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is kind, (
        f"{blocker.value} produced {result.unmeasurable_kind} rather than {kind}"
    )
    assert result.reason and len(result.reason) > 30


# ═════════════════════════ the two arms that must NEVER be `met` ═════════════════════════


def test_no_framework_in_scope_is_NO_POPULATION_and_never_met():
    """THE EMPTY-POPULATION PASS, which is REQ-19's recorded defect in the source platform.

    An assessed "no regulatory framework applies" is a real decision, and it means there is
    no package for this use case to complete - the denominator is ABSENT, not zero. Letting
    it through as `0 of 0 = complete` reads the absence of the mapping as the absence of the
    obligation, which is the exact sentence `govern_use_case_gates` uses about REQ-19.
    """
    result = _result(
        _svc(_FakeEvidence(_indeterminate(EvidencePackageBlocker.NO_FRAMEWORK_IN_SCOPE)))
    )
    assert result.verdict is not RequirementVerdict.MET, (
        "an assessed 'no framework applies' satisfied the evidence-package requirement - "
        "the empty-population pass"
    )
    assert result.unmeasurable_kind is UnmeasurableKind.NO_POPULATION
    assert "absent rather than zero" in result.reason


def test_a_complete_but_NON_DURABLE_package_is_never_met():
    """Every required control IS satisfied here, which is what makes `met` tempting.

    The store answered from a process-local fallback, so the package vanishes on restart and
    a reviewer could not go back and check it. A completeness verdict nobody can re-read is
    not evidence of completeness - the same rule the artefact join pins as "a memory-mode
    store is not durable evidence".
    """
    result = _result(
        _svc(
            _FakeEvidence(
                _indeterminate(
                    EvidencePackageBlocker.STORE_NOT_DURABLE,
                    required_count=19,
                    satisfied_count=19,
                    durable=False,
                )
            )
        )
    )
    assert result.verdict is not RequirementVerdict.MET, (
        "a non-durable package was graded complete; the evidence lives in a process dict"
    )
    assert "durable" in result.reason.lower()


# ═══════════ the two kinds added 2026-12-02, and the separations they buy ═══════════
#
# `UnmeasurableKind` gained `NOT_DECLARED` and `NOT_DURABLE`, both carved out of
# `READ_FAILED`. Everything in this section is newly EXPRESSIBLE - before the change these
# three conditions were one kind, so no test could have told them apart. The assertions are
# about the SEPARATIONS rather than about the labels: each kind names a different fix, and a
# kind that names the wrong fix sends a person to the wrong surface, which is the whole
# reason the enum has one member per problem.


def test_NOT_DECLARED_is_neither_a_broken_store_nor_an_assessed_none_apply():
    """THE THREE-WAY SEPARATION, asserted in one test because it is one property.

    Three conditions, three different people, three different fixes:

      * nobody declared the frameworks       -> `not-declared`   -> the use-case OWNER
      * the frameworks were assessed as none -> `no-population`  -> nobody; it is DONE
      * the store could not be read          -> `read-failed`    -> an ENGINEER

    TWO OF THESE WERE ONE KIND UNTIL 2026-12-02, and the cost was not cosmetic in either
    direction. Collapsing the first into the THIRD - which is what shipped - makes an
    omission read as a broken store, and `read-failed` is the kind an engineer triages
    first, so a census of it across the estate returned exactly this and concluded the
    opposite of the truth. Collapsing the first into the SECOND would be worse: an
    unanswered question would read as a finished governance step, which is the source
    platform's defect `govern_use_case_gates` records as "the absence of the mapping is read
    as the absence of the obligation".

    ASSERTED AS A SET, not as three independent identities, so a future edit that makes any
    two of them equal fails here even if each one individually still looks defensible.
    """
    not_declared = _result(_svc(_FakeEvidence(_Package()), frameworks=_UNDECLARED))
    none_apply = _result(
        _svc(_FakeEvidence(_indeterminate(EvidencePackageBlocker.NO_FRAMEWORK_IN_SCOPE)))
    )
    read_failed = _result(_svc(_FakeEvidence(raises=True)))

    kinds = [
        not_declared.unmeasurable_kind,
        none_apply.unmeasurable_kind,
        read_failed.unmeasurable_kind,
    ]
    assert kinds == [
        UnmeasurableKind.NOT_DECLARED,
        UnmeasurableKind.NO_POPULATION,
        UnmeasurableKind.READ_FAILED,
    ], f"the three conditions no longer map to three different fixes: {kinds}"
    assert len(set(kinds)) == 3, (
        f"two of the three conditions collapsed onto one kind ({kinds}) - an omission, a "
        "completed assessment and a broken store need three different people"
    )

    # And the SENTENCES must separate too, because the kind is for a machine and the reason
    # is what a human acts on. Each one names its own subject and nobody else's.
    omission = not_declared.reason or ""
    assessed = none_apply.reason or ""
    broken = read_failed.reason or ""
    assert "Nobody has declared which regulatory frameworks" in omission, omission
    assert "Declare the frameworks on the use-case record" in omission, omission
    assert "absent rather than zero" in assessed, assessed
    assert "not a measured shortfall" in broken, broken
    # The omission must not borrow either of the other two sentences - the two mis-readings
    # this kind exists to prevent. Asserted on the OTHER arms' own distinctive clauses
    # rather than on a bare word like "assessed", so a legitimate rewording of the omission
    # cannot fail this while a genuine collapse still does.
    assert "absent rather than zero" not in omission, (
        f"the omission reason claims an assessed empty population: {omission}"
    )
    assert "not a read failure" in omission, omission


def test_NOT_DURABLE_is_never_met_and_is_not_a_READ_FAILURE():
    """EVERY CONTROL IS SATISFIED HERE, WHICH IS WHAT MAKES BOTH WRONG ANSWERS TEMPTING.

    `met` is the obvious one and `test_a_complete_but_NON_DURABLE_package_is_never_met`
    above already refuses it. The second wrong answer is the one this test adds: `read-failed`
    was the kind this arm carried until 2026-12-02, and the gate service's own map said so in
    writing - "the least-wrong of the six available kinds rather than a perfect fit". It is
    wrong because the read WORKED, perfectly; what failed is DURABILITY, and the remedy is to
    configure a real store rather than to retry or to chase an IAM grant.

    NEWLY EXPRESSIBLE: before `NOT_DURABLE` existed, no assertion could distinguish this from
    a dead store, so the distinction lived only in the published sentence.
    """
    result = _result(
        _svc(
            _FakeEvidence(
                _indeterminate(
                    EvidencePackageBlocker.STORE_NOT_DURABLE,
                    required_count=19,
                    satisfied_count=19,
                    durable=False,
                )
            )
        )
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.verdict is not RequirementVerdict.MET, (
        "every required control is satisfied and the package was graded complete anyway - "
        "a completeness verdict a reviewer cannot re-read is not evidence of completeness"
    )
    assert result.unmeasurable_kind is UnmeasurableKind.NOT_DURABLE
    assert result.unmeasurable_kind is not UnmeasurableKind.READ_FAILED, (
        "a successful read of a non-durable store was reported as a FAILED read, which "
        "sends an engineer to retry a call that worked"
    )
    reason = result.reason or ""
    # The reason must concede the completeness AND refuse to publish it, in that order -
    # that pairing is the whole argument for the verdict.
    assert "Every required control carries measured evidence" in reason, reason
    assert "not durable" in reason, reason
    assert "process-local fallback" in reason, reason


def test_the_blockers_reachable_on_INDETERMINATE_map_to_PAIRWISE_DISTINCT_kinds():
    """NO TWO ACTIONABLE BLOCKERS MAY SHARE A KIND, which is what the enum is for.

    The map is consulted ONLY when the package verdict is `indeterminate`, and five blockers
    arrive that way. Each names a different fix - declare the frameworks, nothing (it is
    assessed), get the framework into the store, retry or grant, configure a durable store -
    so two of them sharing a kind means a dashboard filter cannot separate two different
    pieces of work. That is precisely the state this file pinned until 2026-12-02, when
    `scope-not-supplied` and `store-not-durable` both sat on `read-failed` alongside the real
    `read-failed`: three conditions, one label, one of them genuinely a broken store.

    THE TWO EXCLUSIONS ARE NAMED AND JUSTIFIED RATHER THAN OMITTED. `evidence-not-recorded`
    and `evidence-illustrative-only` DO share `read-failed` with each other, deliberately:
    both arrive from the store with `package_verdict == "incomplete"`, which the evaluator
    grades as a MEASURED UNMET naming the shortfall, so their map entries are defensive and
    unreachable here. An unexplained exclusion would make this test shrinkable by adding a
    name to a list, so the list is asserted to be exactly those two.
    """
    defensive = {
        EvidencePackageBlocker.EVIDENCE_NOT_RECORDED.value,
        EvidencePackageBlocker.EVIDENCE_ILLUSTRATIVE_ONLY.value,
    }
    reachable = {
        b.value for b in EvidencePackageBlocker if b.value not in defensive
    }
    # Cardinality pin, so the "reachable" set cannot be shrunk by moving a member into the
    # exclusion above without that showing up in a diff.
    assert len(defensive) == 2 and len(reachable) == 5, (
        f"the reachable/defensive split moved: {sorted(reachable)} vs {sorted(defensive)}. "
        "A new blocker needs a decision about which side it is on, and a member moved into "
        "the defensive set needs the `incomplete`-verdict argument to hold for it."
    )
    kinds = {b: _EVIDENCE_BLOCKER_KIND[b] for b in sorted(reachable)}
    assert len(set(kinds.values())) == len(kinds), (
        f"two blockers an operator can actually hit share one UnmeasurableKind: {kinds}. "
        "They need different fixes, so they need different kinds - collapsing them is the "
        "state this file pinned until 2026-12-02."
    )


# ═════════════════════════ the read itself ═════════════════════════


def test_an_unwired_evidence_service_is_READ_FAILED_and_says_so():
    result = _result(_svc(None))
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "not 'the package is incomplete'" in result.reason.replace("’", "'")


def test_a_raising_read_is_READ_FAILED_not_an_incomplete_package():
    result = _result(_svc(_FakeEvidence(raises=True)))
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "not a measured shortfall" in result.reason


def test_a_None_package_is_READ_FAILED_rather_than_a_crash():
    """The store's contract says this cannot happen, which is why it is tested.

    A gate engine that trusts another workstream's never-returns-None promise absolutely is
    one refactor away from an AttributeError that takes out all 31 verdicts.
    """
    result = _result(_svc(_ReturnsNone()))
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    # ASSERTING THE SPECIFIC REASON, because a mutation removing the guard SURVIVED without
    # it. The defensive `getattr` chain downstream already copes with `package=None`, so the
    # verdict and the kind are identical with and without the guard - what the guard
    # actually buys is a reason that NAMES the broken contract instead of reporting an
    # empty verdict vocabulary. That is the whole value of the four lines, so that is what
    # the test has to pin.
    assert "returned no package at all" in result.reason, result.reason


def test_a_plain_string_verdict_reads_the_same_as_the_enum():
    """BOTH SHAPES, because these objects are serialised on paths this module does not own.

    The store sends `EvidencePackageVerdict` members and every other fixture here uses them,
    so this is the one test covering the string form - which a `model_dump()` anywhere on
    the path produces. It is not hypothetical: `_enum_value`'s strict predecessor,
    `getattr(v, "value", None)`, returned `None` for a plain string and reported every such
    verdict as "the compliance workstream's verdict vocabulary has moved" - a confident
    upstream accusation produced by this module's own extraction.
    """
    result = _result(_svc(_FakeEvidence(_Package(package_verdict="complete"))))
    assert result.verdict is RequirementVerdict.MET, result.reason


def test_a_non_string_non_enum_verdict_is_REFUSED_rather_than_stringified():
    """`_enum_value` returns None for a shape it does not recognise, deliberately.

    ADDED THE THIRD ASSERTION AFTER A MUTATION SURVIVED. The first version checked only the
    verdict and the kind, and `return str(inner)` passes both: `"42"` matches no branch, so
    the evaluator falls through to the same final `unmeasurable` either way. The
    distinguishing effect is in the PUBLISHED REASON - with the refusal it reports a verdict
    of `None`, with `str()` it reports `'42'`, which reads as though the compliance
    workstream had introduced a verdict called "42". A gate that cannot tell those apart is
    not testing the refusal at all.
    """
    result = _result(_svc(_FakeEvidence(_Package(package_verdict=42, blockers=[]))))
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "None" in result.reason, result.reason
    assert "'42'" not in result.reason, (
        "the unrecognised shape was stringified into the published reason, which invents an "
        f"upstream verdict name: {result.reason}"
    )


def test_an_unrecognised_verdict_is_unmeasurable_rather_than_silently_unmet():
    """A vocabulary change upstream must not read as a finding about the use case."""
    result = _result(
        _svc(_FakeEvidence(_Package(package_verdict="partially-splendid", blockers=[])))
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert "moved" in result.reason


# ═════════════════════════ the denominator ═════════════════════════


def test_the_declared_frameworks_are_passed_as_the_scope():
    """THE DENOMINATOR IS THE USE CASE'S OWN DECLARATION, not a second read of the table.

    Asserted on what the store was ASKED, because the whole honesty property depends on the
    scope being this use case's declared frameworks - a store asked with the wrong scope
    returns a confident answer to a different question.
    """
    fake = _FakeEvidence(_Package())
    _result(_svc(fake))
    assert fake.calls, "the evidence store was never asked"
    uc_id, scope = fake.calls[0]
    assert uc_id == UC
    assert scope == tuple(FRAMEWORKS), f"the store was asked with scope {scope}"


def test_nothing_declared_is_unmeasurable_and_blames_the_DECLARATION_not_the_store():
    """NOT DECLARED IS NOT NONE-APPLY, and the two must not land on the same verdict.

    With no frameworks declared there is no denominator, so the package cannot be judged.
    The store's own `scope-not-supplied` arm answers it, and this gate maps that to
    `not-declared` - but the REASON is what matters here: it must point at the unanswered
    declaration, because telling an operator the evidence store failed sends them to the
    wrong surface entirely.

    THE KIND WAS `read-failed` UNTIL 2026-12-02 AND THAT WAS THE WRONG LABEL ON A RIGHT
    TEST. This test's original form asserted `READ_FAILED` because that was the least-wrong
    of the kinds then available, while its own assertions (and its name) insisted the
    DECLARATION was at fault - so the test and the kind it pinned disagreed, and the test
    was the half that was right. `read-failed` is the kind an engineer triages first because
    it says a store is broken, so it sent somebody to investigate the compliance-evidence
    store when the action is "declare the frameworks on the use-case record", and it polluted
    the one signal that would surface a real integration defect. `UnmeasurableKind
    .NOT_DECLARED` now exists, the evaluator cannot even reach this line unless the registry
    read SUCCEEDED (`_declared_list` returns its own `read-failed` outcome first), and the
    reason was reworded off "were not available to this read" for the same reason.

    WHAT MUST NOT CHANGE IS THE TWO SEPARATIONS BELOW, which are the point of the test:
    `not-declared` must stay distinct from `no-population` (an ASSESSED "none apply" - a
    COMPLETED governance step, see `test_no_framework_in_scope_is_NO_POPULATION_and_never_met`)
    and distinct from `read-failed` (a broken store). Collapsing it into the first is the
    defect `govern_use_case_gates` records about the source platform - "the absence of the
    mapping is read as the absence of the obligation" - and this test refused exactly that
    collapse when it was attempted.
    """
    fake = _FakeEvidence(_Package())
    result = _result(_svc(fake, frameworks=_UNDECLARED))
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.NOT_DECLARED
    reason = result.reason or ""
    # The REASON names the OMISSION and the ACTION, and disclaims the read - asserted on all
    # three because the kind alone does not reach the operator, the sentence does.
    assert "Nobody has declared which regulatory frameworks" in reason, reason
    assert "Declare the frameworks on the use-case record" in reason, reason
    assert "not a read failure" in reason, reason
    assert "not a statement about the evidence store" in reason, reason
    # And it must not go back to blaming the read. This exact clause was the old wording,
    # and it was false by construction: a failed registry read returns one branch earlier.
    assert "were not available" not in reason, (
        f"the reason blames the READ for an omission the read did not cause: {reason}"
    )
    # THE TWO SEPARATIONS. Neither is redundant with the identity assertion above - they are
    # what a future collapse would break, and they say so in their own messages.
    assert result.unmeasurable_kind is not UnmeasurableKind.NO_POPULATION, (
        "an UNANSWERED question was reported as an ASSESSED 'none apply' - a completed "
        "governance step - which is the source platform's defect reintroduced"
    )
    assert result.unmeasurable_kind is not UnmeasurableKind.READ_FAILED, (
        "an omission was reported as a broken store, which is the triage error that sent "
        "somebody to the wrong surface"
    )


def test_the_FIRST_recognised_blocker_decides_the_reason_AND_the_kind_not_the_last():
    """ORDER MATTERS AND NOTHING OBSERVED IT UNTIL A MUTATION SURVIVED.

    The store appends blockers most-fundamental-first - a missing scope is a bigger problem
    than an illustrative item - so the evaluator reports the first it recognises. Reversing
    the loop survived the whole suite, because every other test here supplies exactly ONE
    blocker and a single-element list reads the same in both directions.

    THE PREMISE THIS TEST WAS WRITTEN ON EXPIRED ON 2026-12-02, AND THE PROPERTY DID NOT.
    It used to say "both blockers here map to `read-failed`, so the KIND cannot distinguish
    them: the REASON is the observable". That was true of the old mapping and is now FALSE:
    `scope-not-supplied` maps to `not-declared` and `evidence-illustrative-only` still maps
    to `read-failed`, so the same pair of blockers now produces two DIFFERENT kinds. Leaving
    the docstring alone would have left a stale justification sitting over a test that still
    passed, which is this module's most-repeated failure shape.

    SO THE ORDERING IS RE-ESTABLISHED MORE STRONGLY RATHER THAN RELOCATED. The pair is kept,
    because it is the realistic one - an undeclared scope and an illustrative item genuinely
    co-occur - and the assertions now pin BOTH observables: the kind must be the FIRST
    blocker's and the reason must be the FIRST blocker's. A reversed loop is caught twice
    over, and the kind assertion is the stronger of the two because a machine filters on it.
    `test_the_FIRST_recognised_blocker_decides_the_REASON_when_the_kind_cannot` below keeps
    the old premise alive on a pair that still SHARES a kind, so the reason-ordering half is
    not left resting on the kind assertion.

    The failure being prevented is unchanged: sending an operator to re-record an
    illustrative item when the actual problem is that nobody declared the frameworks.
    """
    result = _result(
        _svc(
            _FakeEvidence(
                _Package(
                    package_verdict=EvidencePackageVerdict.INDETERMINATE,
                    blockers=[
                        EvidencePackageBlocker.SCOPE_NOT_SUPPLIED,
                        EvidencePackageBlocker.EVIDENCE_ILLUSTRATIVE_ONLY,
                    ],
                    required_count=None,
                    satisfied_count=0,
                )
            )
        )
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    assert result.unmeasurable_kind is UnmeasurableKind.NOT_DECLARED, (
        f"the LAST blocker decided the KIND ({result.unmeasurable_kind}); the store orders "
        "them most-fundamental-first, and `read-failed` on an undeclared scope is the "
        "mis-triage the two kinds were separated to stop"
    )
    assert "Nobody has declared which regulatory frameworks" in result.reason, result.reason
    assert "ILLUSTRATIVE" not in result.reason, (
        "the LAST blocker decided the reason; the store orders them most-fundamental-first "
        f"and this sends the reader at the wrong problem: {result.reason}"
    )
    # Both blockers must still be visible somewhere, or the reader loses information the
    # store took the trouble to publish.
    assert "evidence-illustrative-only" in result.observed
    assert "scope-not-supplied" in result.observed


def test_the_FIRST_recognised_blocker_decides_the_REASON_when_the_kind_cannot():
    """THE ORDERING TEST ABOVE, ON A PAIR THAT STILL SHARES ONE KIND.

    WHY BOTH TESTS EXIST. The pair above now produces two different kinds, so its strongest
    assertion is the kind - and a kind assertion cannot show that the REASON follows the
    same ordering. This pair can: the store's own `read-failed` blocker and
    `evidence-illustrative-only` both map to `UnmeasurableKind.READ_FAILED`, so the kind is
    identical whichever end of the list wins and the published sentence is the only
    observable. That is the exact premise the test above was written on, preserved here
    rather than lost when the kinds diverged.

    The pair is realistic, not contrived: a failed partition read and an illustrative item
    are independent conditions, and the store reports the read failure as the more
    fundamental of the two. `read-failed` has no arm in `_evidence_blocker_reason`, so it
    falls to the generic sentence that NAMES the blocker - which is what makes the two
    reasons distinguishable here at all.
    """
    result = _result(
        _svc(
            _FakeEvidence(
                _Package(
                    package_verdict=EvidencePackageVerdict.INDETERMINATE,
                    blockers=[
                        EvidencePackageBlocker.READ_FAILED,
                        EvidencePackageBlocker.EVIDENCE_ILLUSTRATIVE_ONLY,
                    ],
                    required_count=None,
                    satisfied_count=0,
                )
            )
        )
    )
    assert result.verdict is RequirementVerdict.UNMEASURABLE
    # The kind is the SAME for both members, which is the point - it cannot adjudicate.
    assert result.unmeasurable_kind is UnmeasurableKind.READ_FAILED
    assert (
        _EVIDENCE_BLOCKER_KIND[EvidencePackageBlocker.READ_FAILED.value]
        is _EVIDENCE_BLOCKER_KIND[EvidencePackageBlocker.EVIDENCE_ILLUSTRATIVE_ONLY.value]
    ), (
        "these two blockers no longer share a kind, so this test's whole premise is gone - "
        "pick another pair that does share one, or delete this test and say why in the "
        "ordering test above"
    )
    assert "read-failed" in result.reason, result.reason
    assert "ILLUSTRATIVE" not in result.reason, (
        "the LAST blocker decided the reason on a pair whose kinds are identical, so "
        f"nothing but the sentence could have caught it: {result.reason}"
    )


def test_the_package_read_is_MEMOISED_at_the_accessor():
    """TESTED AT THE ACCESSOR, because at the readiness level the memo is unobservable.

    The first version of this test called `get_readiness` once and asserted `<= 1` reads -
    which passes whether or not the memo exists, since REQ-18 is its only caller and the
    evaluator runs once. A mutation that deleted the memo entirely SURVIVED it. That is a
    vacuous test, and the same shape as the REQ-28 memo test written one iteration earlier.

    So this asks the accessor directly: two calls with the same (use case, scope) must reach
    the store once. The memo is a CORRECTNESS property, not only a cost one - two
    requirements reading two snapshots of one use case could disagree on one report - and it
    has to be tested as one.
    """
    from services.govern_use_case_gate_service import _Signals

    fake = _FakeEvidence(_Package())
    signals = _Signals(_svc(fake), include_live_signals=False)
    first = signals.evidence_package(UC, list(FRAMEWORKS))
    second = signals.evidence_package(UC, list(FRAMEWORKS))
    assert len(fake.calls) == 1, (
        f"the evidence store was read {len(fake.calls)} times for one (use case, scope) - "
        f"the memo is gone"
    )
    assert first is second, "the memo returned a different object, so it is not memoising"


def test_the_routes_LAZY_import_of_the_evidence_service_actually_resolves():
    """THE STAGED-IMPORT GATE CANNOT SEE THIS, AND I ALREADY GOT IT WRONG ONCE.

    `_compliance_evidence_service` in `api/routes/govern_use_case_portfolio.py` imports the
    compliance router's accessor INSIDE the function body, so
    `scripts/check-staged-imports.sh` - which asks whether the staged tree imports - passes
    whatever name is in there. Its first version named
    `api.routes.govern_compliance.get_evidence_service`: wrong module AND wrong function.
    That was caught by grepping for the symbol, which is a snapshot; this is the durable
    version of the same check.

    THE SYMBOL IS PRIVATE, which is exactly why it needs pinning rather than trusting. A
    leading underscore is the convention for "may be renamed without notice", and this is
    the one place outside its own module that depends on it. Asserted by RESOLVING it, not
    by grepping the source for the import line - a grep passes for a line that names a
    symbol which no longer exists.

    It is not CALLED: that would build an AWS client. Resolving the attribute is the whole
    property at risk.
    """
    import importlib
    import inspect

    routes = importlib.import_module("api.routes.govern_use_case_portfolio")
    wrapper = getattr(routes, "_compliance_evidence_service", None)
    assert callable(wrapper), "the gate route lost its compliance-evidence builder"

    # Parse the module/symbol out of the wrapper rather than restating them here, so this
    # test follows the code if the target legitimately moves.
    lines = [
        line.strip()
        for line in inspect.getsource(wrapper).splitlines()
        if line.strip().startswith("from ") and " import " in line
    ]
    assert len(lines) == 1, f"expected exactly one lazy import, found {lines}"
    module_path, _, names = lines[0][len("from "):].partition(" import ")
    symbol = names.split(" as ")[0].strip()

    target = importlib.import_module(module_path.strip())
    assert hasattr(target, symbol), (
        f"{module_path.strip()} has no attribute {symbol!r} - the gate engine's lazy import "
        f"would raise at request time, and no import gate can see it"
    )
    assert callable(getattr(target, symbol))


def test_a_DIFFERENT_scope_is_a_different_read_rather_than_a_cache_hit():
    """The scope IS the denominator, so it must be part of the key.

    Keying on the use-case id alone would serve the first scope's answer to a question about
    a different scope - a confident answer to a question nobody asked.
    """
    from services.govern_use_case_gate_service import _Signals

    fake = _FakeEvidence(_Package())
    signals = _Signals(_svc(fake), include_live_signals=False)
    signals.evidence_package(UC, ["soc2"])
    signals.evidence_package(UC, ["soc2", "eu-ai-act"])
    assert len(fake.calls) == 2, (
        f"two different framework scopes shared one cache entry ({len(fake.calls)} read(s)) "
        f"- the second question was answered with the first question's package"
    )
