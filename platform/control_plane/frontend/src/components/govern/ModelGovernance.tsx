/**
 * ModelGovernance — Model risk management and compliance
 *
 * Features:
 * - Risk assessment wizard with FSI-specific categories
 * - Severity × Likelihood matrix with editable ratings
 * - Mitigation tracking with control types
 * - SR 26-2 attestation workflow
 * - EU AI Act classification
 * - Model cards and review scheduling
 *
 * THE FOUR REGULATORY TILES ARE MEASURED NOW; EVERYTHING ELSE HERE IS STILL SEEDED
 * ---------------------------------------------------------------------------------
 * Changed 2026-11-12. Each tile reads
 * `GET /govern/compliance/frameworks/{framework_id}/summary` for its OWN instrument and
 * publishes that framework's MEASURED bucket: the catalog controls carrying a stored
 * attestation, over that framework's own control total. Driven against the running
 * backend on 2026-11-12 (`curl` on all four ids), and these are the answers it gave:
 *
 *     tile          framework_id   assessed / total   live   orphaned rows
 *     SR 26-2       sr26-2              2 / 36        true        0
 *     OSFI E-23     osfi-e23            0 / 26        true        0
 *     NIST AI RMF   nist-ai-rmf         3 / 62        true        3
 *     EU AI Act     eu-ai-act           0 / 65        true        0
 *
 * TWO OF THE FOUR ARE MEASURED ZEROS, which is the whole reason the read is a discriminated
 * union and not a number. A measured 0 is a FINDING — nothing has been attested against
 * OSFI E-23 — while an unread, failed or non-live payload is UNKNOWN, and the two render as
 * different strings ('0' against 'Not measured'). The route documents the trap in its own
 * source: `live: false` means "these counts are NOT ASSESSED, not zero"
 * (`backend/src/api/routes/govern_compliance.py:288`), so `live` gates the VALUE here and
 * not merely the badge.
 *
 * THE TILE -> `framework_id` MAPPING IS VERIFIED, NOT DECLARED, and that was the hard part
 * of this change rather than the fetching. Getting it wrong publishes a confident number
 * against the wrong instrument, which is worse than the seeded figure it replaced. So the
 * id is resolved against `COMPLIANCE_CENTER_FRAMEWORKS` — the catalog the backend's own
 * `FRAMEWORK_META` is GENERATED from (`backend/src/core/compliance_catalog.py`), so it is
 * the same list on both sides of the wire — and the resolved entry's `shortName` must equal
 * the tile's own label. A tile whose id resolves to nothing, or to an instrument with a
 * different name, is NOT fetched and stays disclosed. See `catalogFrameworkFor`.
 *
 * `GET /govern/sr26/mappings` WAS CONSIDERED FOR THE SR 26-2 TILE AND REJECTED. It is
 * agent-scoped, not model-scoped or control-scoped: its rows carry an `agent_id` and its
 * own route docstring calls them "agent-reframed MRM controls"
 * (`backend/src/api/routes/govern_sr26.py:1`). Counting agents there would answer a
 * different question from the one the tile asks, and it would answer it against the one
 * instrument whose footnote 3 excludes agentic models — see the carve-out section below.
 *
 * WHAT THE TILES NO LONGER CLAIM. They used to count MODELS: `.attestation.sr26_2.attested`
 * for SR 26-2, `.attestation.euAiAct.documented` for the EU AI Act, and a mean over
 * `mrmFrameworks[].compliance` for the other two — all of it the five models in
 * `mockData.ts`. The replacement is not that quantity measured, it is a CONTROL-level one,
 * and each tile says so in its own denominator rather than leaving a reader to assume the
 * number still answers "how many of our models are compliant". AVA holds no per-model
 * attestation store, so that question is measured NOWHERE on this surface. It is now
 * stated once, in `POSTURE_IS_NOT_PER_MODEL`, instead of being answered by four tiles with
 * seeded data.
 *
 * SUPERSEDES the section below, which used to open this docblock as "EVERY FIGURE ON THIS
 * SURFACE IS SEEDED, AND UNTIL 2026-11-10 NONE OF THEM SAID SO". Its diagnosis was right
 * and is kept because it is why the structure exists; only its reach has changed. The risk
 * register, the model selector rows, the risk matrix, the per-model framework table, the
 * model cards and the review schedule are all still seeded, and all still badged.
 *
 * EVERY OTHER FIGURE ON THIS SURFACE IS SEEDED, AND UNTIL 2026-11-10 NONE OF THEM SAID SO
 * ---------------------------------------------------------------------------------------
 * The file rendered fourteen reads of `MODELS` / `MODEL_DETAILS` from `./mockData` with
 * ZERO mock badges, while carrying one `LiveDataBadge source="Bedrock"` on the model
 * selector. A reader seeing a green Live pill had every reason to read the regulatory
 * attestation counts on the next tab as measured too. For a GRC product that is the worst
 * available content: a fabricated attestation count read as a compliance position.
 *
 * Three structural fixes, so it cannot regress quietly:
 *
 *  1. `SEEDED_BLOCKS` is a TOTAL `Record<SeededBlockId, string>`. Every illustrative card
 *     takes its `integration` string from it, so a new seeded card means a new union
 *     member, which means the compiler asks what it would take to measure it.
 *  2. `FrameworkTile.frameworkId`, `.integration` and `.scope` are all REQUIRED. A fifth
 *     regulatory tile cannot be added without naming the catalog framework it reads, the
 *     integration its not-live arm needs, AND deciding whether the instrument's own scope
 *     covers these models. The badge is rendered by the `.map` rather than per tile by
 *     hand, so it cannot be forgotten for one of them.
 *  3. No badge sits over a seeded figure. The Bedrock badge covers the catalog COUNT and
 *     nothing beside it; each tile's badge covers that tile's OWN framework read; and both
 *     are gated on the respective payload's own `live` flag rather than on a literal.
 *
 * THE SR 26-2 TILE WAS WRONG TWICE OVER
 * -------------------------------------
 * Beyond being fabricated, the count was taken against an instrument that expressly
 * EXCLUDES the models being counted. Every fact about that is IMPORTED from
 * `./sr26Provenance` and restated nowhere in this file: the rendered qualifier is
 * `SR26_AI_SCOPE_IS_INFERENCE` verbatim, and the tile's tooltip is the footnote itself,
 * `SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED`. That module exists because an earlier false
 * claim about this letter reached six rendered strings and six code comments, each one
 * looking researched because the previous one said so. A paraphrase here would restart
 * exactly that, so there is not one — `test_model_governance_honesty.test.ts` fails if a
 * literal restatement appears in code here.
 *
 * NOT GENERALISED to the other three tiles. OSFI E-23's AI/ML scope genuinely is the
 * regulator's own, so copying the disclaimer across would invent a second wrong claim for
 * the sake of symmetry. `scope: null` on a tile is a per-instrument decision, not a
 * default.
 *
 * THE POOLED POSTURE READ IS A ROLLUP OF THE TILES, NOT A SUBSTITUTE FOR THEM
 * ---------------------------------------------------------------------------
 * `GET /govern/compliance/posture` answers live (probed 2026-11-10 by the operator who
 * commissioned the previous change: 826 controls, 51 assessed, 6 pass, `live: true`,
 * `source: "dynamodb"`; the same probe is recorded independently in `ModelOperations.tsx`).
 * It pools all FIFTEEN frameworks in the catalog, so the four tiles above are four of its
 * fifteen contributors and the same quantity at a narrower scope — not a different kind of
 * number. It keeps its own card because a reader comparing "2 of 36" against a pooled
 * "51 of 826" needs to be told which denominator is which.
 *
 * CORRECTED 2026-11-12. This section used to end "It is CONTROL-level, so it is NOT a
 * replacement for a per-model-per-framework attestation count. Presenting it as one would
 * swap a fabricated number for a true number that answers a different question, which is a
 * new wrong number rather than a fix." That reasoning was sound and it is exactly why the
 * tiles were NOT pointed at `/posture`. What it could not foresee is that each framework
 * has its OWN summary endpoint, which is control-level too — so the fix was to change what
 * the tile CLAIMS to count, in its label and its denominator, rather than to keep a seeded
 * per-model count because the only live number available was pooled.
 *
 * `CompliancePosture` in `api/client.ts` omits the live/source/note triple the wire
 * carries, so the triple is read STRUCTURALLY here rather than by widening a type shared
 * with every other consumer — the same device, and for the same reason, as
 * `GovernanceCommandCenter.tsx:467`. Verified in the route source, not inferred:
 * `CompliancePostureResponse` at `backend/src/api/routes/govern_compliance.py:269`
 * subclasses `CompliancePosture` and adds `live: bool`, `source: str`, `note: Optional`.
 * A container that has not been rebuilt sends no `live` field, `live === true` is then
 * false, and `ProvenanceBadge` degrades to its Demo arm — the correct reading of "this
 * read's provenance is unknown".
 */

