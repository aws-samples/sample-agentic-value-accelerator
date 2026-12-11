/**
 * LatentInvokeCapabilityPanel — which principals HOLD `bedrock:InvokeModel` and have not
 * exercised it inside a stated window.
 *
 * Reads `GET /api/v1/govern/latent-capability/invoke-model`. Every sentence, tone and
 * figure comes from `latentCapabilityDerive.ts`, where each is assertable over a value;
 * this file decides nothing and renders zero paragraph tags.
 *
 * ## WHY THIS SITS BESIDE THE DENY PLAN AND IS NOT PART OF IT
 *
 * The deny plan's affected-principal list is a UNION of an invocation read and a fleet
 * read, and it is a FLOOR — the real affected set is at least that big. This panel
 * SUBTRACTS the same kind of reads and is a CEILING. Two principal counts about IAM,
 * erring in opposite directions, so they are rendered as two surfaces with their bounds
 * attached rather than as two numbers on one card.
 *
 * ## FOUR DELIBERATE PROPERTIES
 *
 *   1. NO FETCH ON MOUNT. The read pays a PAGINATED `iam:GetAccountAuthorizationDetails`
 *      plus a Logs Insights query that bills per GB scanned. A panel that fetched on
 *      arrival would bill a query every time somebody opened the Enforce section — the
 *      same reasoning the deny plan beside it records, for the same section.
 *   2. THE WINDOW SELECTOR DOES NOT REFETCH. Changing it marks the answer on screen as
 *      built for a DIFFERENT window and leaves it there. Every rendered figure reads the
 *      window the BACKEND applied (`result.window.hours`), never the local selection, so
 *      the control and the figures can never disagree silently.
 *   3. NO ACT. There is no revoke button and no apply arm, and the absence is a decision:
 *      the evidence is a ceiling, so "revoke everything on this list" would break a
 *      working agent that last invoked the day before the window opened. The act this
 *      surface supports is a human review.
 *   4. NO TABLE WITHOUT A LIVE READ. `mayRenderRows` gates the row list on `live`, on the
 *      bound being a recognised ceiling, AND on the count being non-null. Belt and braces,
 *      because this is the one surface where a table of role names produced from a FAILED
 *      read would be a fabricated security finding rather than a cosmetic bug.
 *
 * Mounted by `ModelManagement.tsx` in the Enforce section, under the deny plan.
 * Gated by src/tests/test_latent_capability_derive.test.ts (values + this file's source).
 */

import { useCallback, useMemo, useState } from 'react';

import {
  governLatentCapabilityApi,
  type AwsLatentCapabilityResponse,
  type AwsLatentPrincipal,
} from '../../../api/client';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { Icon, type IconName } from '../icons';
import {
  NOT_MEASURED,
  TONE_CLASS,
  WINDOW_HINT,
  WINDOW_OPTIONS,
  boundClaim,
  counts,
  limits,
  mayRenderRows,
  rowGroups,
  verdictClaim,
  windowClaim,
} from './latentCapabilityDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm';
const CHIP = 'inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border';

/** Typed with `IconName` so a misspelt icon fails the typecheck rather than rendering blank. */
const FIGURE_ICON: Record<string, IconName> = {
  latent: 'key',
  permitted: 'finger-print',
  exercised: 'bolt',
  rolesRead: 'user-group',
  callers: 'signal',
};

/**
 * Local, not imported. The shared `what=` helper lives in `ModelLifecycle.tsx` and both its
 * signature and its tag COUNT are pinned by that file's own gates, so importing or editing
 * it to suit this panel would break a test that is not about this panel.
 */
function NotRead({ what, loading }: { what: string; loading?: boolean }) {
  return (
    <div className="text-sm text-slate-500">
      {loading
        ? `${what}: still being read. No verdict yet, so nothing is claimed either way.`
        : `${what} was not measured. That is not a finding of zero — nothing is claimed either way.`}
    </div>
  );
}

function Figure({ k, label, value, hint }: { k: string; label: string; value: string; hint: string }) {
  const measured = value !== NOT_MEASURED;
  return (
    <div className="rounded-lg border border-slate-200/70 bg-white/70 px-3 py-2 min-w-[8.5rem]">
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-slate-500">
        <Icon name={FIGURE_ICON[k] ?? 'information-circle'} className="w-3.5 h-3.5" />
        {label}
      </div>
      <div
        className={`text-lg font-semibold cursor-help ${measured ? 'text-slate-900' : 'text-slate-400 text-sm font-normal'}`}
        title={hint}
      >
        {value}
      </div>
    </div>
  );
}

