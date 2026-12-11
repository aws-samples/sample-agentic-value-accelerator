"""Govern Auditability — the three questions an auditor asks, and what AVA can answer.

ONE GET, no CRUD, no AWS read. This surface publishes a STATEMENT assembled from declared
structure plus a censused signal list, so `source` is `declared` and says so on the wire.
That is deliberate and it is the honest shape: the statement's claims are about the
PLATFORM's capabilities ("AVA can read guardrail configuration per agent"), which are facts
about the codebase rather than about any account, and probing 600 routes per request to
re-confirm them would pay real latency to tell a reader something a gate already guarantees.

WHAT MAKES IT FALSIFIABLE RATHER THAN PROMOTIONAL, since an auditability claim published by
the thing being audited deserves scepticism:

  * Every signal names a `route` that is asserted to EXIST in the app's own route table by
    `tests/test_auditability_statement.py`. A renamed or deleted capability turns the claim
    red instead of leaving it quietly false - the failure mode of every architecture document.
  * Verdicts reuse the gate engine's `RequirementVerdict` + `UnmeasurableKind`, imported and
    asserted by test to be the imported ones, so this surface cannot drift into a fourth way
    of saying "we do not know". The platform already had four risk vocabularies, and the
    defect fixed on 2026-12-01 was a gate requirement answering from the wrong one.
  * `provenance.confirmed_by_operator` is False. The three QUESTIONS are the operator's,
    verbatim; the MAPPING of AVA machinery onto them is an inference by whoever wrote the
    model. An auditor handed an inference labelled as an approved position has been misled on
    the one surface built to prevent exactly that.
  * `census_complete` separates "we have not finished looking" from "we looked and nothing
    answers this". Three pillars rendered with no signals reads as a three-part auditability
    story - reassuring, and empty.

AND THE ONE THING IT MUST NEVER CLAIM: coverage, never assurance. `met` means evidence can be
produced. It does not mean the control is effective, and a surface that blurred those would
commit the unmeasured-control-rendered-as-a-pass defect on the page that exists to explain
why that defect matters.

VIEWER, not OPERATOR: it reads nothing sensitive and writes nothing. An auditor who cannot
open the auditability statement is a poor joke.

SYNC ON PURPOSE. The handler is a plain `def`, never `async def`, and that is a choice rather
than an oversight even though this route performs NO I/O whatsoever - it assembles declared
structure and returns.

The reasoning is the opposite of the usual one and worth stating, because the usual one does
not apply. Elsewhere in this app a handler is sync because it makes a BLOCKING call (boto3,
DynamoDB) and must therefore run in anyio's worker threadpool rather than stalling the event
loop. Here there is nothing to block on, so `async def` would be harmless on its own merits.
It is still wrong for two reasons:

  1. An `async def` handler runs ON the event loop, so the day somebody adds a blocking read
     to it - a live probe of the routes it cites, say, which is a genuinely tempting
     enhancement - that read stalls every concurrent request in the process instead of
     occupying one of the 40 threadpool tokens. The failure would arrive later and look like
     an unrelated latency problem.
  2. Uniformity is the actual control. The overwhelming majority of this app's route
     handlers are plain `def` (re-derive with `tests/test_route_handler_census_is_current.py`'s
     own `_census()` rather than quoting a figure - this line said "697 of 754" and was
     stale within the hour, because three sessions added routes the same afternoon), and a lone
     `async def` in a sea of them invites the reverse edit ("this one is async, why is mine
     not?"). `tests/test_api_route_handlers_are_sync.py` enforces the convention and requires
     this very comment, which is why it exists in the form it does.
"""

import logging

from fastapi import APIRouter, Depends

from core import region_scope
from core.rbac import Role, require_role
from models.govern_auditability import AuditabilityStatement, build_statement

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/govern/auditability", tags=["govern-auditability"])

# Region scope, declared for GET /govern/regions/scope. See core/region_scope.py.
#
# CONTROL_PLANE, and its published meaning is exactly right rather than merely closest:
# "AVA's own state, not a view of governed AWS resources. Where that state is a DynamoDB
# table it has one home region; REGION HAS NO MEANING FOR THE REST." This statement is
# declared structure plus a censused signal list - facts about the codebase's capabilities,
# not a reading of any account - so there is no region for a reader to mis-attribute a
# number to.
#
# ADDED BECAUSE A GATE DEMANDED IT, and the gate's message is the better explanation:
# "these Govern route modules do not declare a region scope, so their coverage claim is a
# guess." A surface that reports what the platform can evidence, while leaving the region
# its own claims apply to undeclared, would be making the error it exists to describe.
REGION_SCOPE = region_scope.declare(
    "govern_auditability", region_scope.CONTROL_PLANE, prefix="/govern/auditability"
)


@router.get("/statement", response_model=AuditabilityStatement)
def get_auditability_statement(
    _=Depends(require_role(Role.VIEWER)),
) -> AuditabilityStatement:
    """The auditability statement: three pillars, their signals, coverage and gaps.

    Read `note` and `provenance` before any coverage verdict. Specifically:

      * `census_complete=False` means the signal census is UNFINISHED for the named pillars.
        It does NOT mean nothing answers those questions. A pillar that genuinely has no
        signal carries `coverage.unmeasurable_kind == "no-signal"` as a stated finding.
      * `provenance.confirmed_by_operator=False` always, until an operator confirms the
        mapping. The questions are confirmed; the mapping is not.
      * `measured_signal_count` counts only `kind == "measured"` signals. A declared
        classification and a seeded row are both legitimate content and neither is a
        measurement, so an auditor sizing what they can rely on should read that number
        rather than `signal_count`.
    """
    return build_statement()
