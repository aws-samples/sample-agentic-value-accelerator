"""A region conflict must FAIL, not silently pick a third region.

This suite exists because of a measured incident, and the shape of it is the reason the
assertion under test is fatal rather than a warning.

A backend process was reading its governed Bedrock estate and its own control-plane
DynamoDB tables from us-west-2. Nothing was broken in any file: the committed .env said
us-east-2 and compose said us-east-1 for the governed fleet. An AMBIENT `AWS_REGION`
in the operator's shell - set by no profile script and no .aws/config, so nobody chose
it - beat the .env, because compose precedence is `shell environment > .env`. Tier 2 then
INHERITED tier 1, since GOVERN_AWS_REGION was unset.

Nothing raised. us-west-2 holds none of the 21 control-plane tables, so DescribeTable
returned ResourceNotFoundException and the incident store rendered as "unreachable"; the
governed estate was read in a region with no S3 invocation-log destination, so five
non-repudiation controls reported `not_met` against evidence of absence that was
true of us-west-2 and false of the estate anybody governs. Every one of those reads
returned HTTP 200.

So the property being pinned is not "the regions are correct" - no process can know that.
It is: when the resolution CONTRADICTS what the deployment stated, the process refuses to
start, because a measured zero from the wrong region is indistinguishable from an honest
finding of absence at every later point.
"""

import os

import pytest

from core import region_config, region_scope
from core.config import settings
from core.region_config import RegionResolutionError


@pytest.fixture(autouse=True)
def _isolated(monkeypatch, tmp_path):
    """Neutralise every ambient influence on tier resolution.

    The governed-set cache is a module global keyed on file mtime, so without this the
    first test to run decides what the rest observe. The .env cross-check is pointed at a
    directory with no .env for the same reason: the developer running this suite may well
    have the very file the incident involved.
    """
    monkeypatch.setattr(
        settings, "GOVERN_REGIONS_CONFIG_PATH", str(tmp_path / "governed_regions.json")
    )
    monkeypatch.setattr(region_config, "_cache", None)
    monkeypatch.setattr(region_config, "_cache_mtime", None)
    monkeypatch.setattr(region_config, "_ENV_FILE_CANDIDATES", (str(tmp_path / ".env"),))
    monkeypatch.setattr(settings, "CONTROL_PLANE_TABLE_REGION", "")
    monkeypatch.setattr(settings, "REGION_TIERS_EXPECTED", "")
    monkeypatch.setattr(settings, "REGION_ENV_FILE_CROSSCHECK", True)
    monkeypatch.delenv("GUARDRAILS_TABLE_REGION", raising=False)
    yield


def _configure(monkeypatch, control, governed, declared=True):
    monkeypatch.setattr(settings, "AWS_REGION", control)
    monkeypatch.setattr(settings, "GOVERN_AWS_REGION", governed)
    monkeypatch.setattr(settings, "GOVERN_AWS_REGION_DECLARED", declared)


# ---------------------------------------------------------------------------
# 1. A conflict fails the startup assertion rather than silently choosing
# ---------------------------------------------------------------------------


def test_control_plane_region_conflict_raises(monkeypatch):
    """The exact incident: resolution lands on us-west-2, the deployment stated us-east-2."""
    _configure(monkeypatch, control="us-west-2", governed="us-east-1")
    monkeypatch.setattr(
        settings, "REGION_TIERS_EXPECTED", "control=us-east-2,governed=us-east-1"
    )
    with pytest.raises(RegionResolutionError) as exc:
        region_config.assert_resolution()
    msg = str(exc.value)
    # Both the region found and the region stated must appear, or the operator cannot tell
    # which half is wrong from the failure alone.
    assert "us-west-2" in msg
    assert "us-east-2" in msg


def test_governed_region_conflict_raises(monkeypatch):
    _configure(monkeypatch, control="us-east-2", governed="us-west-2")
    monkeypatch.setattr(settings, "REGION_TIERS_EXPECTED", "governed=us-east-1")
    with pytest.raises(RegionResolutionError) as exc:
        region_config.assert_resolution()
    assert "us-east-1" in str(exc.value)
    assert "tier 2" in str(exc.value)


def test_agreement_does_not_raise(monkeypatch):
    """The assertion must be capable of passing, or it proves nothing when it fails."""
    _configure(monkeypatch, control="us-east-2", governed="us-east-1")
    monkeypatch.setattr(
        settings, "REGION_TIERS_EXPECTED", "control=us-east-2,governed=us-east-1"
    )
    region_config.assert_resolution()
    assert region_config.resolution_conflicts() == []


