/**
 * modelOperationsProvenance — the provenance envelope for every file Model Operations
 * hands to a human, and the measured-vs-seeded arithmetic behind its dependency graph.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * `ModelOperations.tsx` rendered 16 fabricated dependency edges — complete with named
 * owners ("Fraud Ops", "Trading Desk") and SLA percentages ("99.95%") — and carried ZERO
 * provenance badges in 72KB of component. That is bad. What is worse, and what this
 * module is really for, is that the same component wrote fabricated rows into a
 * DOWNLOADABLE FILE titled "SR 26-2 Model Inventory Report".
 *
 * A badge talks to whoever is looking at the screen. A downloaded file outlives the
 * screen, loses every bit of surrounding context, and an "SR 26-2 Model Inventory" is
 * precisely the artefact that ends up attached to an email, in a board pack, or in front
 * of an examiner. Fabricated rows inside one are indefensible in a way that a labelled
 * on-screen mock is not. So the marking has to live IN the bytes.
 *
 * THE CHOICE MADE HERE, AND WHY
 * -----------------------------
 * Three options were available: block the export until real data exists, drop the seeded
 * rows from the file, or mark them in-file.
 *
 *   - Blocking removes a working demo capability and yields nothing, because **all five**
 *     report templates are built entirely from the demo fixture. There is no live
 *     substrate for any of them, so "block until real" is "delete the feature".
 *   - Dropping seeded rows produces an EMPTY inventory report, which is honest about its
 *     rows and silently dishonest about its subject: an empty SR 26-2 inventory asserts
 *     "this institution runs no models", the most flattering lie available.
 *   - Marking in-file keeps the artefact useful and makes the claim unmissable.
 *
 * So: mark in-file, and mark REDUNDANTLY, because a single marking is one truncation away
 * from gone. Four independent carriers, each of which survives the loss of the others:
 *
 *   1. the FILENAME is prefixed `ILLUSTRATIVE_`, so the attachment is marked before
 *      anyone opens it;
 *   2. a `__provenance` object is the FIRST key of the JSON arm;
 *   3. a watermark line is the FIRST line of the CSV arm and a banner the first block of
 *      the text arm — both before the header row, so an Excel import shows it on row 1;
 *   4. EVERY data row carries the mark in its own `provenance` field/column, so a row
 *      copied out of the file alone still carries it.
 *
 * Only (4) survives a copy-paste of one row, which is the realistic failure mode, so it is
 * the one that matters most and the one the gate checks hardest.
 *
 * WHAT IS NOT DONE HERE
 * ---------------------
 * No fabricated number is made to look measured, and no measured number is invented to
 * replace one. The dependency arithmetic below returns `null` — never `0` — for anything
 * it could not read, because on a dependency graph a fabricated `0` reads as "nothing
 * depends on this model", which is the reassuring answer and the broken answer wearing the
 * same face.
 */

import {
  SR26_AI_SCOPE_IS_INFERENCE,
  SR26_ATTACHMENT_URL,
  SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED,
  SR26_NOT_ENFORCEABLE,
  SR26_PROVENANCE_NOTE,
  SR26_SOURCE_URL,
  SR26_VERIFIED_ISSUED,
  SR26_VERIFIED_TITLE,
} from './sr26Provenance';

// ─────────────────────────── The mark ───────────────────────────

/**
 * The one literal that must reach the bytes.
 *
 * Deliberately upper-case, hyphen-separated and self-contained: it has to still mean what
 * it means when it is the only fragment of this file someone sees — pasted into a ticket,
 * shown in a one-line cell preview, or read out of a diff.
 */
export const ILLUSTRATIVE_MARK =
  'ILLUSTRATIVE - SYNTHETIC DEMONSTRATION DATA - NOT MEASURED - NOT FOR REGULATORY SUBMISSION';

/** The per-row field and CSV column that carries {@link ILLUSTRATIVE_MARK}. */
export const PROVENANCE_COLUMN = 'provenance';

/** The top-level key the envelope occupies in a JSON export. Sorts and reads first. */
export const PROVENANCE_KEY = '__provenance';

/**
 * Said in full, once, in the file. The UI says a shorter version; this is the one that has
 * to survive being read with no UI around it.
 */
