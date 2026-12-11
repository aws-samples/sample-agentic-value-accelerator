"""Tests for core.model_id — the ONE backend Bedrock model-id normalizer.

Background, because it is what these assertions are actually defending:

Five govern services each carried their own copy of this reduction. Four of them
(govern_developer_ai, govern_invocation_safety, govern_evals, govern_knowledge_bases)
had drifted and omitted the `global.` cross-region inference prefix that the fifth
(govern_models) handled. CloudWatch and CloudTrail report one logical model under a
bare id, a regional id AND a global id, so those four emitted two different keys for
one model — splitting a row in every per-model rollup and breaking the join to the
model catalog, whose ids are the bare form.

Two of the four had a second, measured defect: they reduced an ARN by splitting on its
LAST ':', so `…/amazon.titan-embed-text-v2:0` became the bare string `"0"`. That is
pinned below as a regression test, because it was a visible wrong value on the
knowledge-bases and evaluations surfaces, not a theoretical one.

No real AWS account id appears here; 123456789012 is the documentation placeholder.

Parity with the frontend: `MODEL_ID_REGION_PREFIXES` is asserted against a literal set
here (so this suite fails on backend drift even inside the backend container, which does
not contain the frontend) AND against the TypeScript list when the frontend tree is
present. The frontend half of the pair does the same in
frontend/src/tests/test_model_key.test.ts.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from core.model_id import MODEL_ID_REGION_PREFIXES, canonical_model_id, short_model_name

ACCOUNT = "123456789012"

# The complete set, written out. Changing core.model_id without changing this line is
# meant to fail; see the module docstring for why the literal is deliberate.
EXPECTED_PREFIXES = {"us", "eu", "apac", "us-gov", "global"}

# frontend/src/components/govern/modelKey.ts, relative to this file.
_TS_MODULE = (
    Path(__file__).resolve().parents[2]  # .../platform/control_plane
    / "frontend" / "src" / "components" / "govern" / "modelKey.ts"
)


class TestPrefixSet:
    def test_is_the_full_cross_region_prefix_set(self):
        assert set(MODEL_ID_REGION_PREFIXES) == EXPECTED_PREFIXES

    def test_matches_the_frontend_list(self):
        """Frontend and backend cannot share code, so the two lists are compared here.

        Skipped — loudly — when the frontend tree is absent, which is the case inside the
        backend container (its Dockerfile COPYs only backend/, templates/, aaas/ and the
        applications/ trees). The literal assertion above still runs there, and the
        frontend's own vitest parity test cross-reads this module unconditionally, so the
        drift cannot survive both suites.
        """
        if not _TS_MODULE.exists():
            pytest.skip(
                f"frontend not present at {_TS_MODULE} (expected in the backend "
                "container); prefix PARITY with the frontend was NOT measured by this run"
            )
        source = _TS_MODULE.read_text(encoding="utf-8")
        decl = re.search(r"MODEL_ID_REGION_PREFIXES\s*=\s*\[([^\]]*)\]", source)
        assert decl, f"MODEL_ID_REGION_PREFIXES not found in {_TS_MODULE}"
        frontend_prefixes = set(re.findall(r"'([^']+)'", decl.group(1)))
        assert frontend_prefixes == set(MODEL_ID_REGION_PREFIXES)


class TestCanonicalModelId:
    @pytest.mark.parametrize("prefix", sorted(EXPECTED_PREFIXES))
    def test_strips_every_cross_region_prefix(self, prefix):
        assert (
            canonical_model_id(f"{prefix}.anthropic.claude-opus-4-8")
            == "anthropic.claude-opus-4-8"
        )

    def test_strips_global_specifically(self):
        # The regression: four copies handled `us.` and not `global.`, so one model
        # produced two keys.
        assert canonical_model_id("global.anthropic.claude-opus-4-8") == (
            "anthropic.claude-opus-4-8"
        )

    def test_leaves_a_bare_id_untouched(self):
        assert canonical_model_id("anthropic.claude-opus-4-8") == "anthropic.claude-opus-4-8"
        assert canonical_model_id("amazon.nova-pro-v1:0") == "amazon.nova-pro-v1:0"

    def test_reduces_a_full_arn_and_drops_the_account_id(self):
        arn = f"arn:aws:bedrock:us-east-1:{ACCOUNT}:inference-profile/us.amazon.nova-pro-v1:0"
        out = canonical_model_id(arn)
        assert out == "amazon.nova-pro-v1:0"
        assert ACCOUNT not in out

        assert canonical_model_id(
            "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-opus-4-8"
        ) == "anthropic.claude-opus-4-8"

    def test_reduces_a_global_inference_profile_arn(self):
        arn = (
            f"arn:aws:bedrock:us-east-1:{ACCOUNT}:inference-profile/"
            "global.anthropic.claude-opus-4-8"
        )
        assert canonical_model_id(arn) == "anthropic.claude-opus-4-8"

    def test_keeps_the_version_suffix(self):
        # Regression: the govern_evals / govern_knowledge_bases copies split an ARN on its
        # LAST ':' and returned "0" for every versioned model. Measured, then fixed.
        assert canonical_model_id(
            "arn:aws:bedrock:us-east-1::foundation-model/amazon.titan-embed-text-v2:0"
        ) == "amazon.titan-embed-text-v2:0"
        assert canonical_model_id("us.amazon.nova-pro-v1:0") == "amazon.nova-pro-v1:0"
        assert canonical_model_id(
            "arn:aws:bedrock:us-east-1::foundation-model/"
            "anthropic.claude-3-haiku-20240307-v1:0"
        ) == "anthropic.claude-3-haiku-20240307-v1:0"

    def test_every_form_of_one_model_collapses_to_one_key(self):
        forms = [
            "anthropic.claude-opus-4-8",
            "us.anthropic.claude-opus-4-8",
            "eu.anthropic.claude-opus-4-8",
            "apac.anthropic.claude-opus-4-8",
            "us-gov.anthropic.claude-opus-4-8",
            "global.anthropic.claude-opus-4-8",
            f"arn:aws:bedrock:us-east-1:{ACCOUNT}:inference-profile/"
            "global.anthropic.claude-opus-4-8",
        ]
        assert {canonical_model_id(f) for f in forms} == {"anthropic.claude-opus-4-8"}

    def test_does_not_merge_distinct_models(self):
        ids = [
            "anthropic.claude-opus-4-8",
            "anthropic.claude-sonnet-5",
            "anthropic.claude-haiku-4-5-20251001-v1:0",
            "amazon.nova-pro-v1:0",
            "amazon.nova-lite-v1:0",
        ]
        assert len({canonical_model_id(i) for i in ids}) == len(ids)

    def test_a_region_like_segment_that_is_not_a_prefix_survives(self):
        # Only a leading `<prefix>.` is a cross-region marker. `useast1.` is not in the
        # set and a bare `us` with no dot is not a prefix either.
        assert canonical_model_id("useast1.anthropic.claude-x") == "useast1.anthropic.claude-x"
        assert canonical_model_id("us-anthropic.claude-x") == "us-anthropic.claude-x"

    @pytest.mark.parametrize("empty", ["", None])
    def test_empty_returns_the_fallback(self, empty):
        assert canonical_model_id(empty) == ""
        assert canonical_model_id(empty, fallback="unknown") == "unknown"


class TestShortModelName:
    def test_is_the_same_reduction(self):
        for ident in (
            "global.anthropic.claude-opus-4-8",
            "us.amazon.nova-pro-v1:0",
            f"arn:aws:bedrock:us-east-1:{ACCOUNT}:inference-profile/us.amazon.nova-pro-v1:0",
            "anthropic.claude-sonnet-5",
        ):
            assert short_model_name(ident) == canonical_model_id(ident)

    @pytest.mark.parametrize("empty", ["", None])
    def test_missing_identifier_reads_unknown(self, empty):
        # The contract the CloudTrail / invocation-log joins in govern_developer_ai_service
        # and govern_invocation_safety_service already relied on.
        assert short_model_name(empty) == "unknown"


class TestServicesUseTheSharedHelper:
    """No service may keep a private copy — that is how the drift happened."""

    def test_the_five_services_import_it(self):
        services = Path(__file__).resolve().parents[1] / "src" / "services"
        expected = {
            "govern_models_service.py": "canonical_model_id",
            "govern_developer_ai_service.py": "short_model_name",
            "govern_invocation_safety_service.py": "short_model_name",
            "govern_evals_service.py": "canonical_model_id",
            "govern_knowledge_bases_service.py": "canonical_model_id",
        }
        for filename, symbol in expected.items():
            source = (services / filename).read_text(encoding="utf-8")
            assert f"from core.model_id import {symbol}" in source, filename
            assert "def _short_model(" not in source, f"{filename} grew a local copy again"
            assert "def _canonical_model_id(" not in source, filename

    def test_cost_service_is_left_alone(self):
        """govern_cost._model_from_usage_type is a DIFFERENT key space, deliberately.

        It maps Cost Explorer USAGE_TYPE strings to catalog DISPLAY names
        ('Claude Sonnet 4.5'), not to model ids, so consolidating it into
        core.model_id would be wrong. Pinned so a future sweep does not "finish the
        job" by merging it.
        """
        source = (
            Path(__file__).resolve().parents[1] / "src" / "services" / "govern_cost_service.py"
        ).read_text(encoding="utf-8")
        assert "def _model_from_usage_type(" in source
        assert "from core.model_id import" not in source