import { useState, useMemo, useEffect } from 'react';
import { MODELS, MODEL_DETAILS, COMPLIANCE_CENTER_FRAMEWORKS } from './mockData';
import { Icon, type IconName } from './icons';
import { usePersistedState } from './usePersistedState';
import ModelMetricsPanel from './metrics/ModelMetricsPanel';
import { useGovernModels } from './useGovernModels';
import { MockDataBadge, ProvenanceBadge } from './DataSourceIndicator';
import { complianceApi, type CompliancePosture, type FrameworkSummary } from '../../api/client';
import {
  SR26_AI_SCOPE_IS_INFERENCE,
  SR26_ATTACHMENT_URL,
  SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED,
} from './sr26Provenance';

/**
 * `CompliancePosture` plus the honesty triple the wire carries and the shared client type
 * omits. Every field optional on purpose: a backend older than 2026-11-02 sends none of
 * them, and the consumer must then land on "not live" rather than on a type lie.
 */
type PostureWire = CompliancePosture & {
  live?: boolean;
  source?: string;
  note?: string | null;
};

/**
 * `FrameworkSummary` plus the same honesty triple, for the same reason and read the same
 * structural way.
 *
 * Verified in the route source rather than inferred: `FrameworkSummaryResponse` at
 * `backend/src/api/routes/govern_compliance.py:277` subclasses `FrameworkSummary` and adds
 * `live: bool`, `source: str`, `note: Optional[str]`, filled by `_attestation_read_triple`
 * at `:296`. The shared client interface omits all three, and widening a type every other
 * compliance consumer imports is a larger change than this surface is entitled to make.
 *
 * Every field optional on purpose: a container that has not been rebuilt sends none of
 * them, `live === true` is then false, and the tile lands on NOT MEASURED. That is the
 * correct reading of "this read's provenance is unknown" and it is the SAFE direction —
 * the dangerous one would be treating an absent flag as permission to publish the counts.
 *
 * `orphaned_attestation_count` IS ON THE WIRE AND IS NOT IN THE SHARED CLIENT TYPE, which
 * is why it is declared here with the triple rather than beside it.
 *
 * MEASURED, not inferred. Driving `GET /api/v1/govern/compliance/frameworks/{id}/summary`
 * against the running backend on 2026-11-12 returned the field on all four of this
 * surface's frameworks: `0` for sr26-2, osfi-e23 and eu-ai-act, and `3` for nist-ai-rmf.
 * The backend declares it at `backend/src/models/govern_compliance.py:141` and populates
 * it at `backend/src/services/govern_compliance_service.py:1037`.
 *
 * DECLARED OPTIONAL ANYWAY, and that is deliberate rather than defensive vagueness. The
 * backend container here has no source mount, so the running image and the source tree can
 * disagree about which fields exist — a field present in the model is not a field on the
 * wire until that image is rebuilt. A required declaration over an absent field does not
 * fail at the fetch; it fails at the first method call on `undefined`, which on this
 * surface would be inside a render and would take the whole tab down through the error
 * boundary. `frameworkFigure` therefore has an explicit `=== undefined` arm, and typing
 * this required would make that arm look like dead code to the next reader.
 *
 * WHAT IT MEANS, because it is an honesty signal and not a decoration: these are stored
 * attestations whose `control_id` is absent from the generated catalog, so NO surface can
 * render them, and the backend EXCLUDES them from every count it returns. They were
 * inflating `pass_count` until 2026-10-23. So the number is published as its own disclosed
 * sentence saying it is excluded, and it is never folded into a rate — which is easy here,
 * because this surface publishes no percentage at all.
 */
export type FrameworkSummaryWire = FrameworkSummary & {
  live?: boolean;
  source?: string;
  note?: string | null;
  orphaned_attestation_count?: number;
};

/**
 * One framework tile's read, as a discriminated union so that "not read" cannot be spelled
 * the same way as "read, and the answer is zero".
 *
 * ABSENCE FROM THE RECORD IS THE FOURTH STATE: a tile with no entry has not been requested
 * yet. There is deliberately no `{ state: 'unread' }` member, because two spellings of
 * unread is how one of them stops being handled.
 */
export type FrameworkRead =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'answered'; summary: FrameworkSummaryWire };

/**
 * Rendered verbatim beside the control-level posture numbers.
 *
 * A named constant rather than inline JSX text because it is the single sentence stating
 * what NEITHER this read nor the four tiles above can answer. The gate asserts both this
 * declaration and its render, so deleting either one fails.
 *
 * CORRECTED 2026-11-12, and the correction is the reason rule 4 of the briefing contract
 * exists. This string used to read "This counts controls across every framework in the
 * catalog, not models. It cannot say how many models are attested, which is what the four
 * tiles above count." Its final clause stopped being true the moment the tiles became
 * control-level reads of their own frameworks: it then told a reader the tiles answered a
 * per-model question that NOTHING on this surface answers, which is a worse claim than the
 * one it was written to prevent. Both halves are stated as facts about the reads now, and
 * the missing capability is named instead of being attributed to the tiles.
 */
const POSTURE_IS_NOT_PER_MODEL =
  'This pools all fifteen frameworks in the catalog. Each tile above is one framework. ' +
  'Neither counts models: AVA holds no per-model attestation store, so how many models ' +
  'are attested is not measured anywhere on this surface.';

/**
 * Every illustrative card on this surface, with what it would take to make each one real.
 *
 * TOTAL over `SeededBlockId` on purpose. A new seeded card does not compile until its id
 * is added here, and adding the id does not compile until the integration string is
 * written. That is the only reason this is a typed record and not a loose object: a
 * hand-kept list of badge strings is the shape CLAUDE.md names as "not a gate", because
 * deleting an entry passes.
 *
 * Each string names a REAL source. "Needs integration" would be hand-waving, and the
 * reader of an amber pill is entitled to know which read is missing.
 */
type SeededBlockId =
  | 'fleetRiskSummary'
  | 'modelSelector'
  | 'riskMatrix'
  | 'riskRegister'
  | 'perModelFrameworks'
  | 'modelCards'
  | 'reviewSchedule';

const SEEDED_BLOCKS: Record<SeededBlockId, string> = {
  fleetRiskSummary:
    'A model risk register. These five severity counts are scored from DEFAULT_RISKS in mockData.ts, shifted by the seeded tier, and persisted to this browser only.',
  modelSelector:
    'A model risk register keyed on Bedrock model id. These rows are the five models in mockData.ts and are joined to nothing in the account.',
  riskMatrix:
    'Severity and likelihood ratings from a model risk register. The cell counts are the seeded residual ratings, not an assessment anything performed.',
  riskRegister:
    'A model risk register with per-risk mitigations. Edits made here persist to this browser via usePersistedState and reach no store.',
  perModelFrameworks:
    'A per-control framework mapping plus an approval workflow store. These percentages and controlsMet totals are MODEL_DETAILS.mrmFrameworks in mockData.ts.',
  modelCards:
    'A model card document store. Each section here reflects one seeded modelCard.complete flag, which is why all five sections of a card always agree.',
  reviewSchedule:
    'A validation and review store. The next-review dates are computed from the seeded tier and every last-validation date is the literal 2026-04-15.',
};

/**
 * One regulatory headline tile.
 *
 * `frameworkId`, `integration` and `scope` are all REQUIRED, and that is the whole point
 * of the interface. An optional `integration` is an unbadged tile waiting to happen; an
 * optional `scope` is the SR 26-2 defect waiting to happen again, because the honest
 * answer for a new instrument is a DECISION ("the regulator's scope covers these models"
 * -> null, or "it does not" -> the imported words), never a default. And an optional
 * `frameworkId` is a tile that publishes a number nobody can trace to an instrument.
 */
export interface FrameworkTile {
  label: string;
  region: string;
  /**
   * The compliance catalog's id for THIS instrument, and the path parameter its summary is
   * fetched under. Checked against the catalog at render time rather than trusted — see
   * `catalogFrameworkFor`, and the docblock section on why this field is the hard part.
   */
  frameworkId: string;
  color: string;
  bg: string;
  border: string;
  /** What the NOT-LIVE arm of this tile's badge needs in order to answer. */
  integration: string;
  /**
   * The instrument's OWN words about whether it covers these models, imported from the
   * provenance module, or null when its scope genuinely is the regulator's.
   */
  scope: { qualifier: string; footnote: string; url: string } | null;
}

