import { useEffect, useMemo, useState } from 'react';
import { prioritizationApi } from '../../api/client';
import type { DeclarationVocabulary } from '../../api/client';

/**
 * The four governance DECLARATIONS four approval gates read.
 *
 * WHY THIS IS A SEPARATE SECTION AND NOT FOUR MORE FIELDS IN THE GRID
 * -------------------------------------------------------------------
 * Every other field on this form has a required value with a real default - an AI type, a
 * complexity, a status. These four are DECLARATIONS: each one is genuinely absent until
 * somebody states it, each one is read by a named approval-gate requirement
 * (REQ-03 model, REQ-04 deployment regions, REQ-06 data classifications,
 * REQ-08 regulatory frameworks), and leaving one blank is a legitimate and common state
 * rather than an incomplete form. Mixing them into the grid would have made four "nothing
 * selected" selects look like four fields the operator forgot.
 *
 * THE DISTINCTION THIS WHOLE SECTION EXISTS TO PRESERVE
 * ----------------------------------------------------
 * Nothing selected is NOT the same claim as "none apply", and the UI must never let one
 * read as the other:
 *
 *   nothing selected   -> NOT DECLARED. Sent as `undefined` (omitted from the payload).
 *                         Rendered as "Not declared".
 *   "None apply"       -> ASSESSED, and none apply. Sent as `['none-apply']`.
 *                         A decision somebody made.
 *
 * An empty array is never sent for either. That matters beyond tidiness: a fair-lending
 * applicability test that reads an absent framework mapping as an absent obligation passes
 * every use case nobody has assessed, which is the defect recorded against this exact
 * field in the gate table.
 *
 * THE VOCABULARY IS FETCHED, NOT HARD-CODED HERE
 * ----------------------------------------------
 * `GET /api/v1/prioritization/declaration-vocabulary` serves the same dicts the server
 * validates against. A hand-kept copy in this file would fail silently in both directions -
 * a term in the picker the server refuses is a 422 an operator cannot act on, and a term
 * the server accepts but the picker omits is a declaration nobody can make. When the fetch
 * fails the pickers are DISABLED with the reason shown, and the record's existing
 * declarations are left exactly as they are; they are never cleared and no fallback list is
 * invented.
 */

export interface DeclarationState {
  selectedModelId: string;
  deploymentRegionsRaw: string;
  dataClassifications: string[];
  regulatoryFrameworks: string[];
}

export const EMPTY_DECLARATIONS: DeclarationState = {
  selectedModelId: '',
  deploymentRegionsRaw: '',
  dataClassifications: [],
  regulatoryFrameworks: [],
};

/**
 * Turn a stored record's declarations into form state.
 *
 * `?? []` / `?? ''` on the way IN is safe and is not the same as defaulting on the way OUT:
 * the empty form state is what `toPayload` maps back to `undefined`, so a round trip
 * through the form cannot turn "not declared" into "none apply" or the reverse.
 */
export function declarationsFromRecord(record?: {
  selected_model_id?: string | null;
  deployment_regions?: string[] | null;
  data_classifications?: string[] | null;
  regulatory_frameworks?: string[] | null;
} | null): DeclarationState {
  return {
    selectedModelId: record?.selected_model_id ?? '',
    deploymentRegionsRaw: (record?.deployment_regions ?? []).join(', '),
    dataClassifications: record?.data_classifications ?? [],
    regulatoryFrameworks: record?.regulatory_frameworks ?? [],
  };
}

