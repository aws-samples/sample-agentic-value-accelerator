"""Mutation harness for the Operations scope-filter gates.

Grades on the PARSED pytest summary line, never on the return code: a run that crashes
before collecting anything exits non-zero and would otherwise be scored KILLED, which is
the only failure mode in this repo's history that INFLATES confidence rather than hiding a
survivor. If neither a pass nor a fail marker is present, this raises with the tail.

Binary I/O in both directions so Windows cannot rewrite LF as CRLF behind the restore, the
restore is in a `finally`, and the md5 is compared after it. Multi-line anchors are
normalised to the file's OWN line ending before matching, because this repo mixes LF and
CRLF with no .gitattributes. A missing anchor is recorded as a SURVIVOR, never a skip - an
anchor that stopped matching silently drops that mutation from the sweep.

Run:  venv312/Scripts/python.exe -I scripts/mutate_scope_filter_gates.py
"""

from __future__ import annotations

import hashlib
import re
import subprocess
import sys
from pathlib import Path
from typing import List, Optional, Tuple

BACKEND = Path(__file__).resolve().parents[1]
SERVICE = BACKEND / "src" / "services" / "govern_operations_service.py"

TESTS = [
    "tests/test_govern_operations_scope_filter.py",
    "tests/test_govern_operations_scope_attribution.py",
]

_SUMMARY = re.compile(r"(\d+) failed, (\d+) passed|(\d+) passed")


# (label, file, anchor, mutant)
MUTATIONS: List[Tuple[str, Path, str, str]] = [
    (
        "M1 incidents cache key loses the scope segment",
        SERVICE,
        '            cache_key = f"{cache_key}:{_SCOPE_KEY_SEGMENT}:{scope}"\n'
        "        result, cached_at = get_or_load(\n"
        "            cache_key,\n"
        "            _TTL_INCIDENTS,\n",
        "            pass\n"
        "        result, cached_at = get_or_load(\n"
        "            cache_key,\n"
        "            _TTL_INCIDENTS,\n",
    ),
    (
        "M2 sla cache key loses the scope segment",
        SERVICE,
        '            cache_key = f"{cache_key}:{_SCOPE_KEY_SEGMENT}:{scope}"\n'
        "        result, cached_at = get_or_load(\n"
        "            cache_key,\n"
        "            _TTL_SLAS,\n",
        "            pass\n"
        "        result, cached_at = get_or_load(\n"
        "            cache_key,\n"
        "            _TTL_SLAS,\n",
    ),
    (
        "M3 changes cache key loses the scope segment",
        SERVICE,
        '            cache_key = f"{cache_key}:{_SCOPE_KEY_SEGMENT}:{scope}"\n'
        "        result, cached_at = get_or_load(\n"
        "            cache_key,\n"
        "            _TTL_CHANGES,\n",
        "            pass\n"
        "        result, cached_at = get_or_load(\n"
        "            cache_key,\n"
        "            _TTL_CHANGES,\n",
    ),
    (
        "M4 create_sla stops sweeping the scoped cache keys",
        SERVICE,
        '        invalidate_prefix(f"ops:slas:list:{self.table_name}:{_SCOPE_KEY_SEGMENT}:")\n',
        "        pass\n",
    ),
    (
        "M5 an ABSENT attribution matches the named use case",
        SERVICE,
        "    return normalised is not None and normalised == scope_use_case_id\n",
        "    return normalised is None or normalised == scope_use_case_id\n",
    ),
    (
        "M6 a malformed id becomes 'no filter' instead of a 422",
        SERVICE,
        "    normalised = normalize_uc_id(value)\n"
        "    if normalised is None:\n"
        "        raise ValueError(\n"
        '            "scope_use_case_id must be a registered use case id matching "\n'
        '            f"{UC_ID_RE.pattern}; got {value!r}"\n'
        "        )\n"
        "    return normalised\n",
        "    normalised = normalize_uc_id(value)\n"
        "    return normalised\n",
    ),
    (
        "M7 the coverage note is never emitted",
        SERVICE,
        "    if coverage.unattributed == 0:\n"
        "        return None\n"
        "\n"
        "    if coverage.matched == 0:\n",
        "    if True:\n"
        "        return None\n"
        "\n"
        "    if coverage.matched == 0:\n",
    ),
    (
        "M8 the coverage block is dropped from the incidents response",
        SERVICE,
        "        return IncidentsListScopedResponse(**fields, scope_filter=coverage)\n",
        "        return IncidentsListScopedResponse(**fields)\n",
    ),
    (
        "M9 `attributed` is counted as every scanned row",
        SERVICE,
        "    attributed = sum(1 for row in rows if normalize_uc_id(get_scope(row)) is not None)\n",
        "    attributed = scanned\n",
    ),
    (
        "M10 the window note is judged on the POST-scope list",
        SERVICE,
        "        if live and incidents and not candidates:\n",
        "        if live and incidents and not filtered:\n",
    ),
    (
        "M11 SLA targets are narrowed AFTER compliance is computed",
        SERVICE,
        "            sla_targets = [\n"
        "                t\n"
        "                for t in sla_targets\n"
        "                if _scope_row_matches(t.scope_use_case_id, scope_use_case_id)\n"
        "            ]\n",
        "            pass\n",
    ),
    (
        "M12 `scope_filter: null` is serialised on the unfiltered path",
        SERVICE,
        '        if isinstance(data, dict) and data.get("scope_filter", False) is None:\n'
        '            data.pop("scope_filter", None)\n',
        "        if False:\n"
        '            data.pop("scope_filter", None)\n',
    ),
]