/**
 * The catalog entry a tile reads, or null when the mapping cannot be VERIFIED.
 *
 * Two conditions, and the second is the one that matters. The id must exist in
 * `COMPLIANCE_CENTER_FRAMEWORKS` — the catalog the backend's `FRAMEWORK_META` is generated
 * from, so membership here really is membership on the wire — AND the entry it resolves to
 * must be the instrument the tile is labelled with. Without the name check a one-character
 * typo in an id still resolves, to a real framework, and the tile then publishes a true
 * measurement of the WRONG instrument under a confident heading. That is the single worst
 * outcome available to this change and it would look completely healthy.
 *
 * `shortName` is compared rather than `name` because `shortName` is the catalog's own
 * display label ('SR 26-2', 'OSFI E-23') while `name` carries a subtitle
 * ('SR 26-2 — Model Risk Management'), so the tile label and `shortName` are the same
 * string by construction and any divergence is a real disagreement.
 *
 * A null return is NOT an error arm: it means no measurable source has been established
 * for that instrument, so the tile is not fetched and renders disclosed. Inventing a
 * mapping to fill it would be the defect this function exists to prevent.
 */
export const catalogFrameworkFor = (tile: FrameworkTile) => {
  const entry = COMPLIANCE_CENTER_FRAMEWORKS.find(f => f.id === tile.frameworkId);
  if (entry === undefined) return null;
  return entry.shortName === tile.label ? entry : null;
};

/** What one tile publishes, with the four not-measured arms kept distinct. */
export interface FrameworkFigure {
  /**
   * The MEASURED count of catalog controls carrying a stored attestation, or null for NOT
   * MEASURED. Never coerced: a measured 0 and an unread tile are different facts.
   */
  assessed: number | null;
  /** The denominator, or the reason there is no number to give one to. */
  sub: string;
  /** The method, on hover. Carries the endpoint, the id and the verdict split. */
  method: string;
  loading: boolean;
  live: boolean;
  source: string;
  detail: string | null;
}

/**
 * Derive one tile's figure from that tile's OWN read.
 *
 * FIVE ARMS, AND ONLY ONE OF THEM PUBLISHES A NUMBER:
 *
 *   no entry        the Frameworks tab has not been opened, or this tile has no verified
 *                   catalog mapping, so nothing was requested -> null
 *   loading         requested, no verdict yet. A pending read is not evidence of anything.
 *   failed          the read did not answer -> UNKNOWN, never 0
 *   answered, not   the attestation store was unreachable. The route's own note says the
 *   live            counts are "NOT ASSESSED, not zero", so the zeroes it sent must not
 *                   reach the screen as a figure -> null
 *   answered, live  MEASURED. `assessed_count` is published, including when it is 0,
 *                   because a measured zero is a finding about this account.
 *
 * `assessed_count` is OPTIONAL on the wire type, so a backend predating the field sends
 * nothing and it arrives as `undefined`. That is UNKNOWN and is handled on the same branch
 * as a non-live payload — `?? 0` there would turn "this field does not exist" into "zero
 * controls are assessed", which is a measured claim made from an absent one.
 *
 * `coverage_pct` is deliberately never rendered. The route computes it as
 * `pass / assessed` with an `else 0.0` when nothing is assessed
 * (`govern_compliance_service.py:1018`), so a 0.0 means EITHER "every assessed control
 * failed" OR "nothing is assessed" — an `or 0` on the server side of the wire. The verdict
 * split goes into `method` only when there is a verdict to split.
 *
 * EXPORTED so the gate can EXERCISE the five arms instead of grepping for them. Every
 * source assertion this repo has written about honesty behaviour has been satisfiable by
 * the comment describing the line; a call with `{ live: false, assessed_count: 0 }` that
 * must come back `assessed: null` cannot be.
 */
export function frameworkFigure(tile: FrameworkTile, read: FrameworkRead | undefined): FrameworkFigure {
  const endpoint = `govern/compliance/frameworks/${tile.frameworkId}/summary`;
  const base = { assessed: null, loading: false, live: false, source: endpoint, detail: null };

  if (read === undefined) {
    const mapped = catalogFrameworkFor(tile) !== null;
    return {
      ...base,
      sub: mapped ? 'not read yet' : 'no catalog framework is mapped to this tile',
      method: mapped
        ? `Read lazily from ${endpoint} on first entry to this tab.`
        : `No framework in the compliance catalog answers to id "${tile.frameworkId}" under the name "${tile.label}", so nothing is fetched and no figure is published. Establishing the mapping is the prerequisite, not fetching.`,
    };
  }
  if (read.state === 'loading') {
    return { ...base, loading: true, sub: 'the read has not answered yet', method: `In flight: ${endpoint}.` };
  }
  if (read.state === 'failed') {
    return {
      ...base,
      sub: 'the read did not answer, so this is unknown',
      method: `${endpoint} did not answer. The assessed count is unknown here, which is not the same as zero.`,
    };
  }

  const s = read.summary;
  const count = s.assessed_count;
  // The payload's OWN flag, and the only place this surface decides a tile is measured.
  const live = s.live === true;
  const source = s.source === undefined ? endpoint : `${endpoint} (${s.source})`;
  if (live && count !== undefined) {
    const split = `${s.pass_count} pass, ${s.in_progress_count} in progress, ${s.fail_count} fail`;
    const orphans =
      s.orphaned_attestation_count === undefined || s.orphaned_attestation_count === 0
        ? ''
        : ` ${s.orphaned_attestation_count} further stored attestation(s) carry a control id absent from the catalog and are EXCLUDED from this count, so no surface can render them.`;
    return {
      assessed: count,
      loading: false,
      live: true,
      source,
      detail: s.note === undefined ? null : s.note,
      sub: `of ${s.total_controls} ${s.framework_name} controls assessed`,
      method:
        `${count} of ${s.total_controls} catalog controls for "${s.framework_id}" carry a stored attestation, read from ${endpoint}.` +
        (count === 0
          ? ' Nothing has been attested against this framework: a measured zero, not an unread one.'
          : ` Of those: ${split}.`) +
        orphans +
        ' This counts CONTROLS, not models.',
    };
  }
  return {
    ...base,
    source,
    sub:
      count === undefined
        ? 'this backend sent no assessed count'
        : 'the attestation store could not be read, so this is NOT ASSESSED rather than zero',
    method:
      count === undefined
        ? `${endpoint} answered without an assessed_count field, so the measured bucket is unknown here.`
        : `${endpoint} answered with live=false. The route documents those counts as NOT ASSESSED rather than zero, so none of them is published as a figure.`,
  };
}

export const FRAMEWORK_TILES: readonly FrameworkTile[] = [
  {
    label: 'SR 26-2',
    region: 'US Federal Reserve',
    frameworkId: 'sr26-2',
    color: 'text-violet-600',
    bg: 'bg-violet-50',
    border: 'border-violet-200',
    integration:
      'A reachable attestation store. The summary route returns live=false when the DynamoDB attestation table cannot be read, and its counts are then NOT ASSESSED rather than zero, so no figure is published from them.',
    scope: {
      qualifier: SR26_AI_SCOPE_IS_INFERENCE,
      footnote: SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED,
      url: SR26_ATTACHMENT_URL,
    },
  },
  {
    label: 'OSFI E-23',
    region: 'Canada',
    frameworkId: 'osfi-e23',
    color: 'text-pink-600',
    bg: 'bg-pink-50',
    border: 'border-pink-200',
    integration:
      'A reachable attestation store. The summary route returns live=false when the DynamoDB attestation table cannot be read, and its counts are then NOT ASSESSED rather than zero, so no figure is published from them.',
    // null is a DECISION, not a default: E-23's AI/ML scope is the regulator's own, so
    // copying SR 26-2's exclusion across would invent a second wrong claim. Re-checked
    // against the catalog's own description of the guideline on 2026-11-12 when this tile
    // became measured, because a caveat matters more once the number beside it is real.
    scope: null,
  },
  {
    label: 'NIST AI RMF',
    region: 'US',
    frameworkId: 'nist-ai-rmf',
    color: 'text-blue-600',
    bg: 'bg-blue-50',
    border: 'border-blue-200',
    integration:
      'A reachable attestation store. The summary route returns live=false when the DynamoDB attestation table cannot be read, and its counts are then NOT ASSESSED rather than zero, so no figure is published from them.',
    scope: null,
  },
  {
    label: 'EU AI Act',
    region: 'European Union',
    frameworkId: 'eu-ai-act',
    color: 'text-amber-600',
    bg: 'bg-amber-50',
    border: 'border-amber-200',
    integration:
      'A reachable attestation store. The summary route returns live=false when the DynamoDB attestation table cannot be read, and its counts are then NOT ASSESSED rather than zero, so no figure is published from them.',
    scope: null,
  },
];

// ─────────────────────────── Risk Categories ───────────────────────────