/** Split a free-text region list on commas, whitespace and newlines. */
export function parseRegions(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * The payload fragment for the four fields.
 *
 * EVERY EMPTY VALUE BECOMES `undefined`, NEVER `''` AND NEVER `[]`. The server coerces a
 * blank to null anyway, but omitting it keeps the request body an honest statement of what
 * the form collected - and it means a reader of the network tab can tell an undeclared
 * field from a cleared one, which is the distinction a `[]` destroys.
 */
export function toPayload(state: DeclarationState): {
  selected_model_id?: string;
  deployment_regions?: string[];
  data_classifications?: string[];
  regulatory_frameworks?: string[];
} {
  const model = state.selectedModelId.trim();
  const regions = parseRegions(state.deploymentRegionsRaw);
  const out: {
    selected_model_id?: string;
    deployment_regions?: string[];
    data_classifications?: string[];
    regulatory_frameworks?: string[];
  } = {};
  if (model) out.selected_model_id = model;
  if (regions.length) out.deployment_regions = regions;
  if (state.dataClassifications.length) out.data_classifications = state.dataClassifications;
  if (state.regulatoryFrameworks.length) out.regulatory_frameworks = state.regulatoryFrameworks;
  return out;
}

/**
 * Toggle a term, enforcing that the "none apply" term is EXCLUSIVE.
 *
 * Mirrored from the server's own refusal (`['none-apply', 'ecoa']` raises there), so the
 * operator meets the rule as a selection behaviour rather than as a 422. Both directions
 * are handled: picking "none apply" clears the rest, and picking anything else clears
 * "none apply".
 */
export function toggleTerm(current: string[], term: string, noneTerm: string): string[] {
  if (current.includes(term)) return current.filter((t) => t !== term);
  if (term === noneTerm) return [noneTerm];
  return [...current.filter((t) => t !== noneTerm), term];
}

interface Props {
  state: DeclarationState;
  setState: (next: DeclarationState) => void;
}

const SECTION_CLS =
  'rounded-2xl border border-slate-200/60 bg-white/80 backdrop-blur-sm shadow-sm p-5 space-y-4';
const INPUT_CLS =
  'w-full px-3 py-2 text-sm rounded-lg border border-slate-200 bg-white focus:border-blue-400 focus:ring-2 focus:ring-blue-100 outline-none transition';
const NOT_DECLARED_CLS = 'text-[11px] font-semibold text-amber-700';

function NotDeclared({ what }: { what: string }) {
  return (
    <span className={NOT_DECLARED_CLS}>
      Not declared — {what} is absent, which is not the same as declaring that none apply.
    </span>
  );
}

function TermChip({
  id,
  label,
  selected,
  disabled,
  title,
  muted,
  onClick,
}: {
  id: string;
  label: string;
  selected: boolean;
  disabled: boolean;
  title: string;
  muted: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      key={id}
      title={title}
      disabled={disabled}
      aria-pressed={selected}
      onClick={onClick}
      className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-all disabled:opacity-50 disabled:cursor-not-allowed ${
        selected
          ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
          : muted
            ? 'bg-slate-50 text-slate-500 border-dashed border-slate-300 hover:border-indigo-300'
            : 'bg-white text-slate-600 border-slate-200 hover:border-indigo-300 hover:text-indigo-700'
      }`}
    >
      {label}
    </button>
  );
}

export default function GovernanceDeclarations({ state, setState }: Props) {
  const [vocab, setVocab] = useState<DeclarationVocabulary | null>(null);
  const [vocabError, setVocabError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    prioritizationApi
      .declarationVocabulary()
      .then((v) => {
        if (!cancelled) {
          setVocab(v);
          setVocabError(null);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setVocab(null);
          setVocabError(
            e instanceof Error ? e.message : 'the vocabulary request did not answer'
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const noneTerm = vocab?.declared_none_term ?? 'none-apply';
  const regions = useMemo(
    () => parseRegions(state.deploymentRegionsRaw),
    [state.deploymentRegionsRaw]
  );
  const regionRe = useMemo(
    () => (vocab ? new RegExp(vocab.aws_region_pattern) : null),
    [vocab]
  );
  // Pre-validation only. The server validates regardless, and a region it rejects is
  // reported here as "the server will refuse this" rather than being silently dropped -
  // dropping it would save a shorter declaration than the operator made.
  const badRegions = regionRe ? regions.filter((r) => !regionRe.test(r)) : [];
  const modelRe = useMemo(
    () => (vocab ? new RegExp(vocab.selected_model_pattern) : null),
    [vocab]
  );
  const model = state.selectedModelId.trim();
  const modelLooksWrong = Boolean(
    model && (/\barn:/i.test(model) || (modelRe && !modelRe.test(model.toLowerCase())))
  );

  return (
    <div className={SECTION_CLS}>
      <div>
        <h4 className="text-sm font-semibold text-slate-800">Governance declarations</h4>
        <p className="text-xs text-slate-500 mt-0.5">
          Four facts the approval gates read. Each one is <strong>absent</strong> until you
          state it, and leaving one blank is a valid answer — it reports as not declared
          rather than as a pass.
        </p>
      </div>

      {vocabError && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
          The declaration vocabulary could not be read ({vocabError}), so the two pickers
          below are disabled. Any declarations already on this record are left untouched and
          will be saved unchanged — no fallback list is substituted, because a picker that
          disagreed with the server would offer terms the save then refuses.
        </div>
      )}

      {/* REQ-03 — selected model */}
      <label className="block">
        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1 block">
          Selected model <span className="text-slate-400 normal-case">(REQ-03)</span>
        </span>
        <input
          className={INPUT_CLS}
          value={state.selectedModelId}
          onChange={(e) => setState({ ...state, selectedModelId: e.target.value })}
          placeholder="e.g. anthropic.claude-sonnet-4-5-20250929-v1:0"
        />
        <span className="mt-1 block text-[11px] text-slate-500">
          A Bedrock model id, a cross-region id, a LiteLLM provider-qualified id, or an
          application inference profile id. Not an ARN — an inference-profile ARN carries an
          AWS account id. This is a different fact from <em>AI type</em>, which is a
          category, not a model choice.
        </span>
        {modelLooksWrong && (
          <span className="mt-1 block text-[11px] font-semibold text-red-600">
            The server will refuse this value: an ARN, or a shape outside{' '}
            {vocab?.selected_model_pattern ?? 'the accepted model-id pattern'}.
          </span>
        )}
        {!model && <NotDeclared what="the model" />}
      </label>

      {/* REQ-04 — deployment regions */}
      <label className="block">
        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1 block">
          Deployment regions <span className="text-slate-400 normal-case">(REQ-04)</span>
        </span>
        <input
          className={INPUT_CLS}
          value={state.deploymentRegionsRaw}
          onChange={(e) => setState({ ...state, deploymentRegionsRaw: e.target.value })}
          placeholder="us-east-1, eu-west-1"
        />
        <span className="mt-1 block text-[11px] text-slate-500">
          AWS region codes this use case is approved to run in, comma or space separated.
          Abbreviations are refused rather than expanded. A different fact from{' '}
          <em>deployment environment</em> (prod / pilot / dev), which is the tier and not
          the place.
        </span>
        {regions.length > 0 && (
          <span className="mt-1 flex flex-wrap gap-1.5">
            {Array.from(new Set(regions))
              .sort()
              .map((r) => (
                <span
                  key={r}
                  className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                    badRegions.includes(r)
                      ? 'bg-red-50 text-red-700 border-red-200'
                      : 'bg-slate-50 text-slate-700 border-slate-200'
                  }`}
                >
                  {r}
                </span>
              ))}
          </span>
        )}
        {badRegions.length > 0 && (
          <span className="mt-1 block text-[11px] font-semibold text-red-600">
            The server will refuse {badRegions.join(', ')}: a region code must match{' '}
            {vocab?.aws_region_pattern}.
          </span>
        )}
        {regions.length === 0 && <NotDeclared what="the deployment regions" />}
      </label>

      {/* REQ-06 — data classifications */}
      <div>
        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1 block">
          Data classifications <span className="text-slate-400 normal-case">(REQ-06)</span>
        </span>
        <p className="text-[11px] text-slate-500 mb-2">
          What this use case was declared to handle. A declaration about the use case, not a
          guardrail&apos;s filter list — a guardrail says what is redacted, which is a
          different question.
        </p>
        <div className="flex flex-wrap gap-1.5">
          {(vocab?.data_classifications ?? []).map((opt) => (
            <TermChip
              key={opt.id}
              id={opt.id}
              label={opt.label}
              selected={state.dataClassifications.includes(opt.id)}
              disabled={!vocab}
              muted={opt.id === noneTerm}
              title={`${opt.scheme} — ${opt.anchor}`}
              onClick={() =>
                setState({
                  ...state,
                  dataClassifications: toggleTerm(
                    state.dataClassifications,
                    opt.id,
                    noneTerm
                  ),
                })
              }
            />
          ))}
        </div>
        {state.dataClassifications.length === 0 && (
          <span className="mt-1.5 block">
            <NotDeclared what="the data classifications" />
          </span>
        )}
      </div>

      {/* REQ-08 — regulatory frameworks */}
      <div>
        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1 block">
          Regulatory frameworks{' '}
          <span className="text-slate-400 normal-case">(REQ-08)</span>
        </span>
        <p className="text-[11px] text-slate-500 mb-2">
          The frameworks this use case is in scope of.
          {vocab
            ? ` ${vocab.catalog_framework_count} of these are backed by the compliance
               control catalog; the rest are dashed, meaning AVA holds no controls for them
               yet, so declaring one creates an obligation it cannot evidence.`
            : ''}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {(vocab?.regulatory_frameworks ?? []).map((opt) => (
            <TermChip
              key={opt.id}
              id={opt.id}
              label={opt.label}
              selected={state.regulatoryFrameworks.includes(opt.id)}
              disabled={!vocab}
              muted={!opt.catalog_framework}
              title={
                opt.catalog_framework
                  ? `Catalog framework ${opt.catalog_framework} — controls exist for this`
                  : 'The compliance control catalog holds NO controls for this framework'
              }
              onClick={() =>
                setState({
                  ...state,
                  regulatoryFrameworks: toggleTerm(
                    state.regulatoryFrameworks,
                    opt.id,
                    noneTerm
                  ),
                })
              }
            />
          ))}
        </div>
        {state.regulatoryFrameworks.length === 0 && (
          <span className="mt-1.5 block">
            <NotDeclared what="the regulatory frameworks" />
          </span>
        )}
      </div>
    </div>
  );
}
