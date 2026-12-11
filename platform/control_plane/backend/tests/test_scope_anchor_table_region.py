"""The prioritization and business-cases tables must resolve their region like every other.

Both were built from `settings.AWS_REGION` directly instead of
`region_config.table_region(...)`, which meant `PRIORITIZATION_TABLE_REGION`,
`BUSINESS_CASES_TABLE_REGION` and `CONTROL_PLANE_TABLE_REGION` were silently ignored on those
two paths. They are not the only two left - 20 `region=settings.AWS_REGION` constructions
alongside a `*_TABLE_NAME` remain elsewhere in the backend - but they are the two the use-case
scope work anchors on, and govern_data_source_probes.py already registered both with
`table_key="PRIORITIZATION"` / `"BUSINESS_CASES"` and resolved them through table_region(), so
the status page and the API disagreed about where these tables were.

"Silently" is the whole reason this is worth a test file. A misrouted read does raise
ResourceNotFoundException, but PrioritizationService.list()/get() and
BusinessCaseService.list()/get() each catch that exact code and return [] / None behind a
logger.warning - so relocating the control plane and leaving these two behind renders as "no
use cases" and "no business cases" inside a 200, with no failing request anywhere. The
prioritization table holds the use-case scope anchor, so that empty answer would unattribute
every dashboard joined to it.

Two things are asserted throughout, and the second is the one that actually catches
regressions:

  1. the overrides now win, in the documented precedence; and
  2. with nothing set, the resolved region is byte-identical to what the raw
     `settings.AWS_REGION` pass produced. A "fix" that changed the effective region of a
     shipped deployment would be a far worse bug than the one being fixed.
"""

import pytest

from core import region_config
from core import aws_clients
from core.config import settings

#: The two keys this change adds as call sites. Both are the settings prefix of the table's
#: `*_TABLE_NAME`, underscore form, which is what table_region() interpolates into the env
#: var name - so "BUSINESS_CASES", never "BUSINESS-CASES" or "BUSINESSCASES".
ANCHOR_KEYS = ("PRIORITIZATION", "BUSINESS_CASES")


@pytest.fixture(autouse=True)
def _no_region_overrides(monkeypatch):
    """Start every test from "nothing is overridden".

    table_region() reads `os.getenv` on each call rather than a cached settings field, so
    delenv is enough and no settings reload is needed. CONTROL_PLANE_TABLE_REGION *is* a
    settings field, so that one is patched on the object.
    """
    for key in ANCHOR_KEYS:
        monkeypatch.delenv(f"{key}_TABLE_REGION", raising=False)
    monkeypatch.setattr(settings, "CONTROL_PLANE_TABLE_REGION", "")
    yield


# ---------------------------------------------------------------------------
# 1. The no-op requirement: unchanged default resolution
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("key", ANCHOR_KEYS)
@pytest.mark.parametrize("aws_region", ["us-east-2", "us-east-1", "eu-west-1", "ap-southeast-2"])
def test_with_nothing_set_the_resolved_region_equals_the_old_raw_pass(monkeypatch, key, aws_region):
    """This is the regression gate, not a tautology.

    The old code passed `settings.AWS_REGION` verbatim. `(settings.AWS_REGION or
    "us-east-1").strip()` is what table_region() falls through to, and for every non-empty
    region the two are the same string - which is what makes routing through table_region()
    safe to ship without touching a single deployment's effective region.
    """
    monkeypatch.setattr(settings, "AWS_REGION", aws_region)

    assert region_config.table_region(key) == (settings.AWS_REGION or "us-east-1").strip()
    assert region_config.table_region(key) == aws_region


def test_the_two_anchor_tables_resolve_together_by_default(monkeypatch):
    """Nothing set means one region for both, which is the single-region common case."""
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")

    assert region_config.table_region("PRIORITIZATION") == "us-east-2"
    assert region_config.table_region("BUSINESS_CASES") == "us-east-2"