const RISK_CATEGORIES = [
  { id: 'bias', name: 'Algorithmic Bias', icon: 'scale' as const, desc: 'Disparate treatment or outcomes across protected groups' },
  { id: 'privacy', name: 'Privacy & Data', icon: 'lock-closed' as const, desc: 'PII exposure, unauthorized access, data rights' },
  { id: 'accuracy', name: 'Accuracy & Hallucination', icon: 'viewfinder-circle' as const, desc: 'False outputs, hallucinations, incorrect decisions' },
  { id: 'security', name: 'Cybersecurity', icon: 'shield-check' as const, desc: 'Prompt injection, adversarial attacks, exploitation' },
  { id: 'autonomy', name: 'Excessive Autonomy', icon: 'cpu-chip' as const, desc: 'Over-reliance on automation, loss of human control' },
  { id: 'transparency', name: 'Transparency', icon: 'eye' as const, desc: 'Lack of explainability, insufficient audit trail' },
  { id: 'compliance', name: 'Regulatory', icon: 'clipboard' as const, desc: 'ECOA, Fair Lending, SR 26-2, EU AI Act violations' },
  { id: 'operational', name: 'Operational', icon: 'cog' as const, desc: 'System failures, cascading errors, availability' },
];

const MITIGATION_TYPES = [
  { id: 'eliminate', label: 'Eliminate', tag: 'Primary', color: '#10b981', desc: 'Remove the risk source entirely' },
  { id: 'reduce', label: 'Reduce', tag: 'Primary', color: '#3b82f6', desc: 'Lower inherent risk level' },
  { id: 'control', label: 'Control', tag: 'Secondary', color: '#f59e0b', desc: 'Manage residual risk' },
  { id: 'monitor', label: 'Monitor', tag: 'Supporting', color: '#8b5cf6', desc: 'Detect and respond to incidents' },
];

// ─────────────────────────── Risk Calculations ───────────────────────────

const getRiskScore = (s: number, l: number) => s * l;
const getRiskClass = (s: number, l: number): string => {
  const score = getRiskScore(s, l);
  if (score >= 16) return 'Critical';
  if (score >= 10) return 'High';
  if (score >= 6) return 'Medium';
  if (score >= 3) return 'Low';
  return 'Very Low';
};

const getRiskColor = (riskClass: string): string => {
  const colors: Record<string, string> = {
    'Critical': '#991b1b',
    'High': '#ef4444',
    'Medium': '#f59e0b',
    'Low': '#3b82f6',
    'Very Low': '#10b981',
  };
  return colors[riskClass] || '#64748b';
};

const RISK_CLASS_STYLES: Record<string, string> = {
  'Critical': 'bg-rose-100 text-rose-800 border-rose-300',
  'High': 'bg-orange-100 text-orange-800 border-orange-300',
  'Medium': 'bg-amber-100 text-amber-800 border-amber-300',
  'Low': 'bg-blue-100 text-blue-800 border-blue-300',
  'Very Low': 'bg-emerald-100 text-emerald-800 border-emerald-300',
};

const TIER_STYLES: Record<string, string> = {
  'Tier 1': 'bg-rose-50 text-rose-700 border-rose-200',
  'Tier 2': 'bg-amber-50 text-amber-700 border-amber-200',
  'Tier 3': 'bg-emerald-50 text-emerald-700 border-emerald-200',
};

// ─────────────────────────── Mock Risk Data ───────────────────────────

interface RiskItem {
  id: string;
  name: string;
  category: string;
  description: string;
  severity: number;
  likelihood: number;
  mitigations: { text: string; type: string }[];
  residualSeverity: number;
  residualLikelihood: number;
}

interface ModelRiskAssessment {
  modelId: string;
  modelName: string;
  provider: string;
  tier: string;
  risks: RiskItem[];
  lastAssessment: string;
  nextReview: string;
  assessor: string;
  status: 'draft' | 'in-review' | 'approved';
}

const DEFAULT_RISKS: RiskItem[] = [
  { id: 'R01', name: 'Output Hallucination', category: 'accuracy', description: 'Model generates fabricated information presented as fact', severity: 4, likelihood: 3, mitigations: [{ text: 'Guardrail grounding check enabled', type: 'control' }, { text: 'Citation requirement in prompts', type: 'reduce' }], residualSeverity: 3, residualLikelihood: 2 },
  { id: 'R02', name: 'Prompt Injection', category: 'security', description: 'Malicious input manipulates model behavior', severity: 4, likelihood: 2, mitigations: [{ text: 'Input validation guardrails', type: 'control' }], residualSeverity: 3, residualLikelihood: 1 },
  { id: 'R03', name: 'PII Leakage', category: 'privacy', description: 'Sensitive data exposed in model outputs', severity: 5, likelihood: 2, mitigations: [{ text: 'PII detection guardrail (31 types)', type: 'control' }, { text: 'Output filtering active', type: 'reduce' }], residualSeverity: 3, residualLikelihood: 1 },
  { id: 'R04', name: 'Biased Outputs', category: 'bias', description: 'Disparate treatment across demographic groups', severity: 4, likelihood: 3, mitigations: [{ text: 'Bias testing in eval suite', type: 'monitor' }], residualSeverity: 3, residualLikelihood: 2 },
  { id: 'R05', name: 'Lack of Explainability', category: 'transparency', description: 'Cannot explain reasoning for decisions', severity: 3, likelihood: 4, mitigations: [{ text: 'Chain-of-thought prompting', type: 'reduce' }], residualSeverity: 2, residualLikelihood: 3 },
];

const INITIAL_ASSESSMENTS: ModelRiskAssessment[] = MODELS.map(m => ({
  modelId: m.id,
  modelName: m.name,
  provider: m.provider,
  tier: m.tier,
  risks: DEFAULT_RISKS.map(r => ({
    ...r,
    severity: r.severity + (m.tier === 'Tier 1' ? 1 : m.tier === 'Tier 3' ? -1 : 0),
    residualSeverity: r.residualSeverity + (m.tier === 'Tier 1' ? 1 : m.tier === 'Tier 3' ? -1 : 0),
  })).map(r => ({ ...r, severity: Math.min(5, Math.max(1, r.severity)), residualSeverity: Math.min(5, Math.max(1, r.residualSeverity)) })),
  lastAssessment: '2026-04-15',
  nextReview: m.tier === 'Tier 1' ? '2026-07-15' : m.tier === 'Tier 2' ? '2026-10-15' : '2027-04-15',
  assessor: 'MRM Team',
  status: m.tier === 'Tier 1' ? 'approved' : 'in-review',
}));

// ─────────────────────────── Component ───────────────────────────

type Tab = 'risk-assessment' | 'attestation' | 'model-cards' | 'schedule';