export const NOT_FOR_SUBMISSION_STATEMENT =
  'This file is NOT a regulatory submission, NOT an attestation and NOT evidence of ' +
  'anything. It was produced by a demonstration environment from synthetic rows. Do not ' +
  'file it, forward it to a supervisor or auditor, or cite any figure in it.';

/**
 * The method behind every row of all five report templates, carried into the file beside
 * the counts. Named files rather than a vague "demo data" so a reader can go and check.
 */
export const REPORT_EXPORT_METHOD =
  'Rows are projected from the Govern demonstration fixture ' +
  '(components/govern/mockData.ts: MODELS, MODEL_DETAILS, FINDINGS, MODEL_DEPENDENCIES). ' +
  'No AWS API, model registry or system of record was called to produce them. Owner ' +
  'names, risk tiers, evaluation scores, SLA percentages, attestation states and ' +
  'validation dates in these rows are invented values.';

/**
 * What an export cell must say where a control is ASSERTED but never measured.
 *
 * The EU AI Act registry export carried `humanOversight: true` as an unconditional
 * literal — no fixture field behind it, no measurement, every row. On an Article 14
 * obligation that is the single most flattering value available, written into a file
 * called a "High-Risk AI System Registry". A human-oversight control that AVA does not
 * measure has to say so; `true` and `false` are both claims it has not earned.
 *
 * Deliberately a non-empty, non-numeric, non-boolean string, so no consumer can coerce it
 * to a pass, a fail or a zero.
 */
export const UNMEASURED_CELL = 'NOT MEASURED';

/** Tooltip for an individual invented field rendered on screen. */
export const INVENTED_FIELD_TITLE =
  'Invented value. No AWS API and no system of record was read to produce this owner, ' +
  'SLA or date — it exists to show the shape of the surface.';

/**
 * What the FIXTURE'S OWN edge class would have to be wired to, and the SCOPE is the fix.
 *
 * NARROWED 2026-11-12. This read `Dependency graph (CMDB / service catalog / application
 * registry)` and was attached to five places, three of which are dependency panels and two
 * of which are not: the surface-wide disclosure above the tabs, and the report-template
 * panel plus its export modal. On a report template that string says "wire a CMDB and
 * these reports become measured", which is false — a report template's missing substrate is
 * a model registry and an attestation store. Those two sites now carry
 * {@link SEEDED_SURFACE_INTEGRATION} and {@link SEEDED_REPORT_TEMPLATE_INTEGRATION}.
 *
 * It also read as though AVA could see no model dependencies at all, which it can and does:
 * the agent and knowledge-base edge classes are measured on the same tab, and the observed
 * (traffic-inferred) class is measured on the sibling Dependencies sub-tab. What no AWS API
 * returns is specifically the model to business-application edge THIS fixture renders, with
 * its invented owner and SLA percentage. That claim is unchanged and still true at length in
 * {@link DOWNSTREAM_CONSUMER_EDGE_UNREADABLE}, so the wording now says which edge class it
 * is about rather than implying the whole graph is unobtainable.
 */
export const SEEDED_DEPENDENCY_INTEGRATION =
  'Model to business-application edges (CMDB / service catalog / application registry). ' +
  'The model to AWS-resource edges are measured and are shown above this panel.';

/**
 * What the five report templates would have to read to carry one measured row.
 *
 * Every row of all five is projected from `mockData.ts` (see {@link REPORT_EXPORT_METHOD}),
 * so the honest statement names the model registry and the attestation store, not the
 * service catalog the dependency panels are missing.
 */
export const SEEDED_REPORT_TEMPLATE_INTEGRATION =
  'Model registry, attestation store and validation records (every row of all five ' +
  'templates is projected from the demonstration fixture)';

/**
 * What the FIXTURE MAJORITY of this surface stands in for, named at surface level.
 *
 * Deliberately an enumeration rather than one system: the surface-wide badge used to name a
 * single missing integration (a CMDB) as if it were the whole surface's gap, while the note
 * rendered two lines below it enumerated six different ones.
 */
/**
 * `connector health probes` REMOVED 2026-11-16, and this is the residual half of that
 * change rather than a separate one. The Integrations tab now reads
 * `GET /govern/multicloud/status`, so listing connector probes among the integrations this
 * surface still NEEDS was a stale gap claim rendered two lines above a panel that reads
 * them. Found by driving the page after the main edit, not by the gates -- which is the
 * argument for driving it: every count and identity was green while this sentence was
 * wrong, because no gate related the surface-level gap list to the measured list.
 */
