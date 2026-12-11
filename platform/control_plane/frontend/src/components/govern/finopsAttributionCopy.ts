/**
 * ONE statement of why per-agent Bedrock cost is pro-rata, for every FinOps surface.
 *
 * WHY A MODULE FOR TWO STRINGS
 * ----------------------------
 * This sentence existed in four places that drifted apart, and the drift was not
 * cosmetic. Measured 2026-11-02, before this file:
 *
 *   * the `$/Invocation` tooltip in `FinOps.tsx` still carried, whole, the RETRACTED
 *     advice to activate an `agent` cost-allocation tag — reachable on every row of the
 *     Agent Costs table, because every row is pro-rata;
 *   * the `/agent-costs` note told the reader to "tag Bedrock resources with the agent
 *     name", the same retracted advice;
 *   * the `/agentcore-costs` note carried the AMPUTATED STUMP of the correction —
 *     "...Activating the Bedrock spend is not tag-bearing..." — a sentence with its
 *     subject replaced mid-string and the rest left behind;
 *   * and the same note hardcoded "(0 exist)" for APPLICATION inference profiles, which
 *     measured 99 total / 16 APPLICATION in us-east-1 on 2026-10-31.
 *
 * The retraction is real and worth restating: an `InvokeModel` call is NOT A TAGGED
 * RESOURCE. 100% of 30 days of Bedrock spend lands in the empty-tag group under `agent`,
 * under `project` and under `agentcore:project-name`, and the `agent` key is not present
 * in `ListCostAllocationTags` at all because nothing carries it. So there is nothing to
 * activate, and the advice would have produced no change while reading as a configuration
 * step somebody had forgotten.
 *
 * NO COUNT APPEARS IN THIS FILE, deliberately. A count belongs to the read that measured
 * it, and the only read that measures this one is
 * `GET /govern/agentcore/attribution-readiness`, which calls
 * `core.inference_profiles.attribution_is_live(profiles, profile_dimensioned_series)`.
 * Typing the number into a rendered string is precisely what produced "(0 exist)" against
 * 16 live profiles. The backend's own copy of this statement is
 * `_PRO_RATA_BLOCKER` in `services/govern_cost_service.py`, written to the same rule.
 *
 * And the blocking fact nothing used to say: creating the profiles attributes nothing.
 * `attribution_is_live` is evidenced by CloudWatch series DIMENSIONED BY a profile, never
 * by how many profiles exist, and that count is still zero. Attribution begins when the
 * agents invoke through the profile ARN — a change in the agent repository and a redeploy.
 *
 * Gated by `src/tests/test_finops_attribution_copy.test.ts`, which scans the rendered
 * strings of `FinOps.tsx` for a literal profile count and for any surviving
 * cost-allocation-tag recommendation.
 */

/** Why this row's `$/Invocation` is an em dash. Shown as the cell's `title`. */
export const PRO_RATA_UNIT_COST_TOOLTIP =
  'Not attributable per agent. This row’s Bedrock cost is a pro-rata share of the fleet ' +
  'total, so dividing it by invocations returns the fleet blended rate rather than this ' +
  'agent’s own unit cost. An InvokeModel call is not a tagged resource, so no ' +
  'cost-allocation tag can attribute it. The only application-level path open to this ' +
  'fleet is APPLICATION-type inference profiles, and creating them changes nothing until ' +
  'the agents invoke through the profile ARN — no CloudWatch series is dimensioned by one ' +
  'yet. See Agents → Attribution readiness for the measured state of each prerequisite.';

/** The same statement, for a panel sub-line rather than a tooltip. */
export const PRO_RATA_SHORT =
  'Pro-rata share, not a per-agent measurement — Bedrock invocation spend carries no ' +
  'resource tags. See Attribution readiness.';

/**
 * True when `text` recommends activating or applying a cost-allocation tag to attribute
 * Bedrock spend — the retracted advice.
 *
 * A substring match on `'agent'` would fire on half the product, so this looks for the
 * RECOMMENDATION shape: an imperative verb within a short distance of the tag vocabulary.
 * Exported so the gate asserts a function's VALUE rather than re-implementing the rule
 * inside the test, where a typo in the pattern would make it pass vacuously.
 */
export function recommendsCostAllocationTag(text: string): boolean {
  const t = text.toLowerCase();
  // "activate/activating the `agent` cost-allocation tag", "tag Bedrock resources with",
  // "apply the agent tag" — the verb must precede the tag vocabulary within ~60 chars.
  return /\b(activat\w*|apply\w*|add|enabl\w*|tag)\b[^.]{0,60}?\b(cost[- ]allocation tag|agent (tag|cost[- ]allocation)|bedrock resources? with)\b/.test(
    t,
  );
}

/**
 * True when `text` states a literal count of inference profiles.
 *
 * The exact shape that shipped was `(0 exist)`. This is broader: any digit adjacent to
 * the profile vocabulary. A count in a rendered string cannot be kept true — it is not
 * read from anything — so the rule is that there is never one.
 */
export function statesLiteralProfileCount(text: string): boolean {
  const t = text.toLowerCase();
  return (
    /\b\d[\d,]*\s*(application[- ])?(inference[- ])?profiles?\b/.test(t) ||
    /\bprofiles?\b[^.]{0,20}?\(\s*\d[\d,]*\s*(exist|total|created)?\s*\)/.test(t)
  );
}
