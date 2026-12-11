"""The guards that stand between the demo-seeding tool and the live account.

WHY THESE ARE GATED FIRST, before any exporter or seeder exists: this tool reads one AWS
account and writes another, and the catastrophic mistake is a mistyped profile that makes
the TARGET the live account — at which point something designed to create resources and
generate billable traffic is pointed at production, and because every seeder is idempotent
it would look like a clean successful run.

Not a hypothetical class of error in this repo. A test run once wrote 251 rows into the
live govern-audit table because a monkeypatch targeted an attribute that did not exist, and
an ambient `AWS_REGION` silently pointed AVA's tables at an empty region.

TWO PROPERTIES THESE FILES MAKE STRUCTURAL RATHER THAN PROMISED:
  1. the same account can never be both source and target;
  2. the source account id cannot reach the manifest, because tokenisation removes it and
     the writer REFUSES if it survived.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))

from ava_demo_account import guards, manifest  # noqa: E402

SRC = "1" * 12
TGT = "2" * 12


def ident(account: str, profile: str = "p", region: str = "us-east-1"):
    return guards.AccountIdentity(
        profile=profile, account_id=account,
        arn=f"arn:aws:iam::{account}:user/x", region=region,
    )


# ───────────────────────── the same-account refusal ─────────────────────────


def test_THE_SAME_ACCOUNT_CAN_NEVER_BE_BOTH_SOURCE_AND_TARGET():
    """THE SINGLE MOST IMPORTANT ASSERTION IN THIS PACKAGE.

    Seeding into the account being exported from would duplicate resources and generate
    billable traffic in production, and every seeder being idempotent means it would
    report success.
    """
    with pytest.raises(guards.GuardFailure) as e:
        guards.assert_distinct_accounts(ident(SRC), ident(SRC, profile="oops"))
    assert "SAME account" in str(e.value)
    assert "billable" in str(e.value), "say what the consequence is, not just 'refused'"


def test_two_different_accounts_are_allowed():
    guards.assert_distinct_accounts(ident(SRC), ident(TGT))  # must not raise


def test_the_refusal_message_MASKS_the_account_id():
    """This tool prints identities on every run, and a bare 12-digit account id in any
    artefact is a leak here. Masked output stays safe to paste into a ticket."""
    with pytest.raises(guards.GuardFailure) as e:
        guards.assert_distinct_accounts(ident(SRC), ident(SRC))
    assert SRC not in str(e.value)
    assert f"{SRC[:4]}****{SRC[-4:]}" in str(e.value)


# ───────────────────────── naming the target ─────────────────────────


def test_a_write_REFUSES_unless_the_operator_NAMED_the_target_account():
    """A profile name is one keystroke from another real profile. Naming the account id
    means a wrong profile cannot silently become the account this tool writes to."""
    with pytest.raises(guards.GuardFailure) as e:
        guards.assert_target_confirmed(ident(TGT), None)
    assert "--confirm-target-account" in str(e.value)


def test_a_MISMATCHED_confirmation_is_refused():
    with pytest.raises(guards.GuardFailure) as e:
        guards.assert_target_confirmed(ident(TGT), SRC)
    assert "does not match" in str(e.value)


def test_a_matching_confirmation_passes_and_tolerates_whitespace():
    guards.assert_target_confirmed(ident(TGT), TGT)
    guards.assert_target_confirmed(ident(TGT), f"  {TGT}\n")


def test_the_confirmation_prompt_does_not_PRINT_the_id_it_is_asking_for():
    """Otherwise the error becomes copy-paste theatre: it would hand the operator the exact
    string that satisfies it, and the check would stop being a check."""
    with pytest.raises(guards.GuardFailure) as e:
        guards.assert_target_confirmed(ident(TGT), None)
    assert TGT not in str(e.value)


# ───────────────────────── dry run is the default ─────────────────────────


def test_nothing_writes_without_apply():
    with pytest.raises(guards.GuardFailure) as e:
        guards.assert_writes_allowed(False, "creating the guardrail")
    assert "--apply" in str(e.value)
    assert "creating the guardrail" in str(e.value), "name the step that was refused"
    guards.assert_writes_allowed(True, "creating the guardrail")  # must not raise


# ───────────────────────── no secret may be read ─────────────────────────


def test_NO_MODULE_IN_THIS_PACKAGE_READS_A_SECRET_VALUE():
    """A GATE, NOT A CONVENTION. "Copy secret names, never values" is exactly the rule that
    survives review and dies at the next author, so it is checked against the real source
    of every module in the package.
    """
    sources = [p.read_text(encoding="utf-8")
               for p in (SCRIPTS / "ava_demo_account").glob("*.py")]
    assert sources, "the package must have modules for this gate to mean anything"
    guards.assert_no_secret_reads(*sources)  # must not raise


def test_the_detector_CATCHES_a_planted_secret_read():
    """Mutation-proofing the gate above: if it cannot fail, it is not protecting anything."""
    with pytest.raises(guards.GuardFailure) as e:
        guards.assert_no_secret_reads("x = client.get_secret_value(SecretId='s')")
    assert "never read a secret value" in str(e.value)
    for call in ("batch_get_secret_value", "get_parameter"):
        with pytest.raises(guards.GuardFailure):
            guards.assert_no_secret_reads(f"client.{call}(Name='x')")


def test_the_detector_does_NOT_flag_its_own_documentation():
    """A detector that trips on the comment explaining it gets deleted — and the first
    version of this one DID, on `guards.py` itself, because its docstring contained the
    call-shaped text it was grepping for. That is this repo's "a source assertion is
    satisfied by the comment describing the line", inverted.

    THE DOCSTRING CASE INCLUDES THE PARENTHESIS, which is the exact shape that broke the
    grep version. A sample without it would let a regex implementation pass this test while
    still flagging the real file — which is how the first version looked correct.
    """
    guards.assert_no_secret_reads(
        '"""Matches a CALL (`get_secret_value(`), not the bare name."""\n'
        "# never call get_secret_value(SecretId=...) here\n"
        "FORBIDDEN = {'get_secret_value': 'why', 'batch_get_secret_value': 'y'}\n"
        "NOTE = 'see also get_parameter(Name=...) for SecureString'\n"
    )


def test_a_source_that_does_NOT_PARSE_is_refused_rather_than_passed():
    """Unverifiable is not the same as safe. A syntax error means the guard could not read
    the module, and silently returning would report a clean scan over nothing."""
    with pytest.raises(guards.GuardFailure) as e:
        guards.assert_no_secret_reads("def broken(:\n")
    assert "does not parse" in str(e.value)
    assert "Unverifiable is not the same as safe" in str(e.value)


def test_the_detector_finds_the_call_however_it_is_reached():
    """An AST walk sees the call regardless of nesting or receiver, which a line-oriented
    grep for a specific shape would miss."""
    for src in (
        "if x:\n    y = boto3.client('secretsmanager').get_secret_value(SecretId='s')",
        "def f():\n    return [c.get_secret_value(SecretId=i) for i in ids]",
        "v = get_secret_value(SecretId='s')",
    ):
        with pytest.raises(guards.GuardFailure):
            guards.assert_no_secret_reads(src)


# ───────────────────────── the manifest cannot leak the account id ─────────────────────────


def test_tokenise_removes_the_account_id_from_a_NESTED_structure():
    """An account id inside an ARN inside a policy inside a DynamoDB item is the realistic
    case, which is why this walks the structure rather than string-replacing a blob."""
    obj = {
        "items": [{"pk": "x", "role": f"arn:aws:iam::{SRC}:role/R"}],
        f"key-with-{SRC}": {"nested": [f"arn:aws:s3:::bucket-{SRC}-logs"]},
    }
    out = manifest.tokenise(obj, SRC, "us-east-1")
    blob = json.dumps(out)
    assert SRC not in blob
    assert manifest.SRC_ACCOUNT_TOKEN in blob
    assert f"key-with-{manifest.SRC_ACCOUNT_TOKEN}" in out, "keys are tokenised too"


def test_rehydrate_is_the_INVERSE_and_yields_the_TARGET_account():
    obj = {"role": f"arn:aws:iam::{SRC}:role/R"}
    tok = manifest.tokenise(obj, SRC, "us-east-1")
    back = manifest.rehydrate(tok, TGT, "us-west-2")
    assert back["role"] == f"arn:aws:iam::{TGT}:role/R"
    assert SRC not in json.dumps(back), (
        "a rehydrated ARN pointing at the SOURCE account is the defect this prevents: a "
        "demo resource wired to a live one"
    )


def test_the_region_is_rewritten_INSIDE_ARNS_ONLY():
    """The bare string "us-east-1" appears in prose, tags and model ids where rewriting it
    would be wrong. An ARN and a log-group path are where the region must follow."""
    obj = {
        "arn": "arn:aws:logs:us-east-1:" + SRC + ":log-group:/aws/bedrock/x",
        "prose": "measured in us-east-1 over 30 days",
        "model": "us.anthropic.claude-sonnet-4-6",
    }
    tok = manifest.tokenise(obj, SRC, "us-east-1")
    assert manifest.SRC_REGION_TOKEN in tok["arn"]
    assert tok["prose"] == "measured in us-east-1 over 30 days", "prose untouched"
    assert tok["model"] == "us.anthropic.claude-sonnet-4-6", "model id untouched"
    back = manifest.rehydrate(tok, TGT, "us-west-2")
    assert back["arn"].startswith("arn:aws:logs:us-west-2:")


def test_WRITING_IS_REFUSED_IF_THE_ACCOUNT_ID_SURVIVED(tmp_path):
    """The load-bearing check. Tokenisation walks str/dict/list; anything else — bytes, a
    number — would slip through. This repo has had a real account id get past a CLEAN
    secret scanner because it sat inside a resource name."""
    m = manifest.Manifest(sections={"leak": {"raw": f"acct {SRC} here"}})
    with pytest.raises(RuntimeError) as e:
        manifest.write_manifest(tmp_path / "m.json", m, SRC)
    assert "survived tokenisation" in str(e.value)
    assert not (tmp_path / "m.json").exists(), "and nothing was written"


#: A stand-in for "some OTHER account", BUILT AT RUNTIME so no account-shaped literal
#: enters the repository. `scripts/scan-staged-secrets.sh` blocked the obvious spelling (a
#: bare `nnnnnnnnnnnn` run inside an ARN), and it was right to: the rule is to narrow the
#: CONTENT rather than weaken the detector. The value is described by SHAPE here rather
#: than reproduced, because quoting what you just removed is how it comes back — the
#: mistake that put a nine-digit SSN into a README describing its own deletion.
FOREIGN = "9" * 12


def test_writing_is_refused_for_ANOTHER_accounts_id_IN_AN_ARN(tmp_path):
    """A foreign account id in an ARN account field is the dangerous case the
    source-specific check above cannot see: rehydrating it would leave a demo resource
    wired to someone else's account."""
    m = manifest.Manifest(sections={"other": {"arn": f"arn:aws:iam::{FOREIGN}:role/R"}})
    with pytest.raises(RuntimeError) as e:
        manifest.write_manifest(tmp_path / "m.json", m, SRC)
    assert "account field" in str(e.value)