def _newline_of(raw: bytes) -> bytes:
    """The file's OWN dominant line ending. Mixed LF/CRLF repo, no .gitattributes."""
    return b"\r\n" if raw.count(b"\r\n") > raw.count(b"\n") - raw.count(b"\r\n") else b"\n"


def _encode(text: str, newline: bytes) -> bytes:
    return text.replace("\r\n", "\n").replace("\n", newline.decode()).encode("utf-8")


def _run_tests() -> Tuple[int, int, str]:
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            *TESTS,
            "-p",
            "no:randomly",
            "--tb=line",
            "-q",
        ],
        cwd=str(BACKEND),
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    out = (proc.stdout or "") + (proc.stderr or "")
    match = None
    for match in _SUMMARY.finditer(out):
        pass
    if match is None:
        raise RuntimeError(
            "neither a pass nor a fail marker was found in the pytest output - the run is "
            "NO RESULT, not a green. Tail:\n" + out[-4000:]
        )
    if match.group(3) is not None:
        return 0, int(match.group(3)), out
    return int(match.group(1)), int(match.group(2)), out


def main() -> int:
    print("BASELINE")
    failed, passed, _ = _run_tests()
    print(f"  {failed} failed, {passed} passed")
    if failed:
        print("  baseline is RED - fix that before grading mutations")
        return 1

    rows: List[Tuple[str, str, str]] = []
    for label, path, anchor, mutant in MUTATIONS:
        original = path.read_bytes()
        before = hashlib.md5(original).hexdigest()
        newline = _newline_of(original)
        anchor_b = _encode(anchor, newline)
        mutant_b = _encode(mutant, newline)

        occurrences = original.count(anchor_b)
        if occurrences != 1:
            # SURVIVOR, never a skip: an anchor that matches 0 times mutated nothing, and
            # one that matches twice mutated something other than what the label claims.
            rows.append(
                (
                    label,
                    "SURVIVOR",
                    f"ANCHOR MATCHED {occurrences} TIMES - mutation was a no-op",
                )
            )
            print(f"  {label}: ANCHOR {occurrences}x -> SURVIVOR")
            continue

        try:
            path.write_bytes(original.replace(anchor_b, mutant_b, 1))
            m_failed, m_passed, _out = _run_tests()
            verdict = "KILLED" if m_failed > 0 else "SURVIVOR"
            rows.append((label, verdict, f"{m_failed} failed, {m_passed} passed"))
            print(f"  {label}: {verdict} ({m_failed} failed, {m_passed} passed)")
        finally:
            path.write_bytes(original)
            after = hashlib.md5(path.read_bytes()).hexdigest()
            assert after == before, f"RESTORE FAILED for {path}: {before} -> {after}"

    print("\n| mutation | verdict | pytest summary |")
    print("|---|---|---|")
    for label, verdict, detail in rows:
        print(f"| {label} | {verdict} | {detail} |")
    survivors = [r for r in rows if r[1] != "KILLED"]
    print(f"\n{len(rows) - len(survivors)} of {len(rows)} killed")
    return 1 if survivors else 0


if __name__ == "__main__":
    raise SystemExit(main())