export const SEEDED_SURFACE_INTEGRATION =
  'Issue tracker, collaboration store, per-model operational ' +
  'telemetry and the report substrate (each measured panel is labelled separately)';

/**
 * The headline above the tabs. NOT "this surface is a demonstration fixture" any more.
 *
 * CORRECTED 2026-11-12, and the direction of the error is worth stating because it is the
 * rarer one: the surface was UNDER-claiming. That sentence was true when written and had
 * been false since 2026-11-10, when four measured substrates landed on this surface. A
 * blanket "demonstration fixture" headline with a `MockDataBadge` beside it, over a screen
 * where a `LiveDataBadge` renders on the Comparison tab, is the honesty rule pointed
 * backwards — and the note directly below it already contradicted it by naming measured
 * panels.
 *
 * NAMES rather than COUNTS, for the reason recorded on the note below.
 */
export const MODEL_OPERATIONS_SURFACE_HEADLINE =
  'Part demonstration fixture, part measured: read each panel label';

/**
 * Every measured substrate on this surface, named. The note below must name each one.
 *
 * This exists because the note's own docblock claimed a guarantee the gate did not provide.
 * It said: "the gate asserts each named substrate actually carries a `ProvenanceBadge`
 * naming its API, so adding a fourth measured panel without naming it here fails rather
 * than silently making this stale again." That is only ONE direction. The gate checked that
 * every NAMED panel is really badged; nothing checked that every BADGED panel is named — so
 * when `LiveModelEvalLeaderboard` was mounted on the Comparison tab in the same change that
 * wrote the claim, the note stayed at "THREE panels are measured" and no test failed.
 *
 * So the names live here as a list, and the gate derives the real set two ways: the
 * `ProvenanceBadge` tags in the component, and the imported components that render a
 * liveness badge of their own. Both directions are asserted.
 */
export const MEASURED_SUBSTRATE_NAMES = [
  'dependency edges',
  'activity',
  'evaluation scores',
  'spend',
  // Added 2026-11-16. The Integrations tab stopped being fixture-backed: it reads
  // `GET /govern/multicloud/status` and renders a counted census (0 of 6 connected, 2
  // holding credentials the provider rejected). This is the FIFTH measured panel, and the
  // note below previously listed integration status among the FIXTURE-backed ones.
  'connector status',
] as const;

/** The whole-surface statement, rendered above the tabs. */
/**
 * CORRECTED TWICE. 2026-11-11: it said "the two measured panels below" when there were
 * three, because the spend panel was added later, behind a button because Cost Explorer
 * bills, and the count was not updated with it. 2026-11-12: it said THREE when there were
 * FOUR, because `LiveModelEvalLeaderboard` was mounted on the Comparison tab and is a
 * measured panel that badges itself with a `LiveDataBadge` — so the same defect recurred
 * one revision after the fix for it was written, which is why the enrolment is now an
 * accounting identity in both directions rather than a sentence.
 *
 * It NAMES them instead of counting them. A name is more use to a reader deciding which
 * numbers they may act on, and a name cannot drift from four to five in silence.
 */
/**
 * CORRECTED A THIRD TIME, 2026-11-16: it listed "integration status" among the FIXTURE
 * panels, and that is now false. The Integrations tab reads
 * `GET /govern/multicloud/status` and renders a counted census. So the phrase moved from
 * the fixture sentence to the measured list -- in the same edit as
 * `MEASURED_SUBSTRATE_NAMES`, because the identity gate compares the two.
 *
 * Note the pattern in the three corrections: two, then three, then four, then five. Every
 * one was a count or a name that stopped matching the surface. That is the argument for the
 * derived identity in `test_model_operations_live` rather than a carefully-worded sentence.
 */
export const MODEL_OPERATIONS_SURFACE_NOTE =
  'Findings, comparison scores, report rows and discussions on this ' +
  'surface are read from the Govern demonstration fixture (components/govern/mockData.ts), ' +
  'not from AWS. Owner names, SLA percentages and dates on them are invented. These panels ' +
  'are measured and are labelled separately, each naming the API it read: dependency edges ' +
  '(bedrock-agent), activity (CloudTrail and the audit feed), evaluation scores (completed ' +
  'Bedrock evaluation jobs), spend (Cost Explorer, behind a button because it bills), and ' +
  'connector status (the multi-cloud connector probe, behind a button because it ' +
  'authenticates outbound). ' +
  'Two tabs carry both kinds, so the panel label decides and not the tab. Every file ' +
  'exported from here is marked illustrative in its own bytes and in its filename.';

