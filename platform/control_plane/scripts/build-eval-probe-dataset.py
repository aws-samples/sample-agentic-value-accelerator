"""Build the DRIFT PROBE dataset: a stratified, deterministic subset of the gate dataset.

WHY TWO DATASETS AND NOT ONE SMALLER ONE. Measured 2026-11-02: every model this account
has evaluated scores between 0.9756 and 0.9969 on the 12-metric set -- a total spread of
0.021. The 95% detection floor for comparing two runs of N records at p~0.99 is
roughly 2*sqrt(p(1-p)/N):

    N=50   +/-0.039   LARGER than the entire model spread -- cannot tell best from worst
    N=100  +/-0.028   larger
    N=150  +/-0.023   roughly equal to the spread
    N=596  +/-0.011   about half, which is why the existing ranking is meaningful

So the GATE dataset must stay at 596: shrinking it would destroy the cross-model
comparison the onboarding gate and leaderboard depend on. The PROBE is a different
question -- "did this one model move" -- where a regression worth acting on is far larger
than 0.021. Hence a small probe with a drift threshold set ABOVE its noise floor.

    gate  dataset  596 records, 12 metrics, run once per model at onboarding
    probe dataset  150 records, run often; drift threshold must be >= 0.05

150 is not a round number pulled from the air: below ~180 the five 5-record categories
collapse to one record each and per-category signal dies, so 150 is about as low as
stratification survives. The floor of 1 per category is itself a disclosed compromise --
those categories are represented but not measurable individually.

DETERMINISM IS THE POINT. Selection is by sha256 of the prompt, not by random sampling and
not by file order, so this script reproduces the identical 150 records on any machine at
any time. A drift series whose baseline cannot be regenerated is not a baseline.

Usage:
    AWS_REGION=us-east-1 backend/venv312/Scripts/python.exe \
        scripts/build-eval-probe-dataset.py [--upload]

Without --upload it writes nothing and only prints the representativeness report.
"""
import argparse
import collections
import hashlib
import json
import re
import statistics
import sys

import boto3

SOURCE_BUCKET = "gsddqds1"
SOURCE_KEY = "bedrock-kb-evaluation/jsonl_datasets/financial_services_clean.jsonl"

DEST_BUCKET = "ava-govern-model-eval-01820ec78d"
DEST_KEY = "evaluation-datasets/fsi-drift-probe-150-v1.jsonl"

TARGET_N = 150
REGION = "us-east-1"

#: Bedrock automated model evaluation requires these two fields. `category` is carried
#: through because the source has it and it is what makes stratification checkable.
REQUIRED_FIELDS = ("prompt", "referenceResponse")

mask = lambda t: re.sub(r"[0-9]{12}", "<ACCT>", str(t))


def deterministic_key(rec: dict) -> str:
    """Stable per-record ordering key. sha256 of the prompt, NOT file order.

    File order would make the subset depend on how the source happened to be written,
    and random sampling would make the baseline unreproducible.
    """
    return hashlib.sha256(rec["prompt"].encode("utf-8")).hexdigest()


def dedupe_by_prompt(records: list) -> tuple[list, dict]:
    """One row per QUESTION, keeping a deterministically-chosen reference answer.

    MEASURED IN THE SOURCE, and it is not an accident: 596 rows hold only 552 distinct
    prompts. 28 questions repeat (one `fraud_detection` question appears 6 times), every
    duplicate group shares its category, and NOT ONE shares its referenceResponse -- all
    596 reference answers are distinct. So the source encodes the same question with
    several different acceptable answers.

    Two consequences, the second of which is why this function exists:

    1. The effective sample of the GATE set is 552 independent questions, not 596. Every
       published mean over it is weighted: that one fraud_detection question counts six
       times. That is a property of the existing 21 jobs and nothing here can change it.
    2. A drift series must not inherit that weighting, because a probe is compared against
       ITSELF over time and one question carrying 6x weight makes the series hostage to a
       single prompt. So the probe is deduped to one row per question.

    THE PROBE IS THEREFORE NOT DIRECTLY COMPARABLE TO THE 596-ROW GATE RUNS. That is
    fine and intended -- drift compares probe to probe -- but it must never be presented
    as continuous with the gate scores.

    Reference selection is sha256 of the response, so the same answer is chosen on every
    rebuild rather than depending on file order.
    """
    by_prompt: dict = {}
    for r in records:
        by_prompt.setdefault(r["prompt"], []).append(r)
    out = []
    for prompt in sorted(by_prompt):
        rows = sorted(
            by_prompt[prompt],
            key=lambda r: hashlib.sha256(r["referenceResponse"].encode("utf-8")).hexdigest(),
        )
        out.append(rows[0])
    stats = {
        "source_rows": len(records),
        "distinct_prompts": len(by_prompt),
        "repeated_prompts": sum(1 for v in by_prompt.values() if len(v) > 1),
        "rows_dropped": len(records) - len(by_prompt),
        "max_repeats": max(len(v) for v in by_prompt.values()),
    }
    return out, stats


