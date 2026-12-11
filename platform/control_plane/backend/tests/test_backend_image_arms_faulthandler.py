"""The shipped image must arm CPython's faulthandler, and it must do it as an ENV.

## Why this is gated rather than trusted

The host-run backend died four times on 2026-12-03/04 with a NATIVE fault. Three of those
deaths produced a bare exit 139 and nothing else - no traceback, no shutdown line, nothing
to tell a crash apart from the harness reaping the process for memory pressure. The fourth
ran with `PYTHONFAULTHANDLER=1` and produced the only hard evidence anyone has:

    Windows fatal exception: access violation
    Current thread ...:
      File "ssl.py", line ..., in do_handshake
      File "urllib3/util/ssl_.py", line ..., in ssl_wrap_socket
      File "urllib3/connection.py", ... connect
      File "botocore/httpsession.py", ... send

36 threads dumped, 41 frames inside `ssl_wrap_socket`, exactly one in `do_handshake` -
which is what identified TLS establishment BREADTH rather than one loud frame as the shared
feature of two otherwise unlike deaths (one served 2 requests, one served 828).

## Why an ENV and not a flag

The CMD invokes the `uvicorn` CONSOLE SCRIPT, so there is no `python` on the command line
to carry `-X faulthandler`. `PYTHONFAULTHANDLER` is read by the interpreter the console
script starts, which this file verifies by running one rather than by asserting it.

Nothing here claims faulthandler fixes anything. It makes the NEXT fault legible.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[1]
DOCKERFILE = BACKEND_ROOT / "Dockerfile"


def _dockerfile_lines() -> list[str]:
    assert DOCKERFILE.is_file(), f"no Dockerfile at {DOCKERFILE}"
    text = DOCKERFILE.read_text(encoding="utf-8")
    # Instructions only. A comment mentioning the variable must not satisfy this gate -
    # the repo has already shipped source assertions that were satisfied by the comment
    # describing the line.
    return [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]


def test_the_image_sets_pythonfaulthandler():
    """The instruction itself, matched as an instruction and not as prose."""
    env_lines = [line for line in _dockerfile_lines() if line.startswith("ENV ")]
    matches = [
        line
        for line in env_lines
        if re.fullmatch(r"ENV\s+PYTHONFAULTHANDLER\s*=\s*1", line)
    ]
    assert matches, (
        "backend/Dockerfile does not set PYTHONFAULTHANDLER=1 as an ENV instruction. "
        "Without it a native fault produces a bare exit 139 with no traceback, which is "
        f"what happened three times on 2026-12-03/04. ENV lines found: {env_lines}"
    )
    assert len(matches) == 1, f"PYTHONFAULTHANDLER set more than once: {matches}"


def test_the_commented_reasoning_survives_beside_it():
    """The comment is the whole value of the line to the next reader.

    An operator seeing an unexplained `PYTHONFAULTHANDLER=1` has no way to know whether it
    costs anything, so the cost and the disclosure judgement are stated in the file. This
    asserts the judgement is still there rather than asserting its wording.
    """
    text = DOCKERFILE.read_text(encoding="utf-8").lower()
    for phrase in ("faulthandler", "exit 139", "console script", "no local variables"):
        assert phrase in text, f"backend/Dockerfile no longer explains {phrase!r}"


def test_the_cmd_is_a_console_script_which_is_why_this_is_an_env():
    """The premise of the ENV choice, pinned so the reasoning cannot silently go stale.

    If the CMD ever became `python -m uvicorn ...`, `-X faulthandler` would be available
    and the comment's argument would need rewriting - so this fails and says so rather
    than leaving a correct-looking explanation of a decision that no longer applies.
    """
    cmds = [line for line in _dockerfile_lines() if line.startswith("CMD [")]
    assert cmds, "no exec-form CMD in backend/Dockerfile"
    final = cmds[-1]
    assert '"uvicorn"' in final and '"python"' not in final, (
        f"the CMD is no longer the uvicorn console script: {final}. The Dockerfile's "
        "comment explains the ENV choice by that fact."
    )


def test_the_variable_really_arms_faulthandler_in_this_interpreter_family():
    """Behavioural half: the env var is honoured by an interpreter nobody passed a flag to.

    The subprocess takes `sys.executable` as an ABSOLUTE path on purpose. `cwd=` sets the
    CHILD's working directory while CreateProcess resolves the EXECUTABLE against the
    PARENT's, so a bare name here fails with WinError 2 on Windows.
    """
    env = dict(os.environ)
    env["PYTHONFAULTHANDLER"] = "1"
    probe = "import faulthandler; print('ENABLED', faulthandler.is_enabled())"
    armed = subprocess.run(
        [sys.executable, "-c", probe], capture_output=True, text=True, env=env, timeout=60
    )
    assert armed.returncode == 0, armed.stderr
    assert "ENABLED True" in armed.stdout, armed.stdout

    # And the control, so the assertion above is not satisfied by a default. User
    # site-packages is disabled for this arm only: a `sitecustomize.py` that enabled
    # faulthandler would make the control pass while proving nothing about the variable.
    env.pop("PYTHONFAULTHANDLER")
    env["PYTHONNOUSERSITE"] = "1"
    bare = subprocess.run(
        [sys.executable, "-c", probe], capture_output=True, text=True, env=env, timeout=60
    )
    assert bare.returncode == 0, bare.stderr
    assert "ENABLED False" in bare.stdout, (
        "faulthandler is already enabled without the variable, so this gate proves "
        f"nothing in this environment: {bare.stdout}"
    )