// ─────────────────────────── The export envelope ───────────────────────────

/** A JSON-serializable statement of what is and is not measured in one exported file. */
export interface ExportProvenance {
  /** {@link ILLUSTRATIVE_MARK} when anything in the file is synthetic; `null` otherwise. */
  mark: string | null;
  contains_illustrative_rows: boolean;
  not_for_regulatory_submission: boolean;
  measured_rows: number;
  illustrative_rows: number;
  total_rows: number;
  /** True when the file also carries aggregates derived from synthetic rows. */
  synthetic_aggregates: boolean;
  /** One sentence, numerator beside denominator, safe to read alone. */
  headline: string;
  report_name: string;
  framework: string;
  generated_date: string;
  /** Which API / fixture / predicate produced the rows. Never optional. */
  method: string;
  /** Full sentences, each independently quotable. */
  statements: string[];
}

/** True when `framework` names SR 26-2. Tolerates "SR26-2", "sr 26-2", trailing text. */
export function isSr26Framework(framework: string): boolean {
  return /\bSR\s*26-2\b/i.test(framework);
}

/**
 * The SR 26-2 statements an export must carry, taken verbatim from `sr26Provenance`.
 *
 * IMPORTED, NEVER RESTATED. A false claim about this letter ("SR 26-2 does not mention
 * AI") previously reached six rendered strings and six code comments, each written as the
 * explanation of the last fix. The instrument expressly places generative and agentic AI
 * OUTSIDE its scope, so AVA's agent framing is an extension past a CARVE-OUT and not an
 * inference from silence — a materially weaker position, and one a file put in front of a
 * regulator has to disclose. The gate asserts these are the imported constants by
 * identity, so paraphrasing any of them here turns the test red.
 */
export function sr26ExportStatements(): string[] {
  return [
    `SR 26-2 is "${SR26_VERIFIED_TITLE}", issued ${SR26_VERIFIED_ISSUED}. Cover letter: ${SR26_SOURCE_URL}. The guidance itself is the attachment: ${SR26_ATTACHMENT_URL}.`,
    SR26_PROVENANCE_NOTE,
    SR26_AI_SCOPE_IS_INFERENCE,
    SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED,
    SR26_NOT_ENFORCEABLE,
  ];
}

/**
 * Build the envelope for one exported file.
 *
 * `method` is REQUIRED and must be non-blank: this throws otherwise. That is deliberate
 * and it is the honesty contract made structural rather than left to discipline — a count
 * without its method is the defect that turned "900 objects carry PII" into a request to
 * delete evidence that did not need deleting. A new export arm cannot be added without
 * saying where its rows came from, because it will not compile past its first run.
 */