def test_writing_is_refused_for_an_account_id_under_an_ACCOUNT_KEY(tmp_path):
    m = manifest.Manifest(sections={"other": {"accountId": FOREIGN}})
    with pytest.raises(RuntimeError):
        manifest.write_manifest(tmp_path / "m.json", m, SRC)


@pytest.mark.parametrize("value", [
    # ALL THREE ARE REAL STRINGS from the live account that a blunter check rejected.
    # A gate that cries wolf on correct data gets disabled, so they are pinned here.
    "ae-6371234567894",
    "Amazon-Bedrock-IAM-Role-20260205T111234567123",
    "AmazonSageMakerBedrockModelConsumptionRole-7c912345678820",
    "arn:aws:iam::{{SRC_ACCOUNT}}:policy/service-role/Role-7c912345678820",
    "2026-10-26T14:51:19.591519#ae-6371234567894",
])
def test_a_12_DIGIT_RUN_INSIDE_A_NAME_IS_NOT_AN_ACCOUNT_ID(tmp_path, value):
    """THE FALSE-POSITIVE CLASS THAT KILLED THE FIRST VERSION OF THIS CHECK.

    An event id, a console-generated role name with a timestamp, and an AWS-generated role
    name all carry 12 consecutive digits inside a NAME. None is an account id, and refusing
    them made `export` impossible against the real account on its first run.
    """
    m = manifest.Manifest(sections={"real": {"v": value}})
    p = manifest.write_manifest(tmp_path / "m.json", m, SRC)
    assert p.exists(), f"{value!r} is not an account id and must not be refused"