@pytest.mark.parametrize("key", ANCHOR_KEYS)
def test_an_empty_aws_region_resolves_to_a_region_instead_of_to_empty(monkeypatch, key):
    """The single intentional divergence from the old behaviour, pinned so it stays intentional.

    The raw pass handed boto3 `region_name=""`, which does not fall through to a default - it
    either picks up AWS_DEFAULT_REGION from the ambient environment or raises NoRegionError
    from deep inside botocore. table_region() resolves "us-east-1", matching control_region()
    and every other control-plane table. No shipped configuration reaches this branch
    (docker-compose.yaml pins `AWS_REGION=${AWS_REGION:-us-east-2}`, whose colon form
    substitutes the default for empty as well as unset), which is exactly why it needs a test
    rather than a deployment to notice a change.
    """
    monkeypatch.setattr(settings, "AWS_REGION", "")

    assert region_config.table_region(key) == "us-east-1"
    assert region_config.table_region(key) == (settings.AWS_REGION or "us-east-1").strip()


@pytest.mark.parametrize("key", ANCHOR_KEYS)
def test_a_whitespace_padded_aws_region_is_stripped(monkeypatch, key):
    """boto3 does not strip, and `region_name=" us-east-2 "` builds an unreachable endpoint."""
    monkeypatch.setattr(settings, "AWS_REGION", "  us-east-2  ")

    assert region_config.table_region(key) == "us-east-2"


# ---------------------------------------------------------------------------
# 2. Precedence: per-table override, then shared, then AWS_REGION
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("key", ANCHOR_KEYS)
def test_a_per_table_override_wins_over_aws_region(monkeypatch, key):
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")
    monkeypatch.setenv(f"{key}_TABLE_REGION", "eu-west-1")

    assert region_config.table_region(key) == "eu-west-1"


def test_a_per_table_override_does_not_leak_to_its_sibling(monkeypatch):
    """Relocating one table must move one table.

    These two keys share a prefix in prose but not in code, and a bug that collapsed them
    would look correct in every single-table test. A leak here is a split-brain write target:
    the business-cases table would be read from a region Terraform never created it in.
    """
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")
    monkeypatch.setenv("PRIORITIZATION_TABLE_REGION", "eu-west-1")

    assert region_config.table_region("PRIORITIZATION") == "eu-west-1"
    assert region_config.table_region("BUSINESS_CASES") == "us-east-2"
    # ... and the reverse direction, so neither name is the privileged one.
    assert region_config.table_region("GUARDRAILS") == "us-east-2"


def test_control_plane_table_region_relocates_both_anchor_tables(monkeypatch):
    """The knob whose whole purpose is "move every control-plane table at once".

    Before this change it moved every table except these two, which is worse than not
    existing: the operator who set it got a control plane split across two regions with the
    scope anchor left behind, and a 200 with an empty list as the only symptom.
    """
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")
    monkeypatch.setattr(settings, "CONTROL_PLANE_TABLE_REGION", "eu-west-1")

    for key in ANCHOR_KEYS:
        assert region_config.table_region(key) == "eu-west-1"


@pytest.mark.parametrize("key", ANCHOR_KEYS)
def test_the_per_table_override_beats_the_shared_one(monkeypatch, key):
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")
    monkeypatch.setattr(settings, "CONTROL_PLANE_TABLE_REGION", "eu-west-1")
    monkeypatch.setenv(f"{key}_TABLE_REGION", "ap-southeast-2")

    assert region_config.table_region(key) == "ap-southeast-2"


@pytest.mark.parametrize("key", ANCHOR_KEYS)
def test_aws_region_is_the_final_fallback(monkeypatch, key):
    """Explicitly: both override layers absent, AWS_REGION answers."""
    monkeypatch.setattr(settings, "AWS_REGION", "ap-southeast-2")

    assert region_config.table_region(key) == "ap-southeast-2"
    assert region_config.table_region(key) == region_config.control_region()


@pytest.mark.parametrize("key", ANCHOR_KEYS)
@pytest.mark.parametrize("blank", ["", "   "])
def test_an_override_set_to_blank_falls_through_rather_than_resolving_to_blank(
    monkeypatch, key, blank
):
    """Empty means "no override", and that is a documented intent, not a degenerate case.

    docker-compose.yaml deliberately uses the plain `${VAR-default}` form for table-region
    overrides so a deployer can write `GUARDRAILS_TABLE_REGION=` to mean "fall through to
    AWS_REGION". If blank were taken literally, that instruction would hand boto3 an empty
    region instead.
    """
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")
    monkeypatch.setenv(f"{key}_TABLE_REGION", blank)

    assert region_config.table_region(key) == "us-east-2"