export function buildExportProvenance(args: {
  reportName: string;
  framework: string;
  generatedDate: string;
  /** Rows actually read from a system of record. */
  measuredRows: number;
  /** Rows projected from a fixture. */
  illustrativeRows: number;
  /** True when the file carries aggregate figures derived from synthetic rows. */
  syntheticAggregates?: boolean;
  method: string;
}): ExportProvenance {
  const {
    reportName,
    framework,
    generatedDate,
    measuredRows,
    illustrativeRows,
    syntheticAggregates = false,
    method,
  } = args;

  if (!method || !method.trim()) {
    throw new Error(
      'buildExportProvenance: `method` is required. A number in a downloadable file ' +
        'without the method that produced it is the defect this module exists to stop.',
    );
  }

  const totalRows = measuredRows + illustrativeRows;
  const anySynthetic = illustrativeRows > 0 || syntheticAggregates;
  const anyMeasured = measuredRows > 0;

  let headline: string;
  if (!anySynthetic && !anyMeasured) {
    headline = `EMPTY: "${reportName}" contains 0 rows.`;
  } else if (!anySynthetic) {
    headline = `MEASURED: all ${measuredRows} of ${totalRows} row(s) in "${reportName}" were read from a system of record.`;
  } else if (!anyMeasured && totalRows === 0) {
    headline =
      `NOT MEASURED: "${reportName}" contains 0 rows. Every figure in it is an aggregate ` +
      `derived from synthetic demonstration data, and none of it was measured.`;
  } else if (!anyMeasured) {
    const agg = syntheticAggregates ? ', and every aggregate figure derived from them,' : '';
    headline =
      `NOT MEASURED: all ${illustrativeRows} of ${totalRows} row(s) in "${reportName}"${agg} ` +
      `are synthetic demonstration data. This file contains no measured data.`;
  } else {
    headline =
      `MIXED: ${illustrativeRows} of ${totalRows} row(s) in "${reportName}" are synthetic ` +
      `demonstration data and ${measuredRows} were measured. Read the "${PROVENANCE_COLUMN}" ` +
      `field on every row before citing any of it.`;
  }

  const statements: string[] = [];
  if (anySynthetic) statements.push(NOT_FOR_SUBMISSION_STATEMENT);
  statements.push(`Method: ${method}`);
  if (isSr26Framework(framework)) statements.push(...sr26ExportStatements());

  return {
    mark: anySynthetic ? ILLUSTRATIVE_MARK : null,
    contains_illustrative_rows: illustrativeRows > 0,
    not_for_regulatory_submission: anySynthetic,
    measured_rows: measuredRows,
    illustrative_rows: illustrativeRows,
    total_rows: totalRows,
    synthetic_aggregates: syntheticAggregates,
    headline,
    report_name: reportName,
    framework,
    generated_date: generatedDate,
    method,
    statements,
  };
}

/** Candidate keys that hold a report payload's row array, in priority order. */
export const REPORT_ROW_KEYS = ['models', 'systems', 'modelCoverage'] as const;

/**
 * The key in a report payload holding its row array, or `null` when it has none.
 *
 * `null` is a real answer, not a miss: the quarterly MRM template carries only aggregates
 * (`kpis`, `modelsByTier`), so there are no rows to mark per-row and the envelope has to
 * carry the whole claim on its own.
 */
export function findRowArrayKey(data: Record<string, unknown>): string | null {
  for (const key of REPORT_ROW_KEYS) {
    if (Array.isArray(data[key])) return key;
  }
  return null;
}

/**
 * Every row, with {@link PROVENANCE_COLUMN} set to the mark.
 *
 * The mark OVERWRITES any value already on the row. A seeded row that arrives claiming
 * `provenance: 'measured'` must not keep that claim just because it got there first.
 * Returns shallow copies; the input is not mutated.
 */
export function markIllustrativeRows(
  rows: readonly Record<string, unknown>[],
  prov: ExportProvenance,
): Record<string, unknown>[] {
  if (prov.mark === null) return rows.map((row) => ({ ...row }));
  return rows.map((row) => ({ ...row, [PROVENANCE_COLUMN]: prov.mark }));
}

/**
 * Report rows projected onto `headers` as strings.
 *
 * `??`, NOT `||`. The previous inline version used `String(row[h] || '')`, which turned
 * `false` and `0` into an EMPTY CELL — so the EU AI Act registry export rendered
 * `documented: false` and `technicalDocumentation: false` as blanks. On an inverted field
 * a blank reads as "not applicable" or "no data" rather than "not documented", which is
 * the most flattering reading available. `false` must arrive as "false".
 *
 * Only `null` and `undefined` become empty, because those are the two values that really
 * do mean "no value here". Arrays join on "; " so a multi-value cell is not rendered as
 * `[object Object]`-adjacent noise.
 */
export function rowsToCells(
  headers: readonly string[],
  rows: readonly Record<string, unknown>[],
): string[][] {
  return rows.map((row) =>
    headers.map((h) => {
      const v = row[h];
      if (v === null || v === undefined) return '';
      if (Array.isArray(v)) return v.join('; ');
      return String(v);
    }),
  );
}

/** One CSV cell, RFC 4180 quoted. */
export function csvCell(value: string): string {
  return `"${String(value).replace(/"/g, '""')}"`;
}

/**
 * The CSV arm, with the mark on row 1 and on every data row.
 *
 * The watermark row is padded to the full column count so an Excel import does not shift
 * the header row's columns relative to it, and the mark sits in column 1 where a narrow
 * viewport still shows it. When nothing in the file is synthetic the watermark row and the
 * provenance column are both absent — a measured export must not be stamped as
 * illustrative, which would be the same defect pointed the other way.
 */