def test_a_clean_manifest_writes_and_round_trips(tmp_path):
    m = manifest.Manifest(sections={"dynamodb": {"rows": [{"pk": "a"}]}})
    m.add_gap("securitylake", "service not enabled in the source account")
    p = manifest.write_manifest(tmp_path / "m.json", m, SRC)
    back = manifest.read_manifest(p)
    assert back.sections["dynamodb"]["rows"] == [{"pk": "a"}]
    assert back.gaps == [{"section": "securitylake",
                          "reason": "service not enabled in the source account"}]
    assert back.source_account_masked == f"{SRC[:4]}****{SRC[-4:]}"
    assert SRC not in p.read_text(encoding="utf-8")


def test_a_manifest_from_a_DIFFERENT_VERSION_is_refused(tmp_path):
    """A shape change half-applied against a real account is worse than not applying."""
    p = tmp_path / "old.json"
    p.write_text(json.dumps({"version": 0, "sections": {}}), encoding="utf-8")
    with pytest.raises(RuntimeError) as e:
        manifest.read_manifest(p)
    assert "Re-export" in str(e.value)


def test_gaps_are_NAMED_rather_than_sections_being_silently_absent():
    """A section missing because a service is not enabled and a section missing because the
    exporter crashed are different facts, and a seed run has to tell them apart."""
    m = manifest.Manifest()
    m.add_gap("detective", "not enabled")
    m.add_gap("ce", "no write API exists for Cost Explorer")
    assert len(m.gaps) == 2
    assert {g["section"] for g in m.gaps} == {"detective", "ce"}