@pytest.mark.parametrize("key", ANCHOR_KEYS)
def test_a_blank_shared_override_also_falls_through(monkeypatch, key):
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")
    monkeypatch.setattr(settings, "CONTROL_PLANE_TABLE_REGION", "   ")

    assert region_config.table_region(key) == "us-east-2"


def test_the_key_is_normalised_so_the_hyphen_form_reads_the_same_env_var(monkeypatch):
    """`business-cases` and `BUSINESS_CASES` must not be two different tables.

    table_region() upper-cases and swaps hyphens for underscores, so a caller who passes the
    route-ish hyphen form still reads BUSINESS_CASES_TABLE_REGION. Without this, a second
    call site spelled the other way would quietly stop honouring the override while looking
    identical at the call.
    """
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")
    monkeypatch.setenv("BUSINESS_CASES_TABLE_REGION", "eu-west-1")

    assert region_config.table_region("business-cases") == "eu-west-1"
    assert region_config.table_region(" business_cases ") == "eu-west-1"


# ---------------------------------------------------------------------------
# 3. The startup report still tells the truth about these two tables
# ---------------------------------------------------------------------------


def test_the_tier_1_report_row_is_an_honest_statement_about_these_two_tables(monkeypatch, tmp_path):
    """No new rows were added, so the tier-1 row has to already cover them - check that it does.

    `resolution_report()` builds its tier-1 row from `table_region("")`, the empty key, which
    skips the per-table branch and therefore reports exactly what any table without its own
    override resolves to. That is a claim about these two tables, and it is only true while
    they have no override of their own - so this asserts the equality rather than assuming it.
    """
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")
    monkeypatch.setattr(settings, "GOVERN_AWS_REGION", "us-east-2")
    monkeypatch.setattr(settings, "GOVERN_AWS_REGION_DECLARED", False)
    monkeypatch.setattr(
        settings, "GOVERN_REGIONS_CONFIG_PATH", str(tmp_path / "governed_regions.json")
    )
    monkeypatch.setattr(region_config, "_cache", None)
    monkeypatch.setattr(region_config, "_cache_mtime", None)
    monkeypatch.delenv("GUARDRAILS_TABLE_REGION", raising=False)

    rows = {r["tier"]: r for r in region_config.resolution_report()}

    # Deliberately unchanged: the report is one row per tier, not a per-table inventory.
    assert set(rows) == {"1 control plane", "2 governed fleet", "3 guardrails table"}

    tier1 = rows["1 control plane"]["region"]
    for key in ANCHOR_KEYS:
        assert region_config.table_region(key) == tier1

    # And the row follows the shared override, so it keeps being true after a relocation.
    monkeypatch.setattr(settings, "CONTROL_PLANE_TABLE_REGION", "eu-west-1")
    relocated = {r["tier"]: r for r in region_config.resolution_report()}["1 control plane"]
    assert relocated["region"] == "eu-west-1"
    for key in ANCHOR_KEYS:
        assert region_config.table_region(key) == relocated["region"]


def test_a_per_table_override_makes_the_tier_1_row_stop_describing_that_table(monkeypatch, tmp_path):
    """The known limit of not adding rows, asserted rather than left as a surprise.

    Set PRIORITIZATION_TABLE_REGION and the startup report no longer states where the
    prioritization table is - the tier-1 row describes the tables that inherited. This is the
    concrete cost of keeping the report at one row per tier, and it is recorded here so the
    next person weighing a per-table report row has the evidence instead of an opinion.
    """
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")
    monkeypatch.setattr(settings, "GOVERN_AWS_REGION", "us-east-2")
    monkeypatch.setattr(settings, "GOVERN_AWS_REGION_DECLARED", False)
    monkeypatch.setattr(
        settings, "GOVERN_REGIONS_CONFIG_PATH", str(tmp_path / "governed_regions.json")
    )
    monkeypatch.setattr(region_config, "_cache", None)
    monkeypatch.setattr(region_config, "_cache_mtime", None)
    monkeypatch.setenv("PRIORITIZATION_TABLE_REGION", "eu-west-1")

    rows = {r["tier"]: r for r in region_config.resolution_report()}

    assert rows["1 control plane"]["region"] == "us-east-2"
    assert region_config.table_region("PRIORITIZATION") == "eu-west-1"
    assert not any("eu-west-1" in r["region"] for r in rows.values()), (
        "if this starts passing eu-west-1 the report grew a row; update the comment in "
        "resolution_report() and the tier-set assertion above"
    )