export function csvWithProvenance(
  headers: readonly string[],
  rows: readonly string[][],
  prov: ExportProvenance,
): string {
  const mark = prov.mark;
  if (mark === null) {
    return [
      headers.map(csvCell).join(','),
      ...rows.map((row) => row.map(csvCell).join(',')),
    ].join('\n');
  }

  const width = headers.length;
  const watermark = [mark, ...Array.from({ length: width }, () => '')];
  const headerRow = [...headers, PROVENANCE_COLUMN];
  const body = rows.map((row) => {
    // Pad a short row so the mark lands in the provenance column and not in a data one.
    const padded = Array.from({ length: width }, (_unused, i) => row[i] ?? '');
    return [...padded, mark];
  });

  return [watermark, headerRow, ...body].map((row) => row.map(csvCell).join(',')).join('\n');
}

/** The banner block that opens the text / PDF arm. */
export function textReportBanner(prov: ExportProvenance): string {
  const rule = '='.repeat(78);
  const lines: string[] = [rule];
  if (prov.mark !== null) {
    lines.push(prov.mark, rule);
  }
  lines.push(prov.headline, '');
  for (const statement of prov.statements) lines.push(`- ${statement}`);
  lines.push(rule);
  return lines.join('\n');
}

/**
 * The download filename, prefixed when the file is illustrative.
 *
 * The cheapest marking and the first one anyone sees: an attachment in a mail client shows
 * its name and nothing else.
 */
export function illustrativeFilename(base: string, ext: string, prov: ExportProvenance): string {
  return prov.mark === null ? `${base}.${ext}` : `ILLUSTRATIVE_${base}.${ext}`;
}

// ─────────────────────────── Dependency edges ───────────────────────────

/**
 * What is actually known about this estate's model-dependency edges.
 *
 * Every count is `number | null` and `null` means NOT MEASURED. It is never zero. On a
 * dependency graph that distinction is the whole game: "0 edges" says nothing depends on
 * this model, which is exactly what a broken read and a clean estate both look like, and
 * the reassuring one is the wrong one to guess.
 */
export interface DependencyEdgeProvenance {
  /** Agent -> model edges read. A measured `0` is possible and is NOT `null`. */
  agentModelEdges: number | null;
  /** Fleet members whose model no control-plane API returns. */
  agentModelUnreadable: number | null;
  /** Knowledge base -> embedding-model edges declared. */
  kbEmbeddingEdges: number | null;
  /** Knowledge bases iterated — the denominator for `kbEmbeddingEdges`. */
  kbTotal: number | null;
  /** Knowledge bases that declared no embedding model. */
  kbWithoutEmbeddingModel: number | null;
  /** Edges rendered from the fixture. Always known: it is an array length. */
  seededEdges: number;
  /** Sum of the measured arms, or `null` if ANY arm is unmeasured. */
  measuredTotal: number | null;
  /**
   * The agent edges BROKEN DOWN BY MODEL, which is what makes this a map and not a total.
   *
   * `null` means the read did not land or landed not-live. `[]` is a different answer and a
   * real finding: the read answered and NO fleet member declares a model, which on this
   * estate is possible (see `agentModelUnreadable`). The two must never render the same.
   */
  agentModelRows: MeasuredModelEdgeRow[] | null;
  /** The knowledge-base edges by model. Same `null` vs `[]` contract. */
  kbModelRows: MeasuredModelEdgeRow[] | null;
  /** Which API produced each arm. */
  methods: string[];
  /** Edge classes that cannot be read at all, and why. */
  unreadable: string[];
}

/**
 * One model and the declared edges counted against it.
 *
 * `modelKey` is the key AS THE READ RETURNED IT, never normalised. The two lists that use
 * this type are keyed differently on purpose; see {@link EDGE_KEY_SPACES_NOT_JOINED}.
 */
export interface MeasuredModelEdgeRow {
  modelKey: string;
  edges: number;
}

/** The AWS API behind each measured arm, carried with its number. */
export const AGENT_MODEL_EDGE_METHOD =
  'agent -> model: GET /govern/fleet/inventory (`by_model`, derived from ' +
  'bedrock-agent:GetAgent `foundationModel` on classic Bedrock agents). Fleet members ' +
  'whose model could not be read land in `model_not_determined` and are reported ' +
  'separately, never folded into the edge count.';

