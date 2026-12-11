"""The Bedrock input contract for guardrail create/update, pinned to the service model.

TWO DEFECTS, ONE SHAPE
----------------------
Both bugs this file guards were cases of AVA holding a belief about the Bedrock API that
the API does not share, with no test that could notice.

1. `_update_bedrock_guardrail` did `params.pop("name", None)` under the comment "cannot
   change name after creation". `UpdateGuardrailRequest` marks `name` REQUIRED, so the
   call raised `ParamValidationError` client-side on every single invocation - the update
   feature has never worked, not once since the method was written. `update_template`
   caught it, wrote a FAILED status row, and the route returned 200.

2. `_build_bedrock_params` truncated the guardrail name to 63. The API maximum is 50. A
   cap LOOSER than the API's is the dangerous direction: it waves through exactly the
   values AWS will reject, so the truncation that exists to prevent a failure is the
   reason the failure is a surprise.

WHY THE CONSTANTS ARE ASSERTED AGAINST botocore, NOT AGAINST LITERALS
---------------------------------------------------------------------
A test that said `assert _BEDROCK_NAME_MAX == 50` would restate the source file and
agree with it, including when both are wrong - which is precisely how 63 survived. So
every limit below is read out of the installed service model at runtime and compared to
the constant the service uses. If AWS changes a limit, or someone edits a constant to
make a failure go away, these fail and name the field.

WHAT botocore DOES AND DOES NOT CATCH - measured, because it decides the test strategy
---------------------------------------------------------------------------------------
botocore's client-side parameter validation enforces `required` members and `min`, but
NOT `max`. Verified here by `test_botocore_does_not_enforce_max_so_the_cap_is_load_bearing`.
That asymmetry is exactly why the two bugs in this file behaved so differently:

  * the missing `name` raised `ParamValidationError` LOCALLY, on every call, so the
    feature was dead in every environment including one with no AWS credentials; and
  * the over-long name would NOT have been caught locally at all. It travels to AWS and
    comes back as a server-side `ValidationException`, which is why it is only observable
    against a real account - and why a wrong cap in AVA is the only thing between an
    operator and that rejection. There is no client-side net underneath it.

`Stubber` is used rather than a MagicMock because Stubber runs that real input validation
and asserts the expected parameters. A permissive mock would have let the missing `name`
through and reported a pass. Note the existing guardrail tests DID use Stubber - the
update bug survived because this path had NO test at all.
"""

import datetime
import re

import boto3
import pytest
from botocore.exceptions import ParamValidationError
from botocore.stub import Stubber

from models.guardrail import (
    DeniedTopic,
    GuardrailStatus,
    GuardrailTemplate,
    PiiAction,
    SensitiveRegexConfig,
)
from services.guardrail_service import (
    _BEDROCK_DESCRIPTION_MAX,
    _BEDROCK_NAME_MAX,
    _BEDROCK_REGEX_DESCRIPTION_MAX,
    _BEDROCK_TOPIC_DEFINITION_MAX,
    _BEDROCK_TOPIC_EXAMPLES_MAX,
    _BEDROCK_TOPIC_NAME_MAX,
    GuardrailService,
)

#: Never a real account id in a test.
_ACCOUNT = "123456789012"

_WHEN = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)


def _arn(gid: str) -> str:
    return f"arn:aws:bedrock:us-east-1:{_ACCOUNT}:guardrail/{gid}"