def test_every_conflict_is_reported_at_once(monkeypatch):
    """Both tiers wrong yields two messages, not the first one found.

    Fixing a region, restarting a container and discovering the next conflict is a slow
    way to learn about two.
    """
    _configure(monkeypatch, control="us-west-2", governed="us-west-2")
    monkeypatch.setattr(
        settings, "REGION_TIERS_EXPECTED", "control=us-east-2,governed=us-east-1"
    )
    conflicts = region_config.resolution_conflicts()
    assert len(conflicts) == 2
    assert any("tier 1" in c for c in conflicts)
    assert any("tier 2" in c for c in conflicts)


def test_unstated_expectation_cannot_conflict(monkeypatch):
    """Nothing stated means nothing to contradict - and that is the check's honest limit.

    Asserted explicitly rather than left implicit, because a reader could reasonably
    assume the assertion protects a deployment that configured nothing. It does not. That
    is what REGION_TIERS_EXPECTED is for.
    """
    _configure(monkeypatch, control="eu-west-1", governed="ap-south-1")
    assert region_config.resolution_conflicts() == []


@pytest.mark.parametrize("spec", ["control", "controll=us-east-2", "control="])
def test_malformed_expectation_raises_rather_than_disabling_the_check(monkeypatch, spec):
    """A typo must not silently switch the guard off.

    This is the standard trap for a setting whose whole job is catching typos: parse
    leniently and the misconfiguration you were guarding against disables the guard.
    """
    _configure(monkeypatch, control="us-east-2", governed="us-east-1")
    monkeypatch.setattr(settings, "REGION_TIERS_EXPECTED", spec)
    with pytest.raises(RegionResolutionError):
        region_config.resolution_conflicts()


def test_ambient_region_beating_a_committed_env_file_is_a_conflict(monkeypatch, tmp_path):
    """The incident's mechanism, with no expectation stated at all.

    Precedence is `shell environment > .env`. The committed file is a statement of intent,
    so when the resolved region disagrees with it the process has been silently relocated.
    This catch needs no configuration, which matters: the deployment that hit this had not
    configured anything.
    """
    env = tmp_path / ".env"
    env.write_text("# comment\nAWS_REGION=us-east-2\nOTHER=1\n", encoding="utf-8")
    monkeypatch.setattr(region_config, "_ENV_FILE_CANDIDATES", (str(env),))
    _configure(monkeypatch, control="us-west-2", governed="us-east-1")

    conflicts = region_config.resolution_conflicts()
    assert len(conflicts) == 1
    assert "us-east-2" in conflicts[0] and "us-west-2" in conflicts[0]
    with pytest.raises(RegionResolutionError):
        region_config.assert_resolution()


def test_env_file_agreement_is_not_a_conflict(monkeypatch, tmp_path):
    env = tmp_path / ".env"
    env.write_text("AWS_REGION=us-east-2\n", encoding="utf-8")
    monkeypatch.setattr(region_config, "_ENV_FILE_CANDIDATES", (str(env),))
    _configure(monkeypatch, control="us-east-2", governed="us-east-1")
    assert region_config.resolution_conflicts() == []


def test_missing_env_file_is_no_second_opinion_not_a_pass(monkeypatch, tmp_path):
    """A missing file must read as "unavailable", never as "they agree".

    Same doctrine as the rest of this module: an unmeasured input is excluded, not
    defaulted. The container case has no .env by construction, so a missing file silently
    standing in for agreement would make the cross-check report success everywhere it
    cannot actually run.
    """
    monkeypatch.setattr(
        region_config, "_ENV_FILE_CANDIDATES", (str(tmp_path / "absent" / ".env"),)
    )
    assert region_config.env_file_declared_region() is None


def test_crosscheck_can_be_disabled_without_disabling_stated_expectations(monkeypatch, tmp_path):
    """Turning off the heuristic must not turn off the explicit statement."""
    env = tmp_path / ".env"
    env.write_text("AWS_REGION=us-east-2\n", encoding="utf-8")
    monkeypatch.setattr(region_config, "_ENV_FILE_CANDIDATES", (str(env),))
    monkeypatch.setattr(settings, "REGION_ENV_FILE_CROSSCHECK", False)
    _configure(monkeypatch, control="us-west-2", governed="us-east-1")
    assert region_config.resolution_conflicts() == []

    monkeypatch.setattr(settings, "REGION_TIERS_EXPECTED", "control=us-east-2")
    with pytest.raises(RegionResolutionError):
        region_config.assert_resolution()


def test_startup_does_not_swallow_the_assertion():
    """main.py must let RegionResolutionError propagate.

    The report next door is best-effort and wrapped in `except Exception -> warning`. The
    assertion sits directly beneath it, and wrapping it the same way would restore exactly
    the silent substitution it prevents - a one-line regression that no behavioural test
    elsewhere would notice, because the app would start and serve wrong numbers.
    """
    main_py = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src", "main.py"
    )
    with open(main_py, "r", encoding="utf-8") as f:
        body = f.read()

    assert "assert_resolution()" in body, "startup no longer asserts the region split"
    # The assertion must not be inside the reporting try block: find the report call and
    # the assertion, and require that no `except` sits between them swallowing it.
    idx = body.index("assert_resolution()")
    line_start = body.rfind("\n", 0, idx) + 1
    indent = len(body[line_start:idx]) - len(body[line_start:idx].lstrip())
    assert indent == 4, (
        "assert_resolution() is indented deeper than the startup hook body, which means "
        "it is nested inside a try/except that can swallow RegionResolutionError"
    )