export const KB_EMBEDDING_EDGE_METHOD =
  'knowledge base -> embedding model: GET /govern/knowledge-bases ' +
  '(`embedding_model_arn` from bedrock-agent:ListKnowledgeBases / GetKnowledgeBase). ' +
  'The denominator is the knowledge bases actually returned and iterated, not a ' +
  'separately reported total.';

/**
 * Why there is no AgentCore runtime -> model edge, stated so its absence is not read as a
 * zero.
 *
 * Deliberately carries no count. "0 of 31 runtimes declare a model" was measured on
 * 2026-11-02 and 31 is a snapshot that will rot; the structural fact — the model lives in
 * the container image and no control-plane API returns it — will not.
 */
export const AGENTCORE_MODEL_EDGE_UNREADABLE =
  'AgentCore runtime -> model: NOT READABLE. A runtime does not declare its model in any ' +
  'control-plane field or environment variable — it lives in the container image — so ' +
  'GetAgentRuntime cannot produce this edge. These edges are ABSENT here, not zero, and ' +
  'none is invented to fill the gap.';

/**
 * The agent list's key space, stated because it is NOT canonicalised.
 *
 * Read from `backend/src/services/govern_fleet_service.py:1563-1573` on 2026-11-12:
 * `by_model` counts `agent["model"]` verbatim, and `canonical_model_id` appears nowhere in
 * that file. So two agents configured with different spellings of one model produce two
 * rows, and a row key is not comparable to a canonical id.
 */
export const AGENT_MODEL_KEY_SPACE =
  'Keyed on the model string the agent configuration carries, exactly as the fleet read ' +
  'returned it. It is not normalised, so one model can appear under two spellings.';

/**
 * The knowledge-base list's key space, which is a DIFFERENT one.
 *
 * Read from `backend/src/services/govern_knowledge_bases_service.py:158` and `:228` on
 * 2026-11-12: the field is named `embedding_model_arn` but holds
 * `canonical_model_id(embeddingModelArn)`, not an ARN. Worth stating, because a reader who
 * trusts the field name will expect an ARN and conclude the read is broken.
 */
export const KB_MODEL_KEY_SPACE =
  'Keyed on the canonical model id the backend derives from the embedding model, with its ' +
  'version suffix kept. A different key space from the agent list beside it.';

/**
 * Why the two lists are shown side by side instead of merged into one per-model row.
 *
 * This is the same refusal the comparison tab makes about the evaluation leaderboard: two
 * populations keyed on different things cannot be joined without inventing the join, and a
 * wrong join puts one model's count against another model's label under a measured label.
 */
export const EDGE_KEY_SPACES_NOT_JOINED =
  'These two lists are not merged into one row per model. They are keyed differently, and ' +
  'nothing read here proves two spellings name the same model, so a merge would attribute ' +
  'one model edges that belong to another.';

/**
 * Every edge counted on this surface is DECLARED. The observed class is absent, not zero.
 *
 * Both reads behind the map return CONFIGURATION: a field naming a model. Neither reads an
 * invocation log, so a model that is called but configured nowhere contributes no edge
 * here. That is the distinction the dependency response carries per edge, and flattening it
 * would let a configuration count be read as a traffic count.
 *
 * The observed half is measured on the Dependencies sub-tab beside this one, which is
 * deliberately not reached from here: that read was measured at 13.8s warm and 213s cold,
 * the most expensive in the module, and it was moved off every arrival path for that reason.
 */
export const DECLARED_ONLY_EDGE_NOTE =
  'Every edge counted here is declared in configuration. No invocation log is read on this ' +
  'screen, so an edge that exists only in real traffic is absent from these counts rather ' +
  'than zero. Those are measured on the Dependencies sub-tab beside Operations, which is a ' +
  'much slower read and is why it is not issued here.';

export const DOWNSTREAM_CONSUMER_EDGE_UNREADABLE =
  'model -> downstream application / dashboard / database: NOT READABLE. No AWS API ' +
  'relates a model to the business application that consumes it; that edge lives in a ' +
  'CMDB or service catalog AVA is not connected to. The 16 edges of this shape on this ' +
  'surface are fixture rows, and their owners and SLA percentages are invented.';