def stratified_subset(records: list, target: int) -> tuple[list, dict]:
    """Proportional allocation by category with a floor of 1, then deterministic pick.

    Largest-remainder allocation, so the total lands exactly on `target` instead of
    drifting by a few records through rounding -- a subset whose size does not match what
    it claims is a bad start for a measurement tool.
    """
    by_cat = collections.defaultdict(list)
    for r in records:
        by_cat[r.get("category", "<uncategorised>")].append(r)

    total = len(records)
    exact = {c: len(rs) * target / total for c, rs in by_cat.items()}
    alloc = {c: max(1, int(exact[c])) for c in by_cat}

    # Largest remainder, skipping categories already at their full size.
    while sum(alloc.values()) < target:
        best, best_rem = None, -1.0
        for c in by_cat:
            if alloc[c] >= len(by_cat[c]):
                continue
            rem = exact[c] - alloc[c]
            if rem > best_rem:
                best, best_rem = c, rem
        if best is None:
            break
        alloc[best] += 1
    # If the floor of 1 overshot the target, trim the largest allocations first.
    while sum(alloc.values()) > target:
        c = max(alloc, key=lambda k: (alloc[k], k))
        if alloc[c] <= 1:
            break
        alloc[c] -= 1

    out = []
    for c in sorted(by_cat):
        picked = sorted(by_cat[c], key=deterministic_key)[: alloc[c]]
        out.extend(picked)
    out.sort(key=deterministic_key)
    return out, alloc


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--upload", action="store_true",
                    help="write the probe to S3. Omit to dry-run.")
    args = ap.parse_args()

    s3 = boto3.client("s3", region_name=REGION)
    print(f"source: s3://{SOURCE_BUCKET}/{SOURCE_KEY}")
    body = s3.get_object(Bucket=SOURCE_BUCKET, Key=SOURCE_KEY)["Body"].read()
    records = [json.loads(l) for l in body.decode("utf-8").splitlines() if l.strip()]
    print(f"source records: {len(records)}")

    missing = [i for i, r in enumerate(records)
               if not all(r.get(f) for f in REQUIRED_FIELDS)]
    if missing:
        print(f"FATAL: {len(missing)} source record(s) missing a required field")
        return 1

    # Dedupe FIRST, then stratify, so category proportions are computed over questions
    # rather than over rows (which would inherit the source's 6x weighting).
    deduped, dstats = dedupe_by_prompt(records)
    print(f"\n=== source duplication (a property of the GATE set, disclosed not hidden) ===")
    print(f"  rows                : {dstats['source_rows']}")
    print(f"  distinct prompts    : {dstats['distinct_prompts']}")
    print(f"  repeated prompts    : {dstats['repeated_prompts']} (max {dstats['max_repeats']}x)")
    print(f"  rows dropped        : {dstats['rows_dropped']}")
    print(f"  -> the 21 existing jobs' means are weighted by this; the probe is not")

    subset, alloc = stratified_subset(deduped, TARGET_N)
    print(f"\nprobe records: {len(subset)} (target {TARGET_N}) from {len(deduped)} questions")

    # ---- representativeness, asserted rather than assumed ----
    # Compared against the DEDUPED source: that is the population the probe samples, and
    # comparing against the raw rows would flag the source's own weighting as probe bias.
    records = deduped
    src_cats = collections.Counter(r.get("category") for r in records)
    sub_cats = collections.Counter(r.get("category") for r in subset)
    print(f"\ncategories: source {len(src_cats)}, probe {len(sub_cats)}")

    worst = 0.0
    print("\n  category                      src   probe   src%    probe%   delta")
    for c, n in src_cats.most_common():
        sp = n / len(records) * 100
        pp = sub_cats.get(c, 0) / len(subset) * 100
        worst = max(worst, abs(sp - pp))
        flag = "  <-- floor" if sub_cats.get(c, 0) == 1 and n > len(records) / TARGET_N else ""
        print(f"  {c:<28} {n:>4}  {sub_cats.get(c,0):>5}  {sp:>5.2f}%  {pp:>6.2f}%  "
              f"{pp-sp:>+6.2f}{flag}")

    def dist(rs, f):
        v = [len(r[f]) for r in rs]
        return statistics.median(v), min(v), max(v), statistics.mean(v)

    print("\n  field               median    min    max    mean")
    checks = {}
    for f in ("prompt", "referenceResponse"):
        sm, smi, sma, sme = dist(records, f)
        pm, pmi, pma, pme = dist(subset, f)
        print(f"  source {f:<18} {sm:>6.0f} {smi:>6} {sma:>6} {sme:>7.0f}")
        print(f"  probe  {f:<18} {pm:>6.0f} {pmi:>6} {pma:>6} {pme:>7.0f}")
        # Mean length within 15% is the bar: the probe must not be systematically
        # shorter or longer than the gate set, or its scores are not comparable.
        checks[f"{f} mean within 15%"] = abs(pme - sme) / sme < 0.15

    checks["every category represented"] = len(sub_cats) == len(src_cats)
    checks["exact target size"] = len(subset) == TARGET_N
    checks["no duplicate prompts"] = len({r["prompt"] for r in subset}) == len(subset)
    checks["worst category delta < 2pp"] = worst < 2.0
    checks["schema preserved"] = all(
        set(r.keys()) == set(records[0].keys()) for r in subset)
    # Determinism: rebuilding must give byte-identical output.
    again, _ = stratified_subset(records, TARGET_N)
    checks["deterministic (rebuild identical)"] = (
        [r["prompt"] for r in again] == [r["prompt"] for r in subset])

    print("\n=== representativeness ===")
    for k, v in checks.items():
        print(f"  {'OK  ' if v else 'FAIL'} {k}")
    print(f"  worst category proportion delta: {worst:.2f} percentage points")

    if not all(checks.values()):
        print("\nREPRESENTATIVENESS FAILED - not uploading")
        return 1

    payload = "\n".join(json.dumps(r, ensure_ascii=False) for r in subset) + "\n"
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    print(f"\nprobe bytes : {len(payload.encode('utf-8'))}")
    print(f"probe sha256: {digest}")

    if not args.upload:
        print("\nDRY RUN - nothing written. Re-run with --upload to publish.")
        return 0

    resp = s3.put_object(
        Bucket=DEST_BUCKET, Key=DEST_KEY,
        Body=payload.encode("utf-8"), ContentType="application/jsonl",
        Metadata={
            "source-key": SOURCE_KEY,
            "source-records": str(len(records)),
            "probe-records": str(len(subset)),
            "selection": "sha256(prompt) ascending, stratified by category",
            "sha256": digest,
        },
    )
    version = resp.get("VersionId", "<unversioned>")
    print(f"\nUPLOADED s3://{DEST_BUCKET}/{DEST_KEY}")
    print(f"VersionId: {version}")
    print("\nCITE THIS in every drift run so the baseline is reproducible:")
    print(f"  s3Uri   s3://{DEST_BUCKET}/{DEST_KEY}")
    print(f"  version {version}")
    print(f"  sha256  {digest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