function PrincipalRow({ p }: { p: AwsLatentPrincipal }) {
  return (
    <div className="border-t border-slate-100 py-2 flex items-start justify-between gap-3 flex-wrap">
      <div className="min-w-0">
        <div className="text-xs font-medium text-slate-800 font-mono break-all">{p.role_name}</div>
        <div className="text-[11px] text-slate-500 mt-0.5">{p.inference_note}</div>
        {p.never_deny_reason ? (
          <div className="text-[11px] text-amber-800 mt-1 flex items-start gap-1">
            <Icon name="shield-exclamation" className="w-3.5 h-3.5 shrink-0 mt-px" />
            <span>{p.never_deny_reason}</span>
          </div>
        ) : null}
      </div>
      <div className="flex items-center gap-1 flex-wrap shrink-0">
        <span className={`${CHIP} ${TONE_CLASS.unknown}`} title={WINDOW_HINT}>
          <Icon name="clock" className="w-3 h-3" />
          {p.absent_from_window_hours}h
        </span>
        {p.grant_sources.length ? (
          p.grant_sources.map(s => (
            <span
              key={s}
              className={`${CHIP} ${TONE_CLASS.unknown} font-mono`}
              title="The policy whose Allow covers bedrock:InvokeModel. A name, never an ARN — a customer-managed policy ARN embeds the account id."
            >
              {s}
            </span>
          ))
        ) : (
          <span className={`${CHIP} ${TONE_CLASS.unknown}`}>grant source {NOT_MEASURED}</span>
        )}
      </div>
    </div>
  );
}