export function summariseDependencyEdges(args: {
  fleetInventory: {
    by_model: readonly { key: string; count: number }[];
    model_not_determined: number;
    live: boolean;
  } | null;
  knowledgeBases: {
    knowledge_bases: readonly { embedding_model_arn?: string | null }[];
    live: boolean;
  } | null;
  seededEdges: number;
}): DependencyEdgeProvenance {
  const { fleetInventory, knowledgeBases, seededEdges } = args;

  // A read that did not land, or landed not-live, yields null on BOTH of its counts.
  // Note the second disjunct: a payload can carry rows AND `live: false` (a cached or
  // fallback shape), and trusting the rows because they are present is how a fallback
  // becomes a measurement.
  const fleetMeasured = fleetInventory !== null && fleetInventory.live;
  const agentModelEdges = fleetMeasured
    ? fleetInventory.by_model.reduce((sum, row) => sum + row.count, 0)
    : null;
  const agentModelUnreadable = fleetMeasured ? fleetInventory.model_not_determined : null;

  // The SAME payload the total above is summed from, kept per model instead of collapsed.
  // Zero additional reads: the breakdown was always on the wire and was being thrown away.
  const agentModelRows = fleetMeasured
    ? fleetInventory.by_model
        .map((row) => ({ modelKey: row.key, edges: row.count }))
        .sort((a, b) => b.edges - a.edges || a.modelKey.localeCompare(b.modelKey))
    : null;

  const kbMeasured = knowledgeBases !== null && knowledgeBases.live;
  const kbRows = kbMeasured ? knowledgeBases.knowledge_bases : null;
  const kbTotal = kbRows === null ? null : kbRows.length;
  const declaredEmbeddingModels =
    kbRows === null
      ? null
      : kbRows
          .map((kb) => kb.embedding_model_arn)
          .filter((m): m is string => typeof m === 'string' && m.trim() !== '');
  const kbEmbeddingEdges =
    declaredEmbeddingModels === null ? null : declaredEmbeddingModels.length;
  const kbWithoutEmbeddingModel =
    kbTotal === null || kbEmbeddingEdges === null ? null : kbTotal - kbEmbeddingEdges;

  // Grouped from the rows this read already returned, not from the response's own
  // `by_embedding_model` map: that map EXCLUDES knowledge bases whose GetKnowledgeBase was
  // refused, and the rows are what `kbEmbeddingEdges` beside it is counted from. Two
  // numbers on one card must come from one population or they will disagree by a denial.
  const kbModelRows =
    declaredEmbeddingModels === null
      ? null
      : [...declaredEmbeddingModels.reduce((acc, model) => {
          acc.set(model, (acc.get(model) ?? 0) + 1);
          return acc;
        }, new Map<string, number>())]
          .map(([modelKey, edges]) => ({ modelKey, edges }))
          .sort((a, b) => b.edges - a.edges || a.modelKey.localeCompare(b.modelKey));

  // A total over a partially-read estate is an undercount wearing a total's clothes.
  const measuredTotal =
    agentModelEdges === null || kbEmbeddingEdges === null ? null : agentModelEdges + kbEmbeddingEdges;

  const methods: string[] = [];
  if (fleetMeasured) methods.push(AGENT_MODEL_EDGE_METHOD);
  if (kbMeasured) methods.push(KB_EMBEDDING_EDGE_METHOD);

  return {
    agentModelEdges,
    agentModelUnreadable,
    kbEmbeddingEdges,
    kbTotal,
    kbWithoutEmbeddingModel,
    seededEdges,
    measuredTotal,
    agentModelRows,
    kbModelRows,
    methods,
    unreadable: [AGENTCORE_MODEL_EDGE_UNREADABLE, DOWNSTREAM_CONSUMER_EDGE_UNREADABLE],
  };
}

/**
 * A measured count for display, with its denominator.
 *
 * `null` renders as "not measured". A measured `0` renders as "0" — the test that
 * separates them is `=== null`, NOT falsiness, because `!0` is true and the whole point of
 * this helper is that those two states must never print the same thing.
 */
export function formatMeasuredEdgeCount(
  value: number | null,
  denominator?: number | null,
): string {
  if (value === null) return 'not measured';
  if (denominator === null || denominator === undefined) return String(value);
  return `${value} of ${denominator}`;
}