def _bedrock():
    return boto3.client(
        "bedrock",
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


class _RecordingTable:
    def __init__(self):
        self.writes = []

    def put_item(self, Item):  # noqa: N803 - boto3's own parameter name
        self.writes.append(Item)


def _service(client=None):
    """A GuardrailService with no DynamoDB resource and no auto-sync.

    __new__ skips __init__ deliberately: __init__ builds a DynamoDB resource, a
    CloudWatch client and may auto-sync, none of which the param-building behaviour
    depends on.
    """
    svc = GuardrailService.__new__(GuardrailService)
    svc.bedrock_client = client or _bedrock()
    svc.table = _RecordingTable()
    svc._store_error = None
    return svc


def _active(**kw) -> GuardrailTemplate:
    t = GuardrailTemplate(
        name=kw.pop("name", "Market Surveillance Guardrail"),
        description=kw.pop("description", "a template"),
        guardrail_id=kw.pop("guardrail_id", "abcdefghijkl"),
        **kw,
    )
    t.status = GuardrailStatus.ACTIVE
    return t


# --- the model is the source of truth ------------------------------------------------


def _member_meta(operation: str, member: str) -> dict:
    shape = _bedrock().meta.service_model.operation_model(operation).input_shape
    return shape.members[member].metadata


def _nested_meta(path: list) -> dict:
    """Walk CreateGuardrailRequest by member name, stepping through list members."""
    shape = _bedrock().meta.service_model.operation_model("CreateGuardrail").input_shape
    for part in path:
        shape = shape.member if part == "[]" else shape.members[part]
    return shape.metadata


def test_update_guardrail_requires_name_in_the_service_model():
    """The fact the `pop` contradicted. Read from botocore, not remembered."""
    shape = _bedrock().meta.service_model.operation_model("UpdateGuardrail").input_shape
    assert "name" in shape.required_members, (
        "UpdateGuardrail no longer requires `name`. If AWS really relaxed this, the "
        "docstring in _update_bedrock_guardrail needs rewriting - but verify against the "
        "API reference before loosening anything, because the previous belief that `name` "
        "was not required broke every update AVA ever attempted."
    )
    assert sorted(shape.required_members) == [
        "blockedInputMessaging",
        "blockedOutputsMessaging",
        "guardrailIdentifier",
        "name",
    ]


def test_create_guardrail_requires_name_too():
    shape = _bedrock().meta.service_model.operation_model("CreateGuardrail").input_shape
    assert sorted(shape.required_members) == [
        "blockedInputMessaging",
        "blockedOutputsMessaging",
        "name",
    ]


@pytest.mark.parametrize(
    "constant, path, label",
    [
        (_BEDROCK_NAME_MAX, ["name"], "name"),
        (_BEDROCK_DESCRIPTION_MAX, ["description"], "description"),
        (
            _BEDROCK_TOPIC_NAME_MAX,
            ["topicPolicyConfig", "topicsConfig", "[]", "name"],
            "topic name",
        ),
        (
            _BEDROCK_TOPIC_DEFINITION_MAX,
            ["topicPolicyConfig", "topicsConfig", "[]", "definition"],
            "topic definition",
        ),
        (
            _BEDROCK_TOPIC_EXAMPLES_MAX,
            ["topicPolicyConfig", "topicsConfig", "[]", "examples"],
            "topic examples",
        ),
        (
            _BEDROCK_REGEX_DESCRIPTION_MAX,
            [
                "sensitiveInformationPolicyConfig",
                "regexesConfig",
                "[]",
                "description",
            ],
            "regex description",
        ),
    ],
)
def test_every_cap_matches_the_service_model(constant, path, label):
    """Each `_BEDROCK_*_MAX` equals the model's `max` for the member it claims to cap.

    This is the test the 63 would have failed. It is also the test that catches the
    reverse mistake - a cap TIGHTER than the API's silently truncates data AWS would
    have accepted.
    """
    model_max = _nested_meta(path).get("max")
    assert model_max is not None, f"the model no longer publishes a max for {label}"
    assert constant == model_max, (
        f"{label}: AVA caps at {constant}, the Bedrock model's max is {model_max}. "
        "Do not change the test to agree with the code - a cap looser than the API's "
        "waves through exactly the values AWS rejects."
    )


def test_the_old_name_cap_was_looser_than_the_api_allows():
    """Pins the direction of the bug, so nobody reinstates 63 as 'more permissive'."""
    assert _BEDROCK_NAME_MAX == 50
    assert _BEDROCK_NAME_MAX < 63


# --- the name boundary: 50 passes, 51 truncates ---------------------------------------
#
# `bedrock_name_for` builds `ava-` + 8 id chars + `-` + slug = 13 + len(slug), so a
# 37-character slug lands exactly on the 50 limit and a 38-character one goes over.

_PREFIX_LEN = len("ava-") + 8 + len("-")


def test_a_name_landing_exactly_on_the_limit_is_not_truncated():
    """The negative half. A guard that fires when nothing is wrong gets switched off."""
    slug = "a" * (_BEDROCK_NAME_MAX - _PREFIX_LEN)  # 37
    out = GuardrailService.bedrock_name_for(slug, "0123456789abcdef")
    assert len(out) == _BEDROCK_NAME_MAX == 50
    assert out == f"ava-01234567-{slug}"
    assert out.endswith(slug), "a name at the limit must survive intact"


def test_one_character_over_the_limit_is_truncated_to_the_limit():
    slug = "a" * (_BEDROCK_NAME_MAX - _PREFIX_LEN + 1)  # 38
    out = GuardrailService.bedrock_name_for(slug, "0123456789abcdef")
    assert len(out) == _BEDROCK_NAME_MAX == 50
    assert out == f"ava-01234567-{'a' * 37}"


@pytest.mark.parametrize(
    "raw",
    [
        "x" * 500,
        "A B C " * 100,
        "Zurich Compliance Guardrail " * 20,
        "!" * 50,
        "Insider Trading (MNPI), Q3 - 2026",
        "a",
    ],
)
def test_the_built_name_always_satisfies_the_api_contract(raw):
    """Length AND pattern, over adversarial input. The pattern half matters because the
    sanitizer and the cap are separate steps and truncation happens after sanitizing."""
    pattern = _member_meta("CreateGuardrail", "name")["pattern"]
    out = GuardrailService.bedrock_name_for(raw, "abcdef0123456789")
    assert 1 <= len(out) <= _BEDROCK_NAME_MAX
    assert re.fullmatch(pattern, out), f"{out!r} violates {pattern}"
    assert not out.endswith("-"), "truncation must not leave a dangling hyphen"


def test_build_params_name_is_accepted_by_the_real_model():
    """End to end: an absurd template name still produces a CreateGuardrail that validates."""
    svc = _service()
    template = _active(name="Market Surveillance & Trading Compliance Guardrail " * 5)
    params = svc._build_bedrock_params(template)
    assert len(params["name"]) <= _BEDROCK_NAME_MAX

    stub = Stubber(svc.bedrock_client)
    stub.add_response(
        "create_guardrail",
        {
            "guardrailId": "gr1",
            "guardrailArn": _arn("gr1"),
            "version": "DRAFT",
            "createdAt": _WHEN,
        },
        params,
    )
    with stub:
        resp = svc.bedrock_client.create_guardrail(**params)
    assert resp["guardrailId"] == "gr1"


def test_botocore_does_not_enforce_max_so_the_cap_is_load_bearing():
    """The measurement behind this file's strategy, pinned as a test.

    If botocore ever starts enforcing `max`, this fails - and that would be good news
    worth noticing, because it would mean an over-long name becomes a local error instead
    of a round trip to AWS. Until then, AVA's own cap is the ONLY check, which is why
    `test_every_cap_matches_the_service_model` matters more than it looks.
    """
    client = _bedrock()
    over_long = "x" * (_BEDROCK_NAME_MAX * 4)
    stub = Stubber(client)
    stub.add_response(
        "create_guardrail",
        {
            "guardrailId": "gr1",
            "guardrailArn": _arn("gr1"),
            "version": "DRAFT",
            "createdAt": _WHEN,
        },
        {
            "name": over_long,
            "blockedInputMessaging": "a",
            "blockedOutputsMessaging": "b",
        },
    )
    with stub:
        # No ParamValidationError. A real account answers this with ValidationException.
        client.create_guardrail(
            name=over_long, blockedInputMessaging="a", blockedOutputsMessaging="b"
        )


# --- the update call ------------------------------------------------------------------


def test_update_resends_name_and_validates_against_the_real_model():
    """The fix. Stubber runs real param validation, so this fails if `name` is dropped."""
    svc = _service()
    template = _active()
    params = svc._build_bedrock_params(template)
    params["guardrailIdentifier"] = template.guardrail_id

    stub = Stubber(svc.bedrock_client)
    stub.add_response(
        "update_guardrail",
        {
            "guardrailId": template.guardrail_id,
            "guardrailArn": _arn(template.guardrail_id),
            "version": "DRAFT",
            "updatedAt": _WHEN,
        },
        params,
    )
    with stub:
        svc._update_bedrock_guardrail(template)  # raised ParamValidationError before the fix


def test_dropping_name_still_fails_so_the_regression_is_detectable():
    """Proves the bug was real and that this file would catch its return.

    Without this, a future `pop("name")` would only show up as a mysteriously failing
    stub. Here the exact exception and message are pinned.
    """
    svc = _service()
    template = _active()
    params = svc._build_bedrock_params(template)
    params["guardrailIdentifier"] = template.guardrail_id
    params.pop("name")  # exactly what the old code did

    with pytest.raises(ParamValidationError) as excinfo:
        svc.bedrock_client.update_guardrail(**params)
    assert 'Missing required parameter in input: "name"' in str(excinfo.value)


def test_update_template_no_longer_silently_records_a_failure():
    """`update_template` wraps the call in `except Exception` and writes a FAILED row.

    Before the fix that happened on EVERY update. This asserts the end state the caller
    sees is ACTIVE and that the row written says so - the only externally visible
    difference between a working update and the broken one.
    """
    svc = _service()
    template = _active()
    svc.get_template = lambda tid: template

    params = svc._build_bedrock_params(template)
    params["guardrailIdentifier"] = template.guardrail_id
    stub = Stubber(svc.bedrock_client)
    stub.add_response(
        "update_guardrail",
        {
            "guardrailId": template.guardrail_id,
            "guardrailArn": _arn(template.guardrail_id),
            "version": "DRAFT",
            "updatedAt": _WHEN,
        },
        params,
    )

    from models.guardrail import GuardrailTemplateUpdate

    with stub:
        out = svc.update_template(template.template_id, GuardrailTemplateUpdate())

    assert out is not None
    assert out.status == GuardrailStatus.ACTIVE
    assert out.status_history[-1].message == "Guardrail updated successfully"
    assert len(svc.table.writes) == 1
    assert svc.table.writes[0]["status"] == GuardrailStatus.ACTIVE.value


# --- the other caps -------------------------------------------------------------------


def test_a_topic_definition_the_template_model_allows_is_truncated_for_bedrock():
    """`DeniedTopic.definition` is max_length=500; Bedrock's max is 200.

    So a 201-to-500 character definition validated in AVA and was then rejected by AWS -
    the same defect shape as the name cap, in a different field.
    """
    svc = _service()
    template = _active(
        denied_topics=[DeniedTopic(name="Insider Trading", definition="d" * 500)]
    )
    params = svc._build_bedrock_params(template)
    topic = params["topicPolicyConfig"]["topicsConfig"][0]
    assert len(topic["definition"]) == _BEDROCK_TOPIC_DEFINITION_MAX == 200


def test_a_definition_within_the_bedrock_limit_is_untouched():
    svc = _service()
    exact = "d" * _BEDROCK_TOPIC_DEFINITION_MAX
    template = _active(denied_topics=[DeniedTopic(name="Insider Trading", definition=exact)])
    params = svc._build_bedrock_params(template)
    assert params["topicPolicyConfig"]["topicsConfig"][0]["definition"] == exact


def test_a_topic_name_with_punctuation_bedrock_rejects_is_sanitized():
    """Bedrock's topic name pattern is `[0-9a-zA-Z-_ !?.]+` - no parentheses, no commas.

    "Insider Trading (MNPI)" is a name an FSI operator would plausibly type, and it was
    passed through raw, making the whole CreateGuardrail call fail with a
    ValidationException that named a topic rather than the character in it.
    """
    pattern = _nested_meta(["topicPolicyConfig", "topicsConfig", "[]", "name"])["pattern"]
    svc = _service()
    template = _active(
        denied_topics=[
            DeniedTopic(name="Insider Trading (MNPI), Q3", definition="material non-public")
        ]
    )
    params = svc._build_bedrock_params(template)
    name = params["topicPolicyConfig"]["topicsConfig"][0]["name"]
    assert re.fullmatch(pattern, name), f"{name!r} violates {pattern}"
    # The words survive; only the illegal characters are folded out.
    assert "Insider Trading" in name


def test_a_legal_topic_name_is_not_altered():
    svc = _service()
    template = _active(
        denied_topics=[DeniedTopic(name="Market Manipulation", definition="pump and dump")]
    )
    params = svc._build_bedrock_params(template)
    assert params["topicPolicyConfig"]["topicsConfig"][0]["name"] == "Market Manipulation"


def test_a_topic_whose_name_is_entirely_illegal_still_gets_a_name():
    """`name` has min=1, so sanitizing to the empty string would be a different rejection."""
    svc = _service()
    template = _active(denied_topics=[DeniedTopic(name="()&@", definition="d")])
    params = svc._build_bedrock_params(template)
    assert params["topicPolicyConfig"]["topicsConfig"][0]["name"] == "denied-topic"


def test_a_regex_pattern_is_never_truncated():
    """The deliberate non-fix, pinned so it is not 'tidied up' later.

    Bedrock caps `pattern` at 500 and `SensitiveRegexConfig.pattern` declares no maximum,
    so an over-long pattern IS rejected by AWS. That is the correct outcome: slicing a
    regex does not shorten it, it changes what it matches, and a silently different PII
    filter installed under the operator's name is far worse than a visible failure.
    """
    svc = _service()
    long_pattern = "(?:abc|def){1,3}" * 50  # 800 chars, over Bedrock's 500
    template = _active(
        sensitive_regexes=[
            SensitiveRegexConfig(
                name="long", pattern=long_pattern, action=PiiAction.BLOCK
            )
        ]
    )
    params = svc._build_bedrock_params(template)
    sent = params["sensitiveInformationPolicyConfig"]["regexesConfig"][0]["pattern"]
    assert sent == long_pattern, "the pattern must reach AWS intact, or be rejected"
    assert len(sent) > 500, "the fixture must actually exceed Bedrock's limit"

    # Stubber asserts expected params, so this pins that the untruncated pattern is what
    # goes on the wire. botocore will NOT reject it (see the max test above) - AWS answers
    # with ValidationException, and a visible rejection is the intended outcome.
    stub = Stubber(svc.bedrock_client)
    stub.add_response(
        "create_guardrail",
        {
            "guardrailId": "gr1",
            "guardrailArn": _arn("gr1"),
            "version": "DRAFT",
            "createdAt": _WHEN,
        },
        params,
    )
    with stub:
        svc.bedrock_client.create_guardrail(**params)


def test_a_regex_description_is_truncated_because_it_enforces_nothing():
    svc = _service()
    template = _active(
        sensitive_regexes=[
            SensitiveRegexConfig(
                name="ssn-like",
                pattern=r"\d{3}-\d{2}-\d{4}",
                description="x" * 2000,
                action=PiiAction.BLOCK,
            )
        ]
    )
    params = svc._build_bedrock_params(template)
    desc = params["sensitiveInformationPolicyConfig"]["regexesConfig"][0]["description"]
    assert len(desc) == _BEDROCK_REGEX_DESCRIPTION_MAX == 1000


def test_the_description_cap_keeps_a_short_description_intact():
    """The measured-zero analogue for a string: the cap must not alter what already fits."""
    svc = _service()
    template = _active(description="Standard FSI guardrail")
    params = svc._build_bedrock_params(template)
    assert params["description"] == "Standard FSI guardrail"