export default function LatentInvokeCapabilityPanel() {
  const [selected, setSelected] = useState<number>(168);
  const [result, setResult] = useState<AwsLatentCapabilityResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback((hours: number) => {
    setLoading(true);
    setError(null);
    governLatentCapabilityApi
      .invokeModel(hours)
      .then(setResult)
      .catch(e => setError(e instanceof Error ? e.message : 'The latent-capability read did not answer'))
      .finally(() => setLoading(false));
  }, []);

  /** The answer on screen covers whichever window the BACKEND applied, not this select. */
  const stale = !!result && result.window.hours !== selected;

  const derived = useMemo(() => {
    if (!result) return null;
    return {
      bound: boundClaim(result),
      verdict: verdictClaim(result),
      figures: counts(result),
      window: windowClaim(result),
      rows: rowGroups(result),
      notes: limits(result),
      showRows: mayRenderRows(result),
    };
  }, [result]);

  return (
    <div className={CARD}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
            <Icon name="key" className="w-4 h-4 text-slate-500" />
            Invoke grants nobody used
          </h4>
          <span
            className="text-xs text-slate-500 cursor-help"
            title="The permitted set minus the used set. Every other surface here reads who DID invoke; this one reads who COULD and did not. It pays a paginated IAM authorization-details read plus a Logs Insights query that bills per GB scanned, so it runs when you ask rather than on arrival."
          >
            Which principals hold bedrock:InvokeModel and did not exercise it
          </span>
        </div>
        {loading ? (
          <PendingDataBadge api="govern/latent-capability/invoke-model" />
        ) : result ? (
          <LiveDataBadge live={result.live} source={result.source} detail={result.note ?? result.source} />
        ) : null}
      </div>

      <div className="mt-3 flex items-end gap-2 flex-wrap">
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wide font-medium text-slate-500">
            Window &quot;unused&quot; is measured against
          </span>
          <select
            value={selected}
            onChange={e => setSelected(Number(e.target.value))}
            className="text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white text-slate-800 min-w-[14rem]"
            title={WINDOW_HINT}
          >
            {WINDOW_OPTIONS.map(o => (
              <option key={o.hours} value={o.hours} title={WINDOW_HINT}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={() => run(selected)}
          disabled={loading}
          className="text-xs px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 disabled:opacity-50"
          title="Reads IAM and the invocation log, then subtracts. Writes nothing: there is no revoke control on this surface, deliberately, because the result is a ceiling."
        >
          {loading ? 'Reading IAM and the invocation log…' : result ? 'Read again' : 'Find unused invoke grants'}
        </button>
        {stale ? (
          <span className={`${CHIP} ${TONE_CLASS.warn}`}>
            <Icon name="exclamation-triangle" className="w-3 h-3" />
            Showing the {result?.window.hours}h answer · read again for {selected}h
          </span>
        ) : null}
      </div>

      {error ? (
        <div className="mt-3 text-xs text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2 flex items-start gap-1.5">
          <Icon name="exclamation-circle" className="w-4 h-4 shrink-0" />
          <span>
            {error}. Nothing is claimed about unused grants — a failed read is not an empty
            result, and treating it as one would publish every permitted role as unused.
          </span>
        </div>
      ) : null}

      {!result ? (
        <div className="mt-3">
          <NotRead what="The unused-invoke-grant set" loading={loading} />
        </div>
      ) : null}

      {result && derived ? (
        <div className="mt-4 space-y-3">
          {/* THE BOUND BEFORE THE NUMBER, in reading order, so nobody reaches the count
              without having passed what kind of number it is. */}
          <div className={`text-xs rounded-lg border px-3 py-2 ${TONE_CLASS[derived.bound.tone]}`}>
            <span className="font-semibold uppercase tracking-wide text-[10px] mr-1.5">
              {derived.bound.kind}
            </span>
            {derived.bound.headline}
          </div>

          <div className={`text-xs rounded-lg border px-3 py-2 ${TONE_CLASS[derived.verdict.tone]}`}>
            <span className="font-semibold">{derived.verdict.label}.</span>{' '}
            <span>{derived.verdict.reason}</span>
          </div>

          {/* The window, which has to travel with every figure below it. */}
          <div className={`text-xs rounded-lg border px-3 py-2 ${TONE_CLASS[derived.window.tone]}`}>
            <span className="inline-flex items-center gap-1 font-semibold mr-1.5">
              <Icon name="clock" className="w-3.5 h-3.5" />
              {derived.window.label}
            </span>
            <span>{derived.window.note}</span>
            <span className="block mt-1 text-[11px] opacity-80">
              Invocation records exist from: {derived.window.dataStart}
            </span>
          </div>

          <div className="flex flex-wrap gap-2">
            <Figure
              k="latent"
              label="Unused grants"
              value={derived.figures.latent}
              hint="Roles holding an Allow that covers bedrock:InvokeModel with no invocation by them in the window. A ceiling on latent capability."
            />
            <Figure
              k="permitted"
              label="Hold the grant"
              value={derived.figures.permitted}
              hint="Roles positively decided to hold an unconditional Allow covering the action. Conditional and boundary-constrained roles are counted separately as undecided."
            />
            <Figure
              k="exercised"
              label="Used it"
              value={derived.figures.exercised}
              hint="Permitted roles seen invoking inside the window. The intersection of the two halves."
            />
            <Figure
              k="rolesRead"
              label="Roles read"
              value={derived.figures.rolesRead}
              hint="The denominator: roles the IAM authorization-details read enumerated."
            />
            <Figure
              k="callers"
              label="Invoked in window"
              value={derived.figures.callers}
              hint="Distinct roles seen invoking, including ones outside the permitted set."
            />
          </div>

          {derived.figures.reconciles === false ? (
            <div className={`text-xs rounded-lg border px-3 py-2 ${TONE_CLASS.bad}`}>
              <span className="font-semibold">These three figures do not reconcile.</span>{' '}
              <span>
                Roles holding the grant minus roles that used it should equal the unused
                count. It does not, so the figures describe different populations and none of
                them should be quoted.
              </span>
            </div>
          ) : null}

          {result.invoking_roles_not_permitted.length ? (
            <div className={`text-xs rounded-lg border px-3 py-2 ${TONE_CLASS.warn}`}>
              <span className="font-semibold">
                {result.invoking_roles_not_permitted.length} role(s) invoked that the IAM read
                did not find holding the grant.
              </span>{' '}
              <span>
                The containment question read the other way round: something grants them and
                this read did not find what, so the permitted half is incomplete.
              </span>
              <span className="block mt-1 font-mono text-[11px] break-all">
                {result.invoking_roles_not_permitted.join(', ')}
              </span>
            </div>
          ) : null}

          {derived.showRows ? (
            <div>
              <div className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
                <Icon name="finger-print" className="w-3.5 h-3.5 text-slate-500" />
                Review queue · {derived.rows.reviewable.length} role(s)
              </div>
              {derived.rows.reviewable.length ? (
                derived.rows.reviewable.map(p => <PrincipalRow key={p.role_name} p={p} />)
              ) : (
                <div className="text-xs text-slate-500 mt-1">
                  No reviewable role holds an unexercised grant over this window. Because the
                  set is a ceiling, an empty one is proof rather than an absence of evidence.
                </div>
              )}

              {derived.rows.neverRevoke.length ? (
                <div className="mt-3">
                  <div className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
                    <Icon name="shield-exclamation" className="w-3.5 h-3.5 text-amber-600" />
                    Set aside, not filtered · {derived.rows.neverRevoke.length} role(s) whose
                    grant must not be revoked
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    AVA&apos;s own and eval-bearing roles are expected to hold this grant and may
                    legitimately idle. They are shown rather than dropped, because a list that
                    quietly excludes members looks smaller than the discovery was.
                  </div>
                  {derived.rows.neverRevoke.map(p => <PrincipalRow key={p.role_name} p={p} />)}
                </div>
              ) : null}
            </div>
          ) : (
            <NotRead what="The role list" loading={loading} />
          )}

          {result.undecided_principals.length ? (
            <div className={`text-xs rounded-lg border px-3 py-2 ${TONE_CLASS.unknown}`}>
              <span className="font-semibold">
                {result.undecided_principals.length} role(s) could not be decided.
              </span>{' '}
              <span>
                Each could hold the grant, so the unused set could be larger. Reported rather
                than dropped.
              </span>
              <span className="block mt-1 font-mono text-[11px] break-all">
                {result.undecided_principals.map(u => u.role_name).join(', ')}
              </span>
            </div>
          ) : null}

          <div>
            <div className="text-[10px] uppercase tracking-wide font-medium text-slate-500">
              What bounds this answer
            </div>
            <ul className="mt-1 space-y-1">
              {derived.notes.map(n => (
                <li key={n} className="text-[11px] text-slate-600 flex items-start gap-1.5">
                  <Icon name="information-circle" className="w-3.5 h-3.5 shrink-0 mt-px text-slate-400" />
                  <span>{n}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="text-[11px] text-slate-500 border-t border-slate-100 pt-2">
            <span className="font-medium text-slate-600">Method: </span>
            {result.method}
          </div>
        </div>
      ) : null}
    </div>
  );
}