# ---------------------------------------------------------------------------
# 2. A read against the wrong tier reports UNMEASURED, never zero
# ---------------------------------------------------------------------------


def test_wrong_tier_read_is_unmeasured_not_zero():
    """A ResourceNotFoundException from the wrong region is unmeasured, not "no incidents".

    The live symptom was the incident store reporting "unreachable - no count taken" while
    the table was ACTIVE with 16 items in the control-plane region. The verdict that
    matters is that the failure stayed distinguishable from a real zero: `None`, with a
    reason, and never a 0 that a summary could add up.
    """
    from core.aws_paging import PageResult

    wrong_tier = PageResult(
        items=[],
        failed=True,
        error_code="ResourceNotFoundException",
        error_type="ClientError",
        op="describe_table",
    )
    # `complete` is derived, not settable - which is the point. A failed walk cannot be
    # relabelled complete by a caller that would rather have a number.
    assert wrong_tier.complete is False
    assert wrong_tier.error_code == "ResourceNotFoundException"
    assert wrong_tier.items == []

    measured_zero = PageResult(items=[])
    assert measured_zero.complete is True

    # The load-bearing assertion: the two cases must not be interchangeable. Both carry
    # `items == []`, so any summary that counts `len(items)` without consulting
    # `complete` reports the wrong-region failure as a measured zero - which is exactly
    # how "no S3 destination is configured" became evidence about an estate nobody governs.
    assert len(wrong_tier.items) == len(measured_zero.items)
    assert wrong_tier.complete != measured_zero.complete, (
        "a failed read and a measured empty set must stay distinguishable"
    )


def test_measured_zero_survives():
    """The mirror case, and the reason the above cannot just coerce everything to absent.

    A genuine empty result from the RIGHT region is a finding, and must keep its zero.
    Over-correcting a region bug by treating every empty list as unmeasured would destroy
    real evidence of absence.
    """
    from core.aws_paging import PageResult

    r = PageResult(items=[])
    assert r.complete is True
    assert r.failed is False
    assert r.error_code is None
    assert len(r.items) == 0


# ---------------------------------------------------------------------------
# 3. The control-plane / governed split is declared per reader
# ---------------------------------------------------------------------------


def test_every_govern_route_module_declares_its_region_tier():
    """No Govern surface may leave its tier implicit.

    A number read off a card looks identical whether it covers one region or five, and the
    incident above turned every implicit tier into a wrong one at once. `region_scope`
    exists so the difference is a fact the API can state; this test is what keeps the
    registry complete as route modules are added, since an undeclared module defaults to
    SINGLE_REGION and so advertises a coverage claim nobody actually checked.
    """
    import importlib

    routes_dir = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        "src", "api", "routes",
    )
    modules = sorted(
        f[:-3] for f in os.listdir(routes_dir)
        if f.startswith("govern") and f.endswith(".py") and f != "__init__.py"
    )
    assert modules, "no govern route modules found - test is looking in the wrong place"

    # Import each module directly rather than relying on `import api.routes`. The package
    # __init__ does not re-export every route module - govern_audit_posture is imported
    # by main.py alone - so a package-level import would silently skip surfaces and let an
    # undeclared one pass. Importing by name makes this a property of the module, not of
    # whoever happens to import it.
    for m in modules:
        importlib.import_module(f"api.routes.{m}")

    declared = region_scope.all_scopes()
    missing = [m for m in modules if m not in declared]
    assert not missing, (
        "these Govern route modules do not declare a region scope, so their coverage "
        f"claim is a guess: {missing}"
    )


def test_declared_scopes_are_valid_and_meaningful():
    import api.routes  # noqa: F401

    for surface, entry in region_scope.all_scopes().items():
        assert entry["scope"] in region_scope.VALID_SCOPES, surface
        assert entry["scope"] in region_scope.SCOPE_MEANING, surface


def test_control_plane_and_governed_scopes_are_both_represented():
    """The split is real, so both sides of it must actually appear in the registry.

    If every surface declared the same scope the registry would be decoration. This is the
    cheap check that it is describing a genuine distinction.
    """
    import api.routes  # noqa: F401

    assert region_scope.surfaces_with(region_scope.CONTROL_PLANE), (
        "no surface declares CONTROL_PLANE, yet AVA's own tables are read by several"
    )
    governed = (
        region_scope.surfaces_with(region_scope.MULTI_REGION)
        + region_scope.surfaces_with(region_scope.SINGLE_REGION)
    )
    assert governed, "no surface reads the governed fleet, which cannot be right"