# ---------------------------------------------------------------------------
# 4. The routes actually pass the resolved region to the service
# ---------------------------------------------------------------------------
#
# The two tests above prove table_region() resolves correctly; these prove the routes call it.
# Both halves are needed - the bug being fixed was a correct resolver with two call sites that
# never reached it, so a suite that only tested the resolver would have passed throughout.


class _Recorder:
    """Stand-in for the real service: captures ctor kwargs, touches no AWS."""

    def __init__(self, **kwargs):
        self.kwargs = kwargs


@pytest.fixture
def prioritization_route(monkeypatch):
    from api.routes import prioritization as mod

    aws_clients.invalidate()
    monkeypatch.setattr(mod, "PrioritizationService", _Recorder)
    return mod


@pytest.fixture
def business_cases_route(monkeypatch):
    from api.routes import business_cases as mod

    aws_clients.invalidate()
    monkeypatch.setattr(mod, "BusinessCaseService", _Recorder)
    return mod


def test_the_prioritization_route_builds_its_service_in_the_tables_region(
    monkeypatch, prioritization_route
):
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")

    default = prioritization_route.get_service().kwargs
    assert default["region"] == "us-east-2", "must not change today's effective region"
    assert default["table_name"] == settings.PRIORITIZATION_TABLE_NAME

    aws_clients.invalidate()
    monkeypatch.setenv("PRIORITIZATION_TABLE_REGION", "eu-west-1")
    assert prioritization_route.get_service().kwargs["region"] == "eu-west-1"

    monkeypatch.delenv("PRIORITIZATION_TABLE_REGION")
    aws_clients.invalidate()
    monkeypatch.setattr(settings, "CONTROL_PLANE_TABLE_REGION", "ap-southeast-2")
    assert prioritization_route.get_service().kwargs["region"] == "ap-southeast-2"


def test_the_business_cases_route_builds_its_service_in_the_tables_region(
    monkeypatch, business_cases_route
):
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")

    default = business_cases_route.get_service().kwargs
    assert default["region"] == "us-east-2", "must not change today's effective region"
    assert default["table_name"] == settings.BUSINESS_CASES_TABLE_NAME

    aws_clients.invalidate()
    monkeypatch.setenv("BUSINESS_CASES_TABLE_REGION", "eu-west-1")
    assert business_cases_route.get_service().kwargs["region"] == "eu-west-1"

    monkeypatch.delenv("BUSINESS_CASES_TABLE_REGION")
    aws_clients.invalidate()
    monkeypatch.setattr(settings, "CONTROL_PLANE_TABLE_REGION", "ap-southeast-2")
    assert business_cases_route.get_service().kwargs["region"] == "ap-southeast-2"


def test_neither_route_reads_the_other_tables_override(
    monkeypatch, prioritization_route, business_cases_route
):
    """The key strings are the actual risk in this change - a typo here resolves, silently.

    `table_region("BUSINESS_CASE")` or `table_region("PRIORITISATION")` returns a perfectly
    valid region (AWS_REGION) and ignores the override forever. Nothing errors. Asserting each
    route responds to its OWN env var and not its neighbour's is what pins the spelling.
    """
    monkeypatch.setattr(settings, "AWS_REGION", "us-east-2")
    monkeypatch.setenv("BUSINESS_CASES_TABLE_REGION", "eu-west-1")

    assert prioritization_route.get_service().kwargs["region"] == "us-east-2"
    assert business_cases_route.get_service().kwargs["region"] == "eu-west-1"