export default function ModelGovernance() {
  const [activeTab, setActiveTab] = useState<Tab>('risk-assessment');
  const [selectedModelId, setSelectedModelId] = useState<string | null>(MODELS[0]?.id || null);
  const [editingRisk, setEditingRisk] = useState<string | null>(null);
  const [newMitigation, setNewMitigation] = useState('');
  const [newMitigationType, setNewMitigationType] = useState('control');
  const [assessments, setAssessments] = usePersistedState<ModelRiskAssessment[]>('model_assessments', INITIAL_ASSESSMENTS);
  const [toast, setToast] = useState<string | null>(null);

  // Live Bedrock model catalog. The ONLY live read on the risk-assessment tab, and it
  // covers exactly one number: how many models the account's catalog lists.
  //
  // The `unifiedModels` useMemo that used to live here was DELETED. It merged the live
  // catalog onto the five seeded models and was consumed by nothing except the Live badge
  // that then sat over the seeded rows — so the merge's only effect on screen was to make
  // seeded rows look measured. `catalog.total` is the catalog's own count and is the
  // honest thing to badge; the join it was faking belongs to ModelRegistry, which has one.
  const { catalog, loading: catalogLoading } = useGovernModels(7, 3);

  /**
   * Control-level compliance posture, fetched on FIRST ENTRY to the Frameworks tab and
   * not on mount.
   *
   * The read is a DynamoDB scan joined against the 826-row control catalog, and this
   * component mounts on a tab that does not render it. `postureError !== null` stops the
   * retry loop a failed read would otherwise drive through the effect's own dependency.
   */
  const [postureData, setPostureData] = useState<PostureWire | null>(null);
  const [postureLoading, setPostureLoading] = useState(false);
  const [postureError, setPostureError] = useState<string | null>(null);

  useEffect(() => {
    if (activeTab !== 'attestation' || postureData !== null || postureError !== null) return;
    let cancelled = false;
    setPostureLoading(true);
    complianceApi.getPosture()
      .then(response => {
        if (!cancelled) setPostureData(response as PostureWire);
      })
      .catch(() => {
        // NOT a zero. A failed read means the control position is unknown, and the card
        // below renders this sentence instead of any number.
        if (!cancelled) setPostureError('The control attestation read did not answer, so the measured position is unknown here.');
      })
      .finally(() => {
        if (!cancelled) setPostureLoading(false);
      });
    return () => { cancelled = true; };
  }, [activeTab, postureData, postureError]);

  /**
   * One read PER FRAMEWORK, fetched on first entry to the Frameworks tab.
   *
   * FOUR INDEPENDENT READS, NOT ONE, and that is deliberate. A single pooled call would
   * make one unreachable framework take the other three down with it; keyed separately, a
   * tile that cannot answer says so while its neighbours publish their measurements. This
   * is the "reads degrade independently so null never means 0" rule applied per tile
   * rather than per surface.
   *
   * A tile with no VERIFIED catalog mapping is never requested — `catalogFrameworkFor`
   * returning null means no measurable source has been established for that instrument,
   * and firing a GET at an unmapped id would 404 and present as a failed read rather than
   * as the design gap it is.
   *
   * Keyed on absence from the record, so the effect settles: the first run marks each
   * pending id `loading`, which removes it from `pending`, which makes the next run return
   * early. Same shape and same reasoning as the posture read above.
   */
  const [frameworkReads, setFrameworkReads] = useState<Record<string, FrameworkRead>>({});

  useEffect(() => {
    if (activeTab !== 'attestation') return;
    const pending = FRAMEWORK_TILES.filter(
      t => catalogFrameworkFor(t) !== null && frameworkReads[t.frameworkId] === undefined,
    );
    if (pending.length === 0) return;
    let cancelled = false;
    setFrameworkReads(prev => {
      const next = { ...prev };
      for (const t of pending) next[t.frameworkId] = { state: 'loading' };
      return next;
    });
    for (const tile of pending) {
      const id = tile.frameworkId;
      complianceApi.getFrameworkSummary(id)
        .then(summary => {
          if (!cancelled) {
            setFrameworkReads(prev => ({
              ...prev,
              [id]: { state: 'answered', summary: summary as FrameworkSummaryWire },
            }));
          }
        })
        .catch(() => {
          // NOT a zero, and not a shared failure either. Only this framework is unknown.
          if (!cancelled) setFrameworkReads(prev => ({ ...prev, [id]: { state: 'failed' } }));
        });
    }
    return () => { cancelled = true; };
  }, [activeTab, frameworkReads]);

  const flashToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2800);
  };

  const selectedAssessment = selectedModelId
    ? assessments.find(a => a.modelId === selectedModelId)
    : null;

  const addMitigation = (riskId: string) => {
    const text = newMitigation.trim();
    if (!text || !selectedModelId) return;
    setAssessments(prev => prev.map(a =>
      a.modelId === selectedModelId
        ? { ...a, risks: a.risks.map(r => r.id === riskId ? { ...r, mitigations: [...r.mitigations, { text, type: newMitigationType }] } : r) }
        : a,
    ));
    setNewMitigation('');
    flashToast('Mitigation added');
  };

  const addRisk = () => {
    if (!selectedModelId) return;
    const newId = `R${String(Date.now()).slice(-4)}`;
    const starter: RiskItem = {
      id: newId, name: 'New Risk', category: 'accuracy', description: 'Describe the risk…',
      severity: 3, likelihood: 3, mitigations: [], residualSeverity: 3, residualLikelihood: 3,
    };
    setAssessments(prev => prev.map(a =>
      a.modelId === selectedModelId ? { ...a, risks: [...a.risks, starter] } : a,
    ));
    setEditingRisk(newId);
    flashToast('Risk added — edit to refine');
  };

  // Aggregate stats
  const stats = useMemo(() => {
    const all = assessments.flatMap(a => a.risks);
    const byClass: Record<string, number> = { Critical: 0, High: 0, Medium: 0, Low: 0, 'Very Low': 0 };
    all.forEach(r => {
      const cls = getRiskClass(r.residualSeverity, r.residualLikelihood);
      byClass[cls]++;
    });
    return {
      totalRisks: all.length,
      mitigated: all.filter(r => r.mitigations.length > 0).length,
      byClass,
      criticalHigh: byClass.Critical + byClass.High,
    };
  }, [assessments]);

  const TABS: { id: Tab; label: string }[] = [
    { id: 'risk-assessment', label: 'Risk Assessment' },
    { id: 'attestation', label: 'MRM Frameworks' },
    { id: 'model-cards', label: 'Model Cards' },
    { id: 'schedule', label: 'Review Schedule' },
  ];

  return (
    <div className="space-y-6">
      {/* Shared metric contract: Model Management's contribution to the scorecard */}
      <ModelMetricsPanel />

      {/* Tab Navigation */}
      <div className="flex gap-1 p-1 bg-slate-100/80 rounded-xl w-fit" role="tablist" aria-label="Model Governance sections">
        {TABS.map(tab => (
          <button
            key={tab.id}
            role="tab"
            aria-selected={activeTab === tab.id}
            aria-controls={`tabpanel-${tab.id}`}
            onClick={() => setActiveTab(tab.id)}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${
              activeTab === tab.id
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* ═══════════════════ RISK ASSESSMENT TAB ═══════════════════ */}
      {activeTab === 'risk-assessment' && (
        <div className="space-y-6">
          {/* Fleet Summary */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-slate-900">Fleet Risk Summary</h3>
                <MockDataBadge integration={SEEDED_BLOCKS.fleetRiskSummary} />
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-500">{`${stats.totalRisks} risks across ${assessments.length} models`}</span>
                <span className="text-slate-300">·</span>
                <span className="text-emerald-600">{`${stats.mitigated} of ${stats.totalRisks} with controls`}</span>
                {stats.criticalHigh > 0 && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span className="text-rose-600 font-semibold">{`${stats.criticalHigh} of ${stats.totalRisks} Critical or High`}</span>
                  </>
                )}
              </div>
            </div>
            <div className="grid grid-cols-5 gap-3">
              {['Critical', 'High', 'Medium', 'Low', 'Very Low'].map(level => (
                <div key={level} className={`p-3 rounded-lg border ${RISK_CLASS_STYLES[level]}`}>
                  <div className="text-2xl font-bold">{stats.byClass[level]}</div>
                  <div className="text-xs font-medium">{level}</div>
                  <div className="text-[9px] opacity-70">{`of ${stats.totalRisks} residual ratings`}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Model Selector + Risk Matrix */}
          <div className="grid grid-cols-3 gap-6">
            {/* Model List */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="flex items-center gap-2 mb-1">
                <h4 className="text-xs font-semibold text-slate-700 uppercase tracking-wide">Select Model</h4>
                <MockDataBadge integration={SEEDED_BLOCKS.modelSelector} />
              </div>
              {/* The live catalog count and the seeded row count are stated SEPARATELY,
                  each under its own badge. One sentence spanning both is how a live
                  denominator ends up lending its badge to a seeded numerator. */}
              <div className="flex items-center gap-1.5 mb-1">
                {/* `total` is DISTINCT models reachable from somewhere in the governed
                    region set, one row per model id rather than per (model, region) -
                    read off `FoundationModelCatalog` in `models/govern_models.py:68`, not
                    assumed. Saying "in this account" would overstate it. */}
                <span className="text-[10px] text-slate-500">
                  {catalog?.live === true
                    ? `${catalog.total} distinct models reachable in the governed Bedrock catalog`
                    : 'The Bedrock catalog was not read'}
                </span>
                <ProvenanceBadge
                  loading={catalogLoading && catalog === null}
                  live={catalog?.live === true}
                  source="Bedrock ListFoundationModels"
                  integration="GET /govern/models/catalog answering live from this account"
                  detail={catalog?.note ?? undefined}
                />
              </div>
              <div
                className="text-[10px] text-slate-400 mb-3"
                title="Row identifiers here are mockData.ts ids such as haiku-4-5, not Bedrock model ids, so no join to the catalog above is possible without a real risk register."
              >
                {`None of the ${assessments.length} rows below is joined to that catalog`}
              </div>
              <div className="space-y-2">
                {assessments.map(assessment => {
                  const worstRisk = assessment.risks.reduce((worst, r) => {
                    const cls = getRiskClass(r.residualSeverity, r.residualLikelihood);
                    const order = ['Very Low', 'Low', 'Medium', 'High', 'Critical'];
                    return order.indexOf(cls) > order.indexOf(worst) ? cls : worst;
                  }, 'Very Low');

                  return (
                    <button
                      key={assessment.modelId}
                      onClick={() => setSelectedModelId(assessment.modelId)}
                      className={`w-full p-3 rounded-lg border text-left transition-all ${
                        selectedModelId === assessment.modelId
                          ? 'ring-2 ring-blue-500 bg-blue-50/50 border-blue-200'
                          : 'bg-white border-slate-200 hover:border-slate-300 hover:shadow-sm'
                      }`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-sm font-medium text-slate-900">{assessment.modelName}</span>
                        <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border ${TIER_STYLES[assessment.tier]}`}>
                          {assessment.tier}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-[10px]">
                        <span className="text-slate-500">{assessment.risks.length} risks</span>
                        <span className={`font-medium px-1.5 py-0.5 rounded ${RISK_CLASS_STYLES[worstRisk]}`}>
                          {worstRisk}
                        </span>
                        <span className={`ml-auto px-1.5 py-0.5 rounded ${
                          assessment.status === 'approved' ? 'bg-emerald-100 text-emerald-700' :
                          assessment.status === 'in-review' ? 'bg-amber-100 text-amber-700' :
                          'bg-slate-100 text-slate-600'
                        }`}>
                          {assessment.status}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 5×5 Risk Matrix */}
            <div className="col-span-2 bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-2">
                  <h4 className="text-sm font-semibold text-slate-900">
                    Risk Matrix — {selectedAssessment?.modelName || 'Select a model'}
                  </h4>
                  <MockDataBadge integration={SEEDED_BLOCKS.riskMatrix} />
                </div>
                <div className="text-[10px] text-slate-500">
                  Residual risk after controls
                </div>
              </div>

              {selectedAssessment && (
                <div className="flex gap-6">
                  {/* Matrix Grid */}
                  <div className="flex-1">
                    <div className="flex items-end gap-2 mb-2">
                      <div className="w-8" />
                      <div className="flex-1 grid grid-cols-5 gap-1 text-[9px] text-slate-500 text-center">
                        <span>Rare</span><span>Unlikely</span><span>Possible</span><span>Likely</span><span>Certain</span>
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <div className="w-8 flex flex-col justify-around text-[9px] text-slate-500 text-right pr-1">
                        <span>5</span><span>4</span><span>3</span><span>2</span><span>1</span>
                      </div>
                      <div className="flex-1 grid grid-cols-5 gap-1">
                        {[5, 4, 3, 2, 1].map(s =>
                          [1, 2, 3, 4, 5].map(l => {
                            const risksHere = selectedAssessment.risks.filter(
                              r => r.residualSeverity === s && r.residualLikelihood === l
                            );
                            const riskClass = getRiskClass(s, l);
                            return (
                              <div
                                key={`${s}-${l}`}
                                className={`aspect-square rounded-lg flex items-center justify-center border ${RISK_CLASS_STYLES[riskClass]} relative group cursor-pointer`}
                                title={`S${s} × L${l} = ${riskClass}\n${risksHere.map(r => r.name).join('\n')}`}
                              >
                                {risksHere.length > 0 && (
                                  <span className="w-6 h-6 rounded-full bg-slate-800 text-white text-[10px] font-bold flex items-center justify-center">
                                    {risksHere.length}
                                  </span>
                                )}
                                {risksHere.length > 0 && (
                                  <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block z-10">
                                    <div className="bg-slate-900 text-white text-[10px] px-2 py-1 rounded shadow-lg whitespace-nowrap">
                                      {risksHere.map(r => r.id).join(', ')}
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                    <div className="flex justify-between mt-2 text-[9px] text-slate-500">
                      <span>← Lower Likelihood</span>
                      <span>Higher Likelihood →</span>
                    </div>
                  </div>

                  {/* Legend */}
                  <div className="w-32 space-y-1">
                    <div className="text-[10px] font-semibold text-slate-700 mb-2">Risk Levels</div>
                    {['Critical', 'High', 'Medium', 'Low', 'Very Low'].map(level => (
                      <div key={level} className="flex items-center gap-2">
                        <div className={`w-3 h-3 rounded ${RISK_CLASS_STYLES[level]}`} />
                        <span className="text-[10px] text-slate-600">{level}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Risk Details */}
          {selectedAssessment && (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-2">
                  <h4 className="text-sm font-semibold text-slate-900">Risk Register — {selectedAssessment.modelName}</h4>
                  <MockDataBadge integration={SEEDED_BLOCKS.riskRegister} />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] text-slate-500">
                    Assessed: {selectedAssessment.lastAssessment} by {selectedAssessment.assessor}
                  </span>
                  <button onClick={addRisk} className="px-3 py-1.5 text-xs font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700">
                    + Add Risk
                  </button>
                </div>
              </div>

              <div className="space-y-3">
                {selectedAssessment.risks.map(risk => {
                  const category = RISK_CATEGORIES.find(c => c.id === risk.category);
                  const inherentClass = getRiskClass(risk.severity, risk.likelihood);
                  const residualClass = getRiskClass(risk.residualSeverity, risk.residualLikelihood);
                  const isEditing = editingRisk === risk.id;

                  return (
                    <div
                      key={risk.id}
                      className={`p-4 rounded-lg border transition-all ${
                        isEditing ? 'ring-2 ring-blue-500 bg-blue-50/30' : 'bg-slate-50/50 hover:bg-slate-50'
                      }`}
                      style={{ borderLeftWidth: '4px', borderLeftColor: getRiskColor(residualClass) }}
                    >
                      {/* Risk Header */}
                      <div className="flex items-start justify-between mb-3">
                        <div className="flex items-center gap-3">
                          {category?.icon && <Icon name={category.icon as IconName} className="w-5 h-5 flex-shrink-0" />}
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-mono text-slate-400">{risk.id}</span>
                              <span className="text-sm font-semibold text-slate-900">{risk.name}</span>
                            </div>
                            <div className="text-xs text-slate-500">{category?.name} · {risk.description}</div>
                          </div>
                        </div>
                        <button
                          onClick={() => setEditingRisk(isEditing ? null : risk.id)}
                          className="text-xs text-blue-600 hover:text-blue-700 font-medium"
                        >
                          {isEditing ? 'Done' : 'Edit'}
                        </button>
                      </div>

                      {/* Risk Scores */}
                      <div className="grid grid-cols-4 gap-4 mb-3">
                        <div className="p-2 rounded bg-white border border-slate-200">
                          <div className="text-[9px] text-slate-500 uppercase mb-1">Inherent Risk</div>
                          <div className="flex items-center gap-2">
                            <span className={`text-xs font-bold px-2 py-0.5 rounded ${RISK_CLASS_STYLES[inherentClass]}`}>
                              {inherentClass}
                            </span>
                            <span className="text-[10px] text-slate-400">S{risk.severity}×L{risk.likelihood}={getRiskScore(risk.severity, risk.likelihood)}</span>
                          </div>
                        </div>
                        <div className="p-2 rounded bg-white border border-slate-200">
                          <div className="text-[9px] text-slate-500 uppercase mb-1">Controls</div>
                          <div className="text-sm font-semibold text-slate-900">{risk.mitigations.length} active</div>
                        </div>
                        <div className="p-2 rounded bg-white border border-slate-200">
                          <div className="text-[9px] text-slate-500 uppercase mb-1">Residual Risk</div>
                          <div className="flex items-center gap-2">
                            <span className={`text-xs font-bold px-2 py-0.5 rounded ${RISK_CLASS_STYLES[residualClass]}`}>
                              {residualClass}
                            </span>
                            <span className="text-[10px] text-slate-400">S{risk.residualSeverity}×L{risk.residualLikelihood}={getRiskScore(risk.residualSeverity, risk.residualLikelihood)}</span>
                          </div>
                        </div>
                        <div className="p-2 rounded bg-white border border-slate-200">
                          <div className="text-[9px] text-slate-500 uppercase mb-1">Reduction</div>
                          <div className="text-sm font-semibold text-emerald-600">
                            -{getRiskScore(risk.severity, risk.likelihood) - getRiskScore(risk.residualSeverity, risk.residualLikelihood)} pts
                          </div>
                        </div>
                      </div>

                      {/* Mitigations */}
                      <div className="mb-2">
                        <div className="text-[10px] font-semibold text-slate-700 uppercase mb-2">Mitigations & Controls</div>
                        <div className="space-y-1">
                          {risk.mitigations.map((m, i) => {
                            const mtype = MITIGATION_TYPES.find(t => t.id === m.type);
                            return (
                              <div key={i} className="flex items-center gap-2 text-xs bg-white rounded px-2 py-1.5 border border-slate-100">
                                <span className="font-semibold px-1.5 py-0.5 rounded text-[9px]" style={{ background: mtype?.color + '20', color: mtype?.color }}>
                                  {mtype?.tag}
                                </span>
                                <span className="text-slate-700">{m.text}</span>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {/* Add Mitigation (when editing) */}
                      {isEditing && (
                        <div className="flex gap-2 mt-3 pt-3 border-t border-slate-200">
                          <select
                            value={newMitigationType}
                            onChange={e => setNewMitigationType(e.target.value)}
                            aria-label={`Mitigation type for ${risk.name}`}
                            className="px-2 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                          >
                            {MITIGATION_TYPES.map(t => (
                              <option key={t.id} value={t.id}>{t.label}</option>
                            ))}
                          </select>
                          <input
                            type="text"
                            value={newMitigation}
                            onChange={e => setNewMitigation(e.target.value)}
                            aria-label={`Mitigation measure for ${risk.name}`}
                            placeholder="Describe mitigation measure..."
                            className="flex-1 px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
                          />
                          <button
                            onClick={() => addMitigation(risk.id)}
                            disabled={!newMitigation.trim()}
                            className="px-3 py-1.5 text-xs font-medium bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            Add
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ═══════════════════ MRM FRAMEWORKS TAB ═══════════════════ */}
      {activeTab === 'attestation' && (
        <div className="space-y-6">
          {/* Global Framework Summary — one MEASURED read per instrument.
              The badge is rendered INSIDE the map, so it cannot be present on three tiles
              and forgotten on the fourth, and `FrameworkTile.frameworkId` / `.integration`
              are required so a fifth tile cannot arrive without a traceable source.

              `frameworkFigure` owns every honesty decision: whether there is a number at
              all, what its denominator is, and what the badge may claim. The JSX below
              renders what it returns and decides nothing, which is why a measured zero and
              an unread tile cannot drift into the same string here. */}
          <div className="grid grid-cols-4 gap-4">
            {FRAMEWORK_TILES.map(kpi => {
              const figure = frameworkFigure(kpi, frameworkReads[kpi.frameworkId]);
              return (
                <div
                  key={kpi.label}
                  className={`${kpi.bg} backdrop-blur-sm rounded-xl border ${kpi.border} p-4 shadow-sm`}
                  title={kpi.scope ? kpi.scope.footnote : undefined}
                >
                  <div className="flex items-start justify-between gap-1">
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-700 flex items-center gap-1">
                        {kpi.label}
                        {kpi.scope !== null && (
                          <Icon name="exclamation-triangle" className="w-3 h-3 text-amber-600 flex-shrink-0" />
                        )}
                      </div>
                      <div className="text-[9px] text-slate-500 -mt-0.5">{kpi.region}</div>
                    </div>
                    <ProvenanceBadge
                      loading={figure.loading}
                      live={figure.live}
                      source={figure.source}
                      integration={kpi.integration}
                      detail={figure.detail}
                    />
                  </div>
                  {/* The method rides on the number it qualifies, not beside it as body
                      copy: this file's prose ceiling is zero paragraphs and `title=` is
                      the house device for carrying 40-60 words of method. */}
                  <div className={`text-2xl font-bold mt-1.5 ${kpi.color}`} title={figure.method}>
                    {figure.assessed === null ? 'Not measured' : figure.assessed}
                  </div>
                  <div className="text-xs text-slate-500">{figure.sub}</div>
                </div>
              );
            })}
          </div>

          {/* THE INSTRUMENT'S OWN WORDS ABOUT ITS OWN SCOPE, IMPORTED VERBATIM.
              Driven off `scope`, so a tile that declares one gets this card automatically
              and a tile that declares null gets nothing. The text is never paraphrased
              here: `sr26Provenance.ts` is the single copy of every one of these facts,
              because the last time this product restated one it reached six rendered
              strings and six comments before anyone checked the source. */}
          {FRAMEWORK_TILES.flatMap(t => (t.scope ? [{ label: t.label, scope: t.scope }] : [])).map(
            ({ label, scope }) => (
              <div
                key={label}
                className="bg-amber-50/70 backdrop-blur-sm rounded-xl border border-amber-200 p-4 shadow-sm flex items-start gap-3"
              >
                <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-amber-900">
                    {`${label}: what the instrument itself says about its scope`}
                  </div>
                  <div className="text-[11px] text-amber-900/80 mt-1" title={scope.footnote}>
                    {scope.qualifier}
                  </div>
                  <a
                    href={scope.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[10px] font-medium text-amber-700 underline mt-1.5 inline-block"
                  >
                    Read the attached guidance
                  </a>
                </div>
              </div>
            ),
          )}

          {/* THE POOLED COMPLIANCE READ, kept as its own card.
              Still deliberately NOT folded into the tiles above, but the reason changed on
              2026-11-12: it is no longer "the tiles are per-model and this is not", since
              the tiles are control-level reads now too. It is that this one pools all
              fifteen frameworks while each tile is one, so the two have different
              denominators and a reader comparing them has to be told which is which. */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between gap-2 mb-1">
              <h3 className="text-sm font-semibold text-slate-900">Measured compliance position, at control level</h3>
              <ProvenanceBadge
                loading={postureLoading && postureData === null}
                live={postureData?.live === true}
                source={
                  postureData?.source
                    ? `govern/compliance/posture (${postureData.source})`
                    : 'govern/compliance/posture'
                }
                integration="A reachable attestation table. When the store cannot be read the route returns live=false and these counts are NOT ASSESSED rather than zero."
                detail={postureData?.note ?? undefined}
              />
            </div>
            <div
              className="text-[11px] text-slate-500 mb-3"
              title="Each tile above counts the catalog controls of ONE framework that carry a stored attestation. This read counts the same thing pooled across all fifteen, so those four are four of the fifteen contributors to this number rather than a different kind of figure. Neither is a count of models."
            >
              {POSTURE_IS_NOT_PER_MODEL}
            </div>

            {postureError !== null && (
              <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3">
                {postureError}
              </div>
            )}

            {postureData !== null && (
              <>
                <div className="grid grid-cols-4 gap-3">
                  {[
                    {
                      label: 'Controls assessed',
                      value: postureData.total_assessed,
                      sub: `of ${postureData.total_controls} in the control catalog`,
                    },
                    {
                      label: 'Attested pass',
                      value: postureData.total_pass,
                      sub:
                        postureData.total_assessed === undefined
                          ? 'denominator not measured'
                          : `of ${postureData.total_assessed} assessed`,
                    },
                    {
                      label: 'Attested fail',
                      value: postureData.total_gaps,
                      sub:
                        postureData.total_assessed === undefined
                          ? 'denominator not measured'
                          : `of ${postureData.total_assessed} assessed`,
                    },
                    {
                      label: 'Auto detected',
                      value: postureData.auto_detected_count,
                      sub:
                        postureData.total_assessed === undefined
                          ? 'denominator not measured'
                          : `of ${postureData.total_assessed} assessed`,
                    },
                  ].map(tile => (
                    <div key={tile.label} className="p-3 rounded-lg border border-slate-200 bg-slate-50/60">
                      <div className="text-xl font-bold text-slate-900">
                        {tile.value === undefined ? 'Not measured' : tile.value}
                      </div>
                      <div className="text-[10px] font-medium text-slate-600">{tile.label}</div>
                      <div className="text-[9px] text-slate-400">{tile.sub}</div>
                    </div>
                  ))}
                </div>
                <div className="text-[10px] text-slate-400 mt-2">
                  {postureData.last_sync
                    ? `Last store sync ${postureData.last_sync}`
                    : 'The store reported no last sync time'}
                </div>
              </>
            )}
          </div>

          {/* Framework Legend */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
            <div className="flex items-center justify-between">
              <div className="text-sm font-semibold text-slate-900">Cross-Jurisdictional MRM Compliance</div>
              <div className="flex items-center gap-4 text-[10px]">
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-violet-500"></span> SR 26-2 (US Fed)</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-pink-500"></span> OSFI E-23 (Canada)</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-blue-500"></span> NIST AI RMF (US)</span>
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-amber-500"></span> EU AI Act</span>
              </div>
            </div>
          </div>

          {/* Per-Model Framework Compliance */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center gap-2 mb-4">
              <h3 className="text-sm font-semibold text-slate-900">Model Framework Compliance & Approval Status</h3>
              <MockDataBadge integration={SEEDED_BLOCKS.perModelFrameworks} />
            </div>
            <div className="space-y-4">
              {MODELS.map(model => {
                const detail = MODEL_DETAILS[model.id];
                if (!detail) return null;

                const frameworkColors: Record<string, { bg: string; border: string; text: string; bar: string }> = {
                  'SR 26-2 (US Fed)': { bg: 'bg-violet-50', border: 'border-violet-200', text: 'text-violet-700', bar: 'bg-violet-500' },
                  'OSFI E-23 (Canada)': { bg: 'bg-pink-50', border: 'border-pink-200', text: 'text-pink-700', bar: 'bg-pink-500' },
                  'NIST AI RMF (US)': { bg: 'bg-blue-50', border: 'border-blue-200', text: 'text-blue-700', bar: 'bg-blue-500' },
                  'EU AI Act': { bg: 'bg-amber-50', border: 'border-amber-200', text: 'text-amber-700', bar: 'bg-amber-500' },
                };

                const frameworks = detail.mrmFrameworks || [];

                return (
                  <div key={model.id} className="p-4 border border-slate-200 rounded-lg">
                    <div className="flex items-center justify-between mb-3">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-slate-900">{model.name}</span>
                        <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border ${TIER_STYLES[model.tier]}`}>
                          {model.tier}
                        </span>
                      </div>
                      <div className="flex items-center gap-3">
                        {detail.attestation.sr26_2.attested && (
                          <span className="text-[10px] font-medium text-violet-600 bg-violet-50 px-2 py-0.5 rounded inline-flex items-center gap-1">
                            <span className="font-bold">US</span> SR Attested
                          </span>
                        )}
                        {detail.attestation.euAiAct.documented && (
                          <span className="text-[10px] font-medium text-amber-600 bg-amber-50 px-2 py-0.5 rounded inline-flex items-center gap-1">
                            <span className="font-bold">EU</span> Documented
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Framework Compliance Bars */}
                    <div className="grid grid-cols-4 gap-3 mb-4">
                      {frameworks.map((fw: { framework: string; compliance: number; controlsMet: number; totalControls: number }, idx: number) => {
                        const c = frameworkColors[fw.framework] || { bg: 'bg-slate-50', border: 'border-slate-200', text: 'text-slate-700', bar: 'bg-slate-500' };
                        const region = fw.framework.includes('Canada') ? 'CA' : fw.framework.includes('EU') ? 'EU' : 'US';
                        return (
                          <div key={idx} className={`${c.bg} ${c.border} border rounded-lg p-2.5`}>
                            <div className="flex items-center justify-between mb-1">
                              <span className="text-[10px] font-medium text-slate-600"><span className="font-bold">{region}</span> {fw.framework.split(' ')[0]}</span>
                              <span className={`text-[11px] font-bold ${c.text}`}>{fw.compliance}%</span>
                            </div>
                            <div className="w-full h-1.5 bg-white/60 rounded-full overflow-hidden">
                              <div className={`h-full ${c.bar} rounded-full transition-all`} style={{ width: `${fw.compliance}%` }}></div>
                            </div>
                            <div className="text-[9px] text-slate-500 mt-1">{fw.controlsMet}/{fw.totalControls} controls</div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Approval Chain */}
                    <div className="pt-3 border-t border-slate-100">
                      <div className="text-[10px] font-medium text-slate-500 mb-2">Approval Workflow</div>
                      <div className="flex items-center gap-2 overflow-x-auto pb-1">
                        {detail.approvalChain.map((step, i) => (
                          <div key={i} className="flex items-center gap-2 flex-shrink-0">
                            <div className={`px-2.5 py-1.5 rounded-lg text-[10px] min-w-[100px] ${
                              step.status === 'approved' ? 'bg-emerald-50 border border-emerald-200 text-emerald-700' :
                              step.status === 'pending' ? 'bg-amber-50 border border-amber-200 text-amber-700' :
                              'bg-slate-50 border border-slate-200 text-slate-500'
                            }`}>
                              <div className="font-semibold">{step.step}</div>
                              <div className="text-[9px] opacity-80">{step.approver}</div>
                            </div>
                            {i < detail.approvalChain.length - 1 && (
                              <span className="text-slate-300">→</span>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* ═══════════════════ MODEL CARDS TAB ═══════════════════ */}
      {activeTab === 'model-cards' && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900">Model Card Documentation</h3>
              <MockDataBadge integration={SEEDED_BLOCKS.modelCards} />
            </div>
            <button
              onClick={() => flashToast('Model card generation wizard coming soon')}
              className="px-4 py-2 text-xs font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700"
            >
              + Generate New Card
            </button>
          </div>

          <div className="grid grid-cols-2 gap-4">
            {MODELS.map(model => {
              const detail = MODEL_DETAILS[model.id];
              if (!detail) return null;

              const sections = [
                { name: 'Intended Use', complete: detail.attestation.modelCard.complete },
                { name: 'Training Data', complete: detail.attestation.modelCard.complete },
                { name: 'Evaluation Results', complete: detail.attestation.modelCard.complete },
                { name: 'Limitations & Risks', complete: detail.attestation.modelCard.complete },
                { name: 'Ethical Considerations', complete: detail.attestation.modelCard.complete },
              ];
              // Both halves kept: the percentage drives the colour, the fraction is what
              // renders. A bare "100% Complete" hides that all five sections are driven by
              // ONE seeded boolean, so the figure can only ever be 0 or 100.
              const completeSections = sections.filter(s => s.complete).length;
              const completePct = Math.round((completeSections / sections.length) * 100);

              return (
                <div key={model.id} className="p-4 border border-slate-200 rounded-lg hover:shadow-md transition-shadow">
                  <div className="flex items-start justify-between mb-3">
                    <div>
                      <div className="text-sm font-semibold text-slate-900">{model.name}</div>
                      <div className="text-xs text-slate-500">{model.provider}</div>
                    </div>
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${
                      completePct === 100 ? 'bg-emerald-100 text-emerald-700' :
                      completePct >= 60 ? 'bg-amber-100 text-amber-700' :
                      'bg-rose-100 text-rose-700'
                    }`}>
                      {`${completeSections} of ${sections.length} sections`}
                    </span>
                  </div>

                  <div className="space-y-1.5 mb-3">
                    {sections.map(section => (
                      <div key={section.name} className="flex items-center justify-between text-xs">
                        <span className="text-slate-600">{section.name}</span>
                        <span className={section.complete ? 'text-emerald-600' : 'text-slate-300'}>
                          {section.complete
                            ? <Icon name="check" className="w-3.5 h-3.5" />
                            : <Icon name="circle" className="w-3.5 h-3.5" />}
                        </span>
                      </div>
                    ))}
                  </div>

                  <div className="flex items-center justify-between text-xs text-slate-500 mb-3 pt-2 border-t border-slate-100">
                    <span>EU AI Act: {detail.attestation.euAiAct.classification}</span>
                  </div>

                  <div className="flex gap-2">
                    <a href={detail.attestation.modelCard.url} className="flex-1 px-3 py-1.5 text-xs font-medium text-blue-600 border border-blue-200 rounded-lg text-center hover:bg-blue-50">
                      View Card
                    </a>
                    <button
                      onClick={() => flashToast(`Editing model card for ${model.name}`)}
                      className="flex-1 px-3 py-1.5 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50"
                    >
                      Edit
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ═══════════════════ SCHEDULE TAB ═══════════════════ */}
      {activeTab === 'schedule' && (
        <div className="space-y-6">
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-slate-900">Validation & Review Schedule</h3>
                <MockDataBadge integration={SEEDED_BLOCKS.reviewSchedule} />
              </div>
              <button
                onClick={() => flashToast('Review scheduling wizard coming soon')}
                className="px-4 py-2 text-xs font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700"
              >
                + Schedule Review
              </button>
            </div>

            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] text-slate-400 uppercase tracking-wide border-b border-slate-200">
                  <th scope="col" className="text-left py-3 font-medium">Model</th>
                  <th scope="col" className="text-left py-3 font-medium">Tier</th>
                  <th scope="col" className="text-left py-3 font-medium">Last Validation</th>
                  <th scope="col" className="text-left py-3 font-medium">Next Review</th>
                  <th scope="col" className="text-left py-3 font-medium">Frequency</th>
                  <th scope="col" className="text-left py-3 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {assessments.map(assessment => {
                  const reviewDate = new Date(assessment.nextReview).getTime();
                  const now = new Date().getTime();
                  const daysUntil = Math.floor((reviewDate - now) / (1000 * 60 * 60 * 24));
                  const isOverdue = daysUntil < 0;
                  const isUpcoming = daysUntil <= 30 && daysUntil >= 0;

                  return (
                    <tr key={assessment.modelId} className="border-t border-slate-100 hover:bg-slate-50/50">
                      <td className="py-3 font-medium text-slate-900">{assessment.modelName}</td>
                      <td className="py-3">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${TIER_STYLES[assessment.tier]}`}>
                          {assessment.tier}
                        </span>
                      </td>
                      <td className="py-3 text-slate-600">{assessment.lastAssessment}</td>
                      <td className="py-3 text-slate-600">{assessment.nextReview}</td>
                      <td className="py-3 text-slate-500">
                        {assessment.tier === 'Tier 1' ? 'Quarterly' : assessment.tier === 'Tier 2' ? 'Semi-Annual' : 'Annual'}
                      </td>
                      <td className="py-3">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${
                          isOverdue ? 'bg-rose-100 text-rose-700' :
                          isUpcoming ? 'bg-amber-100 text-amber-700' :
                          'bg-emerald-100 text-emerald-700'
                        }`}>
                          {isOverdue ? 'Overdue' : isUpcoming ? `${daysUntil}d remaining` : 'On Track'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed bottom-6 right-6 px-4 py-3 rounded-lg shadow-lg text-sm font-medium z-50 bg-slate-800 text-white">
          {toast}
        </div>
      )}
    </div>
  );
}
