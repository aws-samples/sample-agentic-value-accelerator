/**
 * The Pipeline board: one column per pipeline stage, one card per use case, drag to move.
 *
 * Modelled on the AI Trust platform's Pipeline view, which is the layout the customer is
 * asking for - a visual stage board you move cards around on - rebuilt in AVA's light
 * theme and on AVA's real data.
 *
 * TWELVE COLUMNS, NOT FOURTEEN. The two terminal stages are OUTCOMES, not positions, and
 * they are reachable from every live stage - so a column for each would be a column every
 * card can be dragged into from anywhere, which is not what a pipeline column means. They
 * get a separate tray below the board. The source platform put them in its enum, drew no
 * column for them, and then had no code path that could reach them at all; the tray is
 * what makes them reachable without pretending they are steps.
 *
 * WHAT A DROP IS ALLOWED TO DO IS THE SERVER'S ANSWER, NOT THIS FILE'S.
 * Each card carries `legalNextStages` straight from the response, and a column highlights
 * as a drop target only if it is in that list. The alternative - deriving "one step
 * forward" here - is how the source ended up with six divergent copies of its stage list.
 * The rules it enforces, for the reader's benefit rather than as a second implementation:
 *
 *   - pre-governance (Ideation / Prototype / Prove Value) moves FREELY, both directions
 *   - any pre-governance stage can PROMOTE straight to Submitted
 *   - governance stages move one gate forward only, never back
 *   - a card can be suspended or decommissioned from anywhere, and never comes back
 *
 * A REFUSED DROP IS NOT A BUG AND IS NOT SILENT. An optimistic move is applied locally,
 * and if the server refuses it the card springs back and the server's own message is shown
 * - it distinguishes "illegal move" (400) from "someone else moved this" (409) from "the
 * store is unreachable" (503), and those need different responses from the operator.
 */
import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import UseCaseDetail from './UseCaseDetail';
import Drawer from '../Drawer';
import { Icon, type IconName } from '../icons';
import {
  useCasePortfolioApi,
  type LifecycleStage,
  type LifecycleStageMeta,
  type UseCasePortfolioResponse,
  type UseCasePortfolioRow,
} from '../../../api/client';
import { STAGE_ICON, bandTone } from './useUseCasePortfolio';
import { useCallerRole } from '../useCallerRole';
import { roleGate, type RoleGate } from '../rbacGate';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

interface Props {
  data: UseCasePortfolioResponse;
  stages: LifecycleStageMeta[];
  onMoved: () => void;
}

/** A card's own legal moves, read off the stage metadata the server published. */
function legalFor(stage: LifecycleStage | null, stages: LifecycleStageMeta[]): LifecycleStage[] {
  if (stage === null) {
    // Ungoverned: entering the lifecycle is legal at ANY stage, deliberately, so an
    // already-deployed use case can be governed where it actually is rather than walked
    // through transitions that never happened.
    return stages.map(s => s.stage);
  }
  return stages.find(s => s.stage === stage)?.legal_next_stages ?? [];
}

export default function UseCasePipeline({ data, stages, onMoved }: Props) {
  const [dragging, setDragging] = useState<UseCasePortfolioRow | null>(null);
  const [hoverStage, setHoverStage] = useState<LifecycleStage | null>(null);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  // Optimistic overlay: uc_id -> stage. Cleared on refresh. Keeps the card under the
  // cursor rather than making the operator wait a round trip to see it land.
  const [optimistic, setOptimistic] = useState<Record<string, LifecycleStage>>({});
  /** The use case whose detail is open in the drawer, or null. One at a time, because the
   *  shared Drawer is a single modal panel. */
  const [selected, setSelected] = useState<string | null>(null);

  // THE DETAIL IS A MODAL DRAWER NOW, AND THE ARITHMETIC IS WHY. Measured in Chrome at
  // 1440x900 against the live backend on 2026-12-03: the inline panel opened at y=765 with a
  // height of 578px, so 443px of it sat below a 900px fold, and `scrollIntoView` with
  // `block: 'nearest'` did nothing about it - that option is satisfied the moment the panel's
  // TOP edge is visible. Deleting every removable piece of chrome above the board (the four
  // stat tiles 111px + the orphan-records note 49px + the fleet toggle 35px = 195px) would
  // still have left ~250px of a 578px panel below the fold. The vertical stack cannot show
  // the board and one use case's detail together at 900px, so this is a restructure rather
  // than a compression, and the scroll effect that used to live here is gone with the panel
  // it scrolled to: the Drawer moves focus into itself instead, which is strictly better.
  // ROLE GATING. A transition is an OPERATOR write server-side, so a VIEWER dragging a
  // card would get a 403 after the optimistic move had already animated - the worst of
  // both: it looks like it worked, then springs back with a permissions error. Cards are
  // not draggable at all without the role, and the reason is stated once above the board
  // rather than per card.
  const { roleLevel } = useCallerRole();
  const gate = roleGate(roleLevel, 'OPERATOR', 'Moving a use case between stages');

  const pipelineStages = useMemo(
    () => stages.filter(s => s.position !== null).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
    [stages],
  );
  const terminalStages = useMemo(() => stages.filter(s => s.position === null), [stages]);

  const stageOf = useCallback(
    (r: UseCasePortfolioRow) => optimistic[r.use_case_id] ?? r.stage,
    [optimistic],
  );

  /**
   * The row the drawer is showing, or null.
   *
   * ONE `find`, consumed by the drawer's title, by its next-steps strip and by the list the
   * lane badges read - so those three cannot disagree about which use case is open, and the
   * drawer's heading cannot name a row the strip is not describing.
   */
  const selectedRow = useMemo(
    () => (selected === null ? null : data.rows.find(r => r.use_case_id === selected) ?? null),
    [selected, data.rows],
  );

  /**
   * WHERE THE SELECTED USE CASE CAN GO NEXT, marked on the flow itself.
   *
   * This is what makes the board answer "track this one THROUGH" rather than only "where is
   * it now". Selecting a card lights the lanes it may legally move into, so the next steps
   * are read left to right along the same axis as the lifecycle - the question and the
   * picture have the same shape.
   *
   * ONE LIST, TWO RENDERINGS, AND THE SECOND ONE IS WHY THE DRAWER IS SURVIVABLE. The badges
   * on the lane headers are unreadable while the drawer is open, because the shared Drawer is
   * MODAL - a 40% slate wash plus a backdrop blur over the whole viewport - so the drawer
   * body renders this same list as a compact strip. Deriving it twice is how the strip and
   * the badges end up disagreeing; it is computed once here and read in both places.
   *
   * THE SERVER'S TRANSITION TABLE, NEVER A LOCAL GUESS. `legalFor` reads
   * `legal_next_stages` off the stages response, which is the same list the store enforces,
   * so a highlighted lane is a move that will actually be accepted. Deriving "one stage
   * forward" from a local order is specifically banned by the honesty gate, because the real
   * graph is not a line: Ideation reaches Prototype, Prove Value AND Submitted, and every
   * live stage reaches the two terminals.
   *
   * TERMINALS ARE EXCLUDED. Suspended and Decommissioned are legal from everywhere, so
   * including them would light the same two lanes for every selection and say nothing about
   * this use case - and they are not lanes on this board anyway, they are the tray below.
   *
   * DECLARED AFTER `stageOf` ON PURPOSE. It reads the optimistic overlay through it, so a
   * card dragged to a new stage immediately lights that stage's next steps rather than the
   * ones it had before the move. A `const` arrow is not hoisted, so declaring this above
   * `stageOf` is a compile error, not a runtime surprise - which is the right outcome.
   */
  const nextStagesForSelected = useMemo(() => {
    if (selected === null) return [] as LifecycleStage[];
    if (!selectedRow) return [] as LifecycleStage[];
    const from = stageOf(selectedRow);
    if (from === null) return [] as LifecycleStage[];
    return legalFor(from, stages).filter(s => s !== 'Suspended' && s !== 'Decommissioned');
  }, [selected, selectedRow, stageOf, stages]);

  const move = useCallback(
    async (row: UseCasePortfolioRow, to: LifecycleStage, reason?: string) => {
      const from = stageOf(row);
      setError(null);
      setPending(p => new Set(p).add(row.use_case_id));
      setOptimistic(o => ({ ...o, [row.use_case_id]: to }));
      try {
        await useCasePortfolioApi.transition(row.use_case_id, {
          to_stage: to,
          // The server overrides this with the authenticated principal. Sent only because
          // the model requires the field.
          actor: 'ui',
          reason,
          // The concurrency guard. Sending the stage this board was showing is what turns
          // a silent double-move into a 409 that says the board is stale.
          ...(from ? { expected_current_stage: from } : {}),
        });
        onMoved();
        setOptimistic(o => {
          const next = { ...o };
          delete next[row.use_case_id];
          return next;
        });
      } catch (e: unknown) {
        // SPRING BACK. The optimistic move is reverted so the board never shows a stage
        // the store refused, and the server's own message is surfaced verbatim because the
        // four refusals mean four different things.
        setOptimistic(o => {
          const next = { ...o };
          delete next[row.use_case_id];
          return next;
        });
        const msg =
          (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail
          ?? (e instanceof Error ? e.message : 'The move was refused.');
        setError(msg);
      } finally {
        setPending(p => {
          const next = new Set(p);
          next.delete(row.use_case_id);
          return next;
        });
      }
    },
    [onMoved, stageOf],
  );

  const onDrop = useCallback(
    (to: LifecycleStage) => {
      setHoverStage(null);
      const row = dragging;
      setDragging(null);
      if (!row) return;
      // Belt and braces: cards are already non-draggable without the role, but a drop
      // handler that trusts the UI having prevented the drag is one refactor from being
      // the only check.
      if (!gate.allowed) return;
      const from = stageOf(row);
      if (from === to) return; // a no-op is not a transition
      if (!legalFor(from, stages).includes(to)) return;
      // Both terminal stages require a reason server-side, so prompt rather than letting
      // the server refuse with a 400 the operator then has to interpret.
      const meta = stages.find(s => s.stage === to);
      if (meta?.requires_reason) {
        const reason = window.prompt(
          `Moving "${row.name ?? row.use_case_id}" to ${to} removes it from the active ` +
            `portfolio permanently and cannot be undone.\n\nWhy?`,
        );
        if (!reason || !reason.trim()) return;
        void move(row, to, reason.trim());
        return;
      }
      void move(row, to);
    },
    [dragging, move, stageOf, stages],
  );

  const rowsByStage = useMemo(() => {
    const out = new Map<string, UseCasePortfolioRow[]>();
    for (const r of data.rows) {
      const s = stageOf(r);
      const key = s ?? '__ungoverned__';
      if (!out.has(key)) out.set(key, []);
      out.get(key)!.push(r);
    }
    return out;
  }, [data.rows, stageOf]);

  const ungoverned = rowsByStage.get('__ungoverned__') ?? [];

  /**
   * Is "untiered" true of EVERY card on the board, AND DID THE TIER READ SAY SO?
   *
   * One computation feeding both the header clause and the cards' suppression, so the two
   * cannot disagree - deriving it twice is how a header says "none tiered" while the cards
   * also say it, which is the duplication this exists to prevent. Over the cards IN LANES,
   * never `data.rows`: an ungoverned row sits in the tray, so counting it would describe
   * cards the reader cannot see.
   *
   * THE READ-SUCCESS HALF IS NOT OPTIONAL, AND LEAVING IT OUT WAS A HIGH-SEVERITY DEFECT.
   * This read `onBoard.every(r => r.risk_tier === null)` alone. The backend sets
   * `risk_tier: null` on EVERY row when the tier store is unreadable, unwired or returns an
   * unrecognised shape - and writes the prohibition into its own response note:
   * "This is NOT an untiered portfolio - do not render it as 'not tiered'."
   * (`govern_use_case_portfolio_service.py`, the `_tier_snapshot` failure arms.)
   *
   * So in that outage this flag was TRUE, the header asserted the measured claim "none
   * tiered", and `tierStatedInHeader` then DELETED TierChip - the only element that
   * distinguished a tier-store outage from a genuinely untiered portfolio. The output became
   * byte-identical to the honest case, plus an affirmative universal claim the data cannot
   * support. "live" is about the READ, not the rows: a measured zero and a failed lookup must
   * never render the same.
   *
   * `tier_coverage` is the only field that carries read success, which is what the row-level
   * chip already branches on. A NULL coverage is not success either: it means nothing said
   * whether the read worked, so no universal claim may be made from it.
   */
  const tierIsUniversal = useMemo(() => {
    const onBoard = data.rows.filter(r => stageOf(r) !== null);
    if (onBoard.length === 0) return false;
    const tierReadSucceeded = onBoard.every(
      r => r.tier_coverage !== null && r.tier_coverage.complete,
    );
    return tierReadSucceeded && onBoard.every(r => r.risk_tier === null);
  }, [data.rows, stageOf]);

  /**
   * Use cases sharing a name with another use case, by id.
   *
   * WHY THIS IS ON THE BOARD AT ALL. The deployed registry holds two rows called "AI use-case
   * inventory, intake, and risk tiering", and until now the board drew them as two ordinary
   * cards with the same title - an operator could SEE the problem and had no way to read it,
   * which is the worst of the three options (fix it, say it, or neither).
   *
   * IT IS A GOVERNANCE PROBLEM AND NOT UNTIDINESS, which is why it earns a chip on a card
   * this small. A duplicated name makes every name-based join AMBIGUOUS: the deployment-anchor
   * tool refuses to join either id rather than guess, so BOTH rows lose their agent
   * attribution - and the human it defers to is then offered two candidates with one label.
   *
   * NEARLY THE BACKEND GUARD'S IDENTITY, AND THE DIFFERENCE IS STATED RATHER THAN CLAIMED
   * AWAY. The backend's `promotion_identity` is `" ".join((name or "").casefold().split())`
   * (`prioritization_service.py`); this is `.toLowerCase()` over the same whitespace collapse.
   * The whitespace halves match exactly. The case halves DO NOT: JavaScript has no casefold,
   * and `toLowerCase` is not one - Python's casefold maps the German sharp s to "ss" and the
   * Greek final sigma to a plain sigma, where `toLowerCase` leaves both alone. So for a
   * non-ASCII name the chip and the refusal can disagree, and this comment used to assert
   * they agreed ("THE SAME IDENTITY THE BACKEND GUARD USES - casefold") for exactly the
   * inputs where they do not. Measured 2026-12-03, both runtimes: Python casefold takes the
   * sharp s to U+0073 U+0073 and both sigmas to U+03C3, while JS `toLowerCase` returns the
   * sharp s and the final sigma unchanged. In every difference found, casefold merges a pair
   * `toLowerCase` keeps apart - so the direction of the error is that this chip can MISS a
   * collision the backend would refuse. Whether the reverse can ever happen was NOT
   * established, so do not read this as a proof that a false positive is impossible. Closing
   * the gap needs one normaliser shared over the wire, not a second guess here.
   *
   * Deliberately not normalising punctuation: `promotion_identity` records that stripping it
   * would merge "GRC: AI Output Assurance" with "GRC AI Output Assurance", and a chip
   * accusing two distinct use cases of being duplicates is worse than no chip.
   */
  const duplicateNameIds = useMemo(() => {
    const key = (s: string | null) =>
      (s ?? '').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
    const byName = new Map<string, string[]>();
    for (const r of data.rows) {
      const k = key(r.name);
      if (!k) continue; // a nameless row is a different finding, not a duplicate
      byName.set(k, [...(byName.get(k) ?? []), r.use_case_id]);
    }
    const out = new Map<string, string[]>();
    for (const ids of byName.values()) {
      if (ids.length < 2) continue;
      for (const id of ids) out.set(id, ids.filter(other => other !== id));
    }
    return out;
  }, [data.rows]);

  return (
    <div className="space-y-3">
      {!gate.allowed && gate.reason && (
        <div className="flex items-start gap-2 text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
          <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>{gate.reason} The board is read-only for you: cards will not drag, and the
            promote action is unavailable.</span>
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2 text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
          <Icon name="exclamation-triangle" className="w-4 h-4 mt-0.5 shrink-0" />
          <div>
            <div className="font-medium">The move was refused and the card has sprung back.</div>
            <div className="mt-0.5">{error}</div>
          </div>
        </div>
      )}

      {/* ── the intake tray: ungoverned use cases, draggable INTO the pipeline ── */}
      {ungoverned.length > 0 && (
        <div className={`${CARD} p-3`}>
          <div className="flex items-baseline gap-2 mb-2">
            <span className="text-xs font-semibold text-slate-900">Not in the lifecycle</span>
            <span className="text-[10px] text-slate-500">
              {ungoverned.length} registered use case{ungoverned.length === 1 ? '' : 's'} has
              never had a stage recorded. Drag one onto any column to enter it there — an
              already-deployed use case belongs at Deployed, not walked through eleven
              stages it never occupied.
            </span>
          </div>
          {/* THE TRAY'S CARDS OPEN THE DRAWER LIKE EVERY OTHER CARD, and for one release they did
              nothing at all. This mount passed no `onSelect`, while the card's title had just
              become `<button onClick={() => onSelect?.()} aria-expanded={...}>` - so an
              ungoverned use case's name was an INERT button that also announced a collapsible
              region that did not exist. At HEAD that title was a `<Link>` to the detail route,
              so clicking it used to work: the board offered no route to an ungoverned use
              case's detail by any path, while the header claimed detail was one click away on
              any card. `onSelect` and `selected` are REQUIRED props now, so a card mounted
              without an expander does not compile and this cannot recur. */}
          <div className="flex gap-2 overflow-x-auto pb-1">
            {ungoverned.map(r => (
              <PipelineCard
                key={r.use_case_id}
                row={r}
                stage={null}
                pending={pending.has(r.use_case_id) || !gate.allowed}
                onDragStart={() => setDragging(r)}
                onDragEnd={() => { setDragging(null); setHoverStage(null); }}
                onSelect={() =>
                  setSelected(s => (s === r.use_case_id ? null : r.use_case_id))
                }
                selected={selected === r.use_case_id}
                gate={gate}
                compact
              />
            ))}
          </div>
        </div>
      )}

      {/* ── THE FACTS THAT ARE TRUE OF EVERY CARD, STATED ONCE ──
          A fact that holds for the whole board belongs here as a count, not repeated on each
          card: "none of the 14 is tiered" said once is a finding an operator can act on,
          while "not tiered" printed fourteen times is texture they learn to skim. This row is
          what paid for taking the declared-status line and the age chip off the cards, and
          for suppressing the tier chip in the one case this row covers it.

          DERIVED, NEVER TYPED. Each clause counts the rows it describes, so a board where the
          fact stops holding universally stops claiming it - and the clause disappears rather
          than going quietly stale, which is the failure mode a hardcoded "all 14" would have.
          `agent_count` is deliberately absent: it is 0 on every row because the fleet join was
          not requested, and a NOT-ASKED rendered as a count is the defect the response's own
          note warns about.

          UNIVERSAL *AND* MEASURED, OR IT IS NOT SAID HERE. Each clause below is gated on the
          fact holding for every card AND on the read behind it having succeeded - which is a
          separate field for two of the three and the value itself for the third: `tier` has
          `tier_coverage`, `scoring_is_default` carries its own unread state as `null`, and a
          `declared_status` of `null` IS the absence, so there is nothing further to consult
          for it. A partial count never appears, because this line introduces itself as true
          of every card; and the whole row can now be absent, which it could not be before -
          see the defect notes inside.

          AND THE LEAD-IN NO LONGER CLAIMS NON-REPETITION. It read "so it is not repeated on
          them", which is true of the tier clause (the card's chip is suppressed) and of the
          declared-status clause (the card's status line was removed), and FALSE of
          "none of the N scored" - every one of those cards still renders its own "not
          assessed" chip, and deliberately so: that chip occupies the card's risk slot, and
          suppressing it would leave the card silent about risk. The chip is the row-level
          disclosure; suppressing a row-level disclosure on the strength of a board-level
          claim is exactly what made the tier outage invisible. */}
      {(() => {
        // THE POPULATION IS THE CARDS IN LANES, not `data.rows`. An ungoverned row has no
        // stage so it appears in the tray below rather than on the board, and counting it
        // here would make the line describe cards the reader cannot see - the same
        // wrong-denominator error the funnel's own caveats are about.
        const onBoard = data.rows.filter(r => stageOf(r) !== null);
        const n = onBoard.length;
        if (n === 0) return null;
        const clauses: string[] = [];
        // A NULL DECLARED STATUS IS AN ABSENCE OF DECLARATION, NOT A DECLARATION.
        // This coalesced null into the literal string 'no declared status' and then treated a
        // one-element set as a universal claim, so a board whose rows all carried a null
        // status rendered `all 14 declared "no declared status"` - a sentence that
        // contradicts itself, and an unread or unset field published as something somebody
        // declared. The claim is now made only when every row carries the SAME NON-NULL
        // value; nulls fall silent here and stay in the detail drawer.
        const declared = onBoard[0].declared_status;
        if (declared !== null && onBoard.every(r => r.declared_status === declared)) {
          clauses.push(`all ${n} declared "${declared}"`);
        }
        // `tierIsUniversal` rather than a second count, so the clause and the cards'
        // suppression are the SAME decision - and it is false unless the tier READ succeeded,
        // so a tier-store outage says nothing here and leaves TierChip's "tier unknown" on
        // every card. A partial count stays off the header and on the cards, where it
        // discriminates.
        if (tierIsUniversal) clauses.push('none tiered');
        // SCORING IS A THREE-WAY PARTITION, AND THIS LINE MAY ONLY SPEAK WHEN NOTHING IS
        // UNREAD. `scoring_is_default` is `boolean | null`: true = every one of the 26
        // sub-scores is still the default, false = at least one is not, null = the raw scores
        // could not be read at all. Counting only `=== true` folded every NULL into "scored",
        // so a failed score read on all 14 rows rendered "all scored" here while all 14 cards
        // rendered "risk unknown" beside it - a self-contradiction on one screen, and a
        // failed read published as a measured fact. A rate or count with no denominator is
        // NULL, never zero.
        //
        // THE DENOMINATOR IS THE MEASURED SUBSET, NEVER THE BOARD SIZE. The old
        // `${unscored} of ${n}` took the numerator from the measured-true rows and the
        // denominator from every card, which is the error the backend already corrected in
        // `govern_use_case_portfolio_service.py`: "putting an unmeasured row in a denominator
        // as if it had been measured".
        const scoreMeasured = onBoard.filter(r => r.scoring_is_default !== null);
        const scoreUnread = n - scoreMeasured.length;
        const defaulted = scoreMeasured.filter(r => r.scoring_is_default === true).length;
        if (scoreUnread === 0 && scoreMeasured.length > 0) {
          // A PARTIAL COUNT STAYS OFF THIS LINE ENTIRELY, which is what the comment above
          // already said and only the tier clause implemented. `3 of 14 unscored` inside a
          // sentence introducing itself as true of every card is false twice over: it is true
          // of three cards, and each of those three ALSO renders its own "not assessed" chip.
          // Only the two universal arms are published here.
          //
          // ONE SCREEN, ONE VOCABULARY, AND THIS LINE WAS THE ONE OVERSTATING IT. These two
          // arms read "all 14 scored" and "none of the 14 scored" while the Never Scored tile
          // ~150px above the same board read "None of the 14 still carries the default on
          // every sub-score". BOTH DESCRIBE THE SAME FLAG, and all that flag measures is
          // whether every one of the 26 sub-scores is still the default of 3 - which is
          // evidence somebody touched the form, never evidence that an assessment happened.
          // "scored" is the word a reader believes, so the tile's precision wins and these
          // arms are worded from it. Measured live 2026-12-03: `scoring_is_default` is false
          // on all 14 rows, so the first arm is what renders in production right now.
          if (defaulted === 0) {
            clauses.push(
              `none of the ${scoreMeasured.length} still carries the default on every sub-score`,
            );
          } else if (defaulted === scoreMeasured.length) {
            clauses.push(
              `all ${scoreMeasured.length} carry only defaults, so every risk figure is arithmetic`,
            );
          }
        }
        // REACHABLE, AND IT HAS TO BE. The scoring ladder used to end in an unconditional
        // `else`, so `clauses` could never be empty and this return was dead code. With every
        // clause now gated on a fact that is both universal AND measured, a board with
        // nothing universal to say falls silent rather than inventing a sentence.
        if (clauses.length === 0) return null;
        return (
          <div className="flex items-center gap-1.5 text-[10px] text-slate-500 px-0.5">
            <Icon name="information-circle" className="w-3 h-3 shrink-0 text-slate-400" />
            <span>
              True of every card on this board:{' '}
              <span className="text-slate-700">{clauses.join(' · ')}</span>. Clicking a
              card's name opens that use case's detail in a panel over the board.
            </span>
          </div>
        );
      })()}

      {/* ── the board ──
          A LEFT-TO-RIGHT FLOW, WHICH IS THE POINT OF THE SURFACE. Every stage is an equal
          lane in lifecycle order, named and counted, and the board scrolls horizontally when
          the lanes exceed the viewport.

          THIS REVERSES A CHANGE AND THE REASONING IS WORTH KEEPING, because the objection it
          answered was real. The lanes were made to share the viewport (`flex-1`) with empty
          stages collapsing to a 68px rail, to stop a ~2900px board overflowing. Measured on
          the live estate 2026-12-02, that trade went badly: all 14 use cases sit at Ideation,
          so the board became ONE 558px lane plus ELEVEN 61px rails - 671px, 52% of the
          board's width - and `items-stretch` stretched every rail to the tallest lane's
          1386px, giving eleven columns of emptiness each taller than the screen. The stage
          names were rotated into 15x48px strips, so they were legible to the DOM and not to a
          person, and the left-to-right progression the board exists to show was unreadable.

          Overflow was the right diagnosis and collapsing was the wrong cure. A pipeline that
          scrolls sideways still reads as a sequence; eleven unreadable strips do not. Lanes
          are `w-52` rather than the original `w-60` so more of the flow is on screen at once,
          and an empty stage is a full lane carrying its own zero - "nothing has reached
          Evaluated yet" stays a finding, and stays a drop target.

          ── VARIABLE LANE WIDTH, AND IT IS NOT THE COLLAPSE THIS COMMENT JUST ARGUED AGAINST ──
          Measured 2026-12-02 at 1440x900: twelve `w-52` lanes gave the board an inner
          scrollWidth of 2306px against a 1226px scroller, so 1080px sat offscreen, only 6 of
          12 lanes were fully visible, and "Risk Assessed" / "Threat Modeled" / "Evaluated"
          were clipped mid-word. A lane whose name you cannot read is not carrying its stage.

          So a lane that holds NO rows renders NARROW (`w-20`) and a lane that holds rows
          renders at full width.

          THE PIXELS ARE NOT THE TAILWIND DEFAULTS, AND GETTING THAT WRONG IS HOW THIS CHANGE
          GETS SIZED AGAINST THE WRONG BUDGET. `src/index.css:46` sets `html { font-size:
          14.4px }` - a deliberate 90% scale on the whole app - so every rem-based utility is
          90% of its documented value here: `w-52` is 13rem = 187.2px (NOT 208), `w-20` is
          5rem = 72px (NOT 80), `gap-1.5` is 0.375rem = 5.4px (NOT 6).
          That basis is what RECONCILES the measurement above, which is why it is stated
          rather than assumed: 12 x 187.2 + 11 x 5.4 = 2305.8px, i.e. the 2306px that was
          measured, and 1226 / 192.6 = 6.4, i.e. the 6 fully-visible lanes. At 16px/rem the
          same board would compute to 2562px and 5 visible, matching neither reading.

          So the arithmetic for the one-occupied estate that exists today is
          187.2 + 11 x 72 + 11 x 5.4 = 1038.6px against a 1226px scroller - it fits with
          ~187px spare. As more stages become occupied the board WILL scroll again (three
          occupied computes to 1269px, just past the scroller) and that is correct: the width
          tracks the content rather than hiding it.

          WHAT MAKES THIS DIFFERENT FROM THE REVERTED COLLAPSE, which is the whole point:
          every lane STAYS IN ITS LIFECYCLE POSITION in the one horizontal sequence. No side
          rail, no grouped tray, no second row, no wrap, and no rotated text - the name is
          horizontal and truncated, with the full stage name on `title=`. The operator's
          instruction was "we need to see this flow left to right"; a truncated header still
          reads left to right, and an earlier attempt that moved empty stages out of the
          sequence was reverted for exactly that reason.

          AND THE WIDTH NEVER LOOKS AT THE SELECTION. It is derived from `rows.length` alone,
          deliberately: a lane that resized when a card was selected would reflow the whole
          board on every click, which is worse than a clipped label. */}
      {/* THE BOARD OWNS ITS OWN VERTICAL SCROLL, and this is the only arrangement in which a
          sticky stage header can work at all. The reasoning is worth keeping because the
          backlog recorded this as blocked and the obstacle is real:

          `overflow-x: auto` with `overflow-y: visible` is NOT a thing the CSS spec allows - a
          box cannot be clipped on one axis and visible on the other, so `overflow-y` computes
          to `auto` and this element becomes a scroll CONTAINER whether or not it ever scrolls.
          `position: sticky` resolves against the nearest ancestor scroll container, so a
          sticky header inside a lane pins to THIS box - not to whatever is actually scrolling
          outside it. With no height cap, this box's scrollHeight always equals its clientHeight
          (measured: 436 === 436), so it never scrolls and a sticky header pinned to it moves
          nothing. That is why the first attempt was recorded as buying nothing. It was right.

          MEASURED 2026-12-07 at 1756x906 and then at 1756x620, which is what settled it. The
          vertical scroll is owned by the app shell's `<main class="flex-1 overflow-y-auto">` -
          NOT by the page (`documentElement.scrollHeight === clientHeight` in both cases) and
          not by this box. At 906px nothing scrolled and the headers were never lost. At 620px
          `<main>` scrolled 382px and the header row went from y=266 to y=-117: 12 of 12 stage
          headers off screen, with the cards they label still on it. So the defect is real and
          VIEWPORT-dependent rather than data-dependent, which is why it survived a board that
          had stopped being tall.

          `max-h` RATHER THAN `h`, because it must bind only when it is needed. At 906px the
          cap computes to ~589px against a 429px board, so it does not apply and the behaviour
          is byte-for-byte what it was - no scrollbar, no nested scroll region, nothing for a
          reader to notice. At 620px it computes to ~303px, binds, and the board scrolls itself
          with its headers pinned while `<main>` no longer has to scroll past them.

          AND THIS IS NOT THE `max-h-[22rem]` THAT WAS DELETED. That cap was on each lane BODY,
          so every lane scrolled independently and a card could hide inside a column - twelve
          scroll boxes in a page. This is one cap on the whole board, which is the standard
          column-board arrangement: the set of lanes scrolls as one unit and the stage names
          stay put. The thing that made the old cap wrong was its scope, not its existence. */}
      <div className="pb-2 -mx-1 px-1 overflow-x-auto max-h-[calc(100vh-22rem)]">
        {/* LANES FLEX TO FILL, THEY NO LONGER CARRY A FIXED WIDTH - and the reason is that
            fixed widths cannot win here. Measured at 1440x900 against the live response while
            they were `w-52`/`w-20`: content came to 1038px inside a 1226px scroller, so the
            board left 188px UNUSED on the right while squeezing eleven lanes to 72px. The
            width that is right depends on how many stages hold rows, which is data, so a
            constant was always going to be wrong in one direction or the other - it overflowed
            at twelve wide lanes and under-filled at one.

            THE RATIOS WERE THE OTHER HALF OF THE COMPLAINT, and the first grow value I tried
            made them WORSE. 187px against 72px is 2.60x, so the one occupied lane read as a
            column and the other eleven as slivers rather than as one flow. Computed against
            the measured 1226px scroller with a 5.4px gap, 1166.6px is divisible:

              grow   occupied   empty   ratio   board width   unused
                 2      179.5    89.7    2.00        1226.0      0.0
                 3      250.0    83.3    3.00        1226.0      0.0
                 4      311.1    77.8    4.00        1226.0      0.0
              fixed      187.2    72.0    2.60        1038.6    187.4

            `flex-[3]` was written first and is the row to look at: it spends the whole width
            and lands at 3.00x, which is a WORSE imbalance than the 2.60x it replaced. Filling
            the scroller and balancing the lanes are two different goals and the obvious value
            only achieved one. `flex-[2]` gets both - 2.00x and nothing unused.

            AS STAGES FILL, THE FLOORS TAKE OVER AND THE BOARD SCROLLS, which is correct: at 3
            occupied it needs 1256px, at 6 it needs 1442px, at 12 it needs 2047px. So the lanes
            flex while there is slack and scroll once there is not, driven by content rather
            than by a constant.

            `min-w-max` IS GONE AND `overflow-x-auto` STAYS, which is not a contradiction. The
            per-lane `min-w-*` floors are what make the container exceed the scroller once
            enough stages hold rows - twelve occupied lanes floor at 11.5rem each, which is far
            wider than 1226px - so horizontal scrolling still happens exactly when it should,
            driven by content rather than by a constant. */}
        {/* `items-stretch`, NOT `items-start`, AND THE STICKY HEADER IS WHY. A sticky box is
            bounded by its own containing block: it can only hold position while its parent is
            still on screen. With `items-start` each lane was only as tall as its content - 84px
            for an empty one against 429px for the fullest - so scrolling 133px carried the six
            empty lanes entirely out of view, header and all. MEASURED: sticky alone fixed 6 of
            12 and left `headersLost: 6`, and the six were exactly the empty ones. The result
            was six pinned headers beside six columns of unlabelled blank space, which reads as
            a rendering fault rather than as a fix.

            Stretching makes every lane as tall as the tallest, so every lane's containing block
            spans the whole scroll height and every header can hold. IT DOES NOT MAKE THE BOARD
            TALLER: `stretch` raises the short lanes to the tallest, and the tallest is what set
            the board's height under `items-start` too. The lane is a plain block, so its body
            keeps its own `min-h-10` / `min-h-28` and does not stretch with it - the extra is
            lane background below the content, which is what a column is.

            This also closes the ratio §11.6 complained about in the same breath as the headers:
            it cited "885px against empty lanes at 77px - an 11.5x ratio" as the thing that made
            scrolling lose the flow. Equal-height columns make that ratio 1:1 by construction. */}
        <div className="flex gap-1.5 items-stretch">
          {pipelineStages.map(meta => {
            const rows = rowsByStage.get(meta.stage) ?? [];
            const tone = bandTone(meta.band);
            // DERIVED FROM THE CONTENT, NEVER HAND-LISTED PER STAGE. A list of "the empty
            // ones" would be a guess that rots the moment a use case moves, and it would
            // make this lane's width a fact about the estate on the day it was typed.
            const laneIsEmpty = rows.length === 0;
            // Width depends on `laneIsEmpty` and on nothing else - not on `selected`, not on
            // `isNextForSelected`, not on the drag. See the board comment above. The floor is
            // what keeps a card readable: 11.5rem is 165.6px on this app's 14.4px root, enough
            // for a wrapped two-line title and a chip row, and 4.5rem is 64.8px, enough for a
            // truncated stage name over its count.
            const laneWidth = laneIsEmpty
              ? 'min-w-[4.5rem]'
              : 'min-w-[11.5rem]';
            // THE SHARE IS PROPORTIONAL TO THE CARD COUNT, and it has to be an inline style
            // rather than a class - that is a Tailwind constraint, not a preference. Arbitrary
            // values are resolved by a STATIC SCAN of the source, so `flex-[5]` works because
            // the literal 5 is there to find and `flex-[${n}]` produces no CSS at all. A
            // dynamic share is therefore only expressible as a style.
            //
            // WHY PROPORTIONAL. `flex-[5]` was a constant, so the lane holding thirteen cards
            // got the same share as one holding two - the same mistake as the fixed widths it
            // replaced, one level up, because the share that is right depends on the content.
            // `1 + rows.length` gives a 13-card lane 14 shares against 1 for each empty one.
            //
            // UNCAPPED ON PURPOSE, because the floors already bound the squeeze: eleven empty
            // lanes cannot go below 4.5rem each, so they absorb at most that much and the
            // occupied lane takes the rest. A stage with fifty cards taking most of the width
            // is the correct answer, not a runaway.
            //
            // READS `rows.length` AND NOTHING ELSE - not `selected`, not `isNextForSelected`,
            // not the drag. A share that moved on selection would reflow the board on every
            // click, which is the thing the operator ruled out.
            const laneGrow = laneIsEmpty ? 1 : 1 + rows.length;
            const isTarget =
              dragging !== null && legalFor(stageOf(dragging), stages).includes(meta.stage);
            const isHover = hoverStage === meta.stage;
            // A legal NEXT step for the selected use case. `nextStagesForSelected.includes`
            // rather than another `legalFor(...).includes(...)` call: the honesty gate counts
            // those to exactly two - one for the drag highlight, one for the drop guard -
            // after a deleted guard once hid behind a loose match. Computing the list once
            // and testing membership here keeps that count meaningful instead of inflating it.
            const isNextForSelected = nextStagesForSelected.includes(meta.stage);
            return (
              <div
                key={meta.stage}
                onDragOver={e => {
                  if (!isTarget) return;
                  e.preventDefault();
                  setHoverStage(meta.stage);
                }}
                onDragLeave={() => setHoverStage(h => (h === meta.stage ? null : h))}
                onDrop={e => { e.preventDefault(); onDrop(meta.stage); }}
                /* DRAG STATE OUTRANKS SELECTION STATE, and the order matters. While a card is
                   in the air the lane must answer "can I drop here", which is a live
                   constraint; the selected use case's path forward is reference information
                   and can wait. Two highlight systems competing mid-drag would make neither
                   readable, so selection styling only applies when nothing is being dragged. */
                style={{ flexGrow: laneGrow, flexShrink: 1, flexBasis: 0 }}
                className={`rounded-xl transition-all ${laneWidth} ${
                  isHover && isTarget
                    ? 'bg-indigo-50/80 ring-2 ring-indigo-400'
                    : isTarget
                      ? 'bg-emerald-50/50 ring-1 ring-emerald-300'
                      : dragging
                        // Explicitly dimmed while dragging: a column that is NOT a legal
                        // destination should look unavailable, so the rules are visible
                        // before a drop is attempted rather than explained after it fails.
                        ? 'bg-slate-50/60 opacity-50'
                        : isNextForSelected
                          ? 'bg-indigo-50/70 ring-1 ring-indigo-300'
                          : 'bg-slate-50/60'
                }`}
              >
                {(
                  /* EVERY STAGE IS A LANE IN THE SAME SEQUENCE, empty or not. The header
                     carries the name, the count and the "next" badge in both widths, so the
                     eye reads one flow left to right rather than two kinds of thing. An empty
                     lane shows its own zero and an explicit "none at this stage" instead of
                     blank space - the zero is a finding, and blank space reads as a rendering
                     failure. What differs between the two is the LAYOUT of those three
                     things, not which of them are present. */
                  <>
                    {/* STICKY, so the stage a column belongs to is readable while its cards
                        scroll. `top-0` pins to the board's scrollport, which the height cap on
                        the board makes a real one - see the long note there for why no other
                        arrangement works. `z-10` puts the header above the cards passing under
                        it, and `tone.chip` is already a solid background (`bg-amber-50` /
                        `bg-indigo-50` / `bg-rose-50` from `bandTone`), so nothing shows
                        through; a sticky header over a transparent background is the classic
                        way this ships looking broken.

                        ONE WRAPPER COVERS BOTH HEADER ARMS. The narrow and wide layouts differ
                        inside this box, so stickiness is not something either arm can forget -
                        which matters because the empty lanes are the ones whose names are
                        hardest to recover once scrolled away. */}
                    <div className={`sticky top-0 z-10 px-2 py-1.5 rounded-t-xl border-b ${tone.chip} border-b-slate-200/60`}>
                      {laneIsEmpty ? (
                        /* THE NARROW HEADER, at 72px minus `px-2` (2 x 0.5rem = 14.4px) =
                           ~58px of room. See the rem note on the board above: this app runs a
                           14.4px root, so these are not the documented Tailwind pixels.
                           The icon goes, because a glyph plus a gap is a quarter of the line
                           and the stage name needs every pixel; the name truncates on one
                           line; the count and the badge stack beneath it. The operator chose a
                           truncated header over a board that reflows, and `title=` carries the
                           untruncated stage name for a hover. */
                        <div className="flex flex-col gap-0.5">
                          {/* THE NAME WRAPS, IT NO LONGER CLIPS, and `title=` is now a
                              convenience rather than the only way to read it. It was
                              `truncate` with the full value on `title=` alone - which is
                              MOUSE-ONLY: a keyboard or touch user got `Risk Asse...` with no
                              way to see the rest. Two lines of 10px text fit a 4.5rem lane
                              (64.8px on the 14.4px root), which is the narrowest a lane can
                              get, so wrapping costs a line of height and removes the
                              dependency on hovering.

                              THIS BECAME NECESSARY WHEN THE LANE SHARE WENT PROPORTIONAL.
                              Truncation measured ZERO at the old constant share, because
                              empty lanes sat at 92-138px; a proportional share pushes them
                              down to their 64.8px floor, where every multi-word stage name
                              would have clipped. The two changes are in one commit for that
                              reason - shipping the share alone would have reintroduced a
                              defect that measured clean. */}
                          <span
                            className="text-[10px] font-semibold leading-tight break-words"
                            title={meta.stage}
                          >
                            {meta.stage}
                          </span>
                          <div className="flex items-center gap-1">
                            <span className="text-[10px] tabular-nums font-semibold opacity-50">
                              {rows.length}
                            </span>
                            {/* THE SAME BADGE ON THE SAME CONDITION as the wide header below.
                                An empty lane is the one most likely to BE a legal next step,
                                so dropping the badge here would lose the marking exactly where
                                it matters most. It does not change the lane's width. */}
                            {isNextForSelected && (
                              <span
                                className="text-[9px] px-1 rounded bg-indigo-600 text-white font-semibold"
                                title="A move this use case may legally make next, from the server's own transition table - not a guess at one-stage-forward."
                              >
                                next
                              </span>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1">
                          <Icon
                            name={(STAGE_ICON[meta.stage] ?? 'circle-stack') as IconName}
                            className="w-3.5 h-3.5 shrink-0"
                          />
                          <span className="text-[11px] font-semibold truncate" title={meta.stage}>
                            {meta.stage}
                          </span>
                          {/* "next" MARKS THE PATH FORWARD for the selected use case, on the
                              lane header so it reads along the flow rather than inside a card.
                              Only shown while something is selected, so the board is quiet
                              until you ask it a question. */}
                          {isNextForSelected && (
                            <span
                              className="text-[9px] px-1 rounded bg-indigo-600 text-white font-semibold"
                              title="A move this use case may legally make next, from the server's own transition table - not a guess at one-stage-forward."
                            >
                              next
                            </span>
                          )}
                          {/* No opacity ternary on the count here: this arm only renders when
                              the lane holds rows, so the zero is always the narrow arm's. */}
                          <span className="ml-auto text-[10px] tabular-nums font-semibold">
                            {rows.length}
                          </span>
                        </div>
                      )}
                    </div>
                    {/* THE LANE SCROLLS, THE BOARD DOES NOT GROW. Measured 2026-12-02: with
                        all 14 use cases at Ideation that lane was 14 cards x ~97px, so the
                        board stood 1386px tall in a 950px viewport - you scrolled past one
                        lane to reach anything below the board, and the expanded detail panel
                        was a page-length scroll away from the card that opened it.
                        Capping the lane body makes the board a fixed BAND: every stage header
                        stays on screen and a deep lane scrolls within itself. The cap is on
                        the lane body only, so the stage name and its count never scroll out of
                        view. (It used to end "and the board plus the expanded panel fit
                        together", which is false as of 2026-12-03: the detail is a modal
                        drawer and nothing on this page shares the viewport with it. The cap
                        still earns its place on the board's own terms - a 352px band beats a
                        1386px one - which is why it stays.) */}
                    {/* THE EMPTY LANE'S BODY IS SHORT, AND THE OCCUPIED ONE'S IS NOT.
                        `min-h-28` is 7rem = 100.8px on this app's 14.4px root, and it was
                        applied to both arms - so eleven empty lanes each stood 101px tall
                        (measured in Chrome at 1440x900 on 2026-12-03) to say "none at this
                        stage" eleven times. An occupied lane still needs that floor, because
                        it is a drop target and a 40px landing strip is hard to hit; an empty
                        lane is a drop target too, so its body keeps `min-h-10` (2.5rem = 36px)
                        rather than collapsing to nothing.
                        THIS IS A SIZE CHANGE, NOT A CONTENT REMOVAL: the explicit zero in the
                        header and the "none at this stage" words below it both stay, because
                        the zero is a finding and blank space reads as a rendering failure.
                        It does NOT shorten the board, and claiming otherwise would be wrong:
                        the board's height is set by the TALLEST lane, which is an occupied
                        one. What it reclaims is the 11 x 61px of emptiness the reader's eye
                        has to cross to read the flow. */}
                    {/* THE INNER SCROLL IS GONE, and the cap with it. The body carried
                        `max-h-[22rem] overflow-y-auto`, which made a full lane a 317px window
                        onto its own cards - so reading thirteen of them meant scrolling a box
                        inside a page, and landing the cursor outside the box scrolled the page
                        instead. The operator's words were "its hard to scroll down", and a
                        nested scroll container is the whole of that complaint.

                        THE CAP'S ORIGINAL ARGUMENT NO LONGER APPLIES, which is why this is a
                        removal rather than a bigger number. It was added when the detail panel
                        sat BELOW the board and the two had to share a viewport - a 352px band
                        beat a 1386px one because the panel was underneath. The detail is a
                        modal drawer now and shares the viewport with nothing, so the only
                        thing the cap still bought was the nested scroll.

                        A tall lane therefore makes the PAGE taller, which is an ordinary long
                        page and scrolls the way a reader expects. The lane keeps its minimum
                        floors: an occupied lane needs `min-h-28` because it is a drop target
                        and a 40px landing strip is hard to hit, and an empty lane keeps
                        `min-h-10` rather than collapsing to nothing for the same reason. */}
                    {/* THE CARDS FLOW IN COLUMNS, THEY DO NOT STACK SINGLE-FILE. Seen in
                        Chrome at 1756x906: thirteen cards in one 215px column stood 1584px
                        tall while roughly 1300 x 500px of the viewport sat empty beside them.
                        A `space-y` stack can only ever grow downwards, so the one stage with
                        content was the one stage that could not use the width.

                        `auto-fill` with a 10.5rem minimum (151px on the 14.4px root) means the
                        lane fits as many card columns as its own width allows and no more - one
                        column in a narrow lane, two or three in a wide one - so the count is
                        derived from the measured width rather than hard-coded, and a lane that
                        is narrow because its stage is empty still renders a single column. */}
                    {/* THE GRID IS FOR THE OCCUPIED LANE ONLY, and applying it to both was a
                        real defect that only a screenshot caught. `minmax(10.5rem, 1fr)` sets a
                        151px MINIMUM column, and an empty lane is 92px wide - so each empty
                        lane's body overflowed its own lane by ~59px and its "none at this
                        stage" ran into the neighbouring lane's. A numeric check for truncated
                        headers reported zero and was correct: this was not truncation, it was a
                        grid column wider than its container, which is invisible to that test.
                        An empty lane has nothing to lay out in columns, so it keeps a plain
                        block. */}
                    <div
                      className={`p-1.5 ${
                        laneIsEmpty
                          ? 'min-h-10'
                          : 'min-h-28 gap-1.5 grid grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))]'
                      }`}
                    >
                      {laneIsEmpty ? (
                        /* STILL AN EXPLICIT "none at this stage", in 46.8px of room - this
                           arm now only ever renders inside a narrow lane, so it is sized for
                           one. The figure is derived, not estimated, on the same 14.4px root
                           as the board comment above: the lane floor is `min-w-[4.5rem]` =
                           64.8px, this body's `p-1.5` takes 5.4px each side and the notice's
                           own `px-1` takes 3.6px each side, so 64.8 - 10.8 - 7.2 = 46.8px of
                           text width.
                           THE 54px THIS SAID UNTIL 2026-12-07 WAS STALE, AND IT IS WORTH
                           NAMING THE SHAPE: it derived from "the lane is `w-20` = 72px", but
                           no `w-20` is on this element any more - the empty arm has been
                           `min-w-[4.5rem]` since the lanes went proportional, so the budget
                           had been 46.8px for as long as the comment claimed 54. A figure
                           that justifies leaving something alone is the one most likely to be
                           invalidated by a change to what it measures. (An earlier "~47px"
                           matched no padding on this element and was right by accident.)
                           Blank space here would read as a rendering failure rather than
                           as a stage nothing has reached, and the header's zero beside it is
                           a finding. The `title=` repeats the full stage name AND its
                           position, which is the one thing the wrapped header does not give.
                           THE FIXED `h-20` (5rem = 72px) IS GONE as of 2026-12-03: it held a
                           two-line notice inside a 101px body, so the words and the box
                           disagreed about how much room the sentence needs. `py-1` lets the
                           text size it, and the body's own `min-h-10` keeps the lane a
                           hittable drop target - which is what makes it safe to raise the
                           text size below without capping the box.
                           10px/slate-500, NOT 9px/slate-400, as of 2026-12-07. This is the
                           element the backlog item was actually about; a sibling notice in
                           the terminal tray carried the identical pair and was fixed first by
                           mistake. 9px is below most legibility floors whatever the contrast,
                           and this sentence is load-bearing - it is the entire reason an
                           empty lane does not read as a rendering failure. The old pair was
                           roughly 2.6:1 COMPUTED FROM TOKEN VALUES and never browser-measured;
                           the direction of this change needs no measurement, its effect on
                           wrapped height does and has not had one. */
                        <div
                          className="flex items-center justify-center text-[10px] leading-tight text-slate-500 text-center px-1 py-1"
                          title={`${meta.stage} — none at this stage${
                            meta.position !== null ? ` (stage ${meta.position})` : ''
                          }`}
                        >
                          none at this stage
                        </div>
                      ) : null}
                      {rows.map(r => (
                        <PipelineCard
                          key={r.use_case_id}
                          row={r}
                          stage={meta.stage}
                          pending={pending.has(r.use_case_id) || !gate.allowed}
                          onDragStart={() => setDragging(r)}
                          onDragEnd={() => { setDragging(null); setHoverStage(null); }}
                          onPromote={
                            legalFor(meta.stage, stages).includes('Submitted')
                              ? () => void move(r, 'Submitted')
                              : undefined
                          }
                          onSelect={() =>
                            setSelected(s => (s === r.use_case_id ? null : r.use_case_id))
                          }
                          selected={selected === r.use_case_id}
                          tierStatedInHeader={tierIsUniversal}
                          duplicateOf={duplicateNameIds.get(r.use_case_id)}
                          gate={gate}
                        />
                      ))}
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* ── THE SELECTED USE CASE, IN THE SHARED MODAL DRAWER ──
          NOT IN A LANE, AND NOT UNDER THE BOARD EITHER. Inside a lane there
          would be 187.2px of room for a surface that needs the width, so a lane was never a
          candidate.
          (187.2px, not 208: `w-52` is 13rem against this app's 14.4px root - see the board
          comment above. Two comments in this file said 208 while that one insisted on 187.2,
          which is a contradiction a reader has to resolve by measuring.)

          UNDER THE BOARD WAS THE SHAPE THAT SHIPPED, AND THE MEASUREMENT IS WHY IT IS GONE.
          Chrome at 1440x900 against the live backend, 2026-12-03: the inline panel opened at
          y=765 with a height of 578px, so 443px of it was below the fold, and its body's own
          scrollHeight was 9630px inside a 540px cap. The chrome above the board is 400px
          (56 header + 49 note + 53 tabs + 111 tiles + 35 fleet toggle + the 15px universal
          line, plus the gaps) and the board itself is 352px, so even deleting every removable
          piece of it - 195px - left ~250px of the panel off screen. A vertical stack cannot
          show the flow and one use case's detail together at 900px. The honest options were
          therefore "cover the board" or "navigate away", and covering it keeps the board one
          Escape keypress away instead of one round trip.

          THIS COMMENT USED TO SAY "a drawer would cover the flow the board exists to show",
          and that objection is CORRECT rather than superseded - the shared Drawer is MODAL: a
          40% slate wash plus a backdrop blur over the whole viewport. The board behind it is
          dimmed AND blurred, so do not read anything on it while the drawer is open. That is
          exactly why the next-steps strip below is not optional: without it, the restructure
          trades a fold problem for a lost-context problem.

          WHAT THE SHARED DRAWER BRINGS THAT THE HAND-ROLLED PANEL DID NOT: `role="dialog"`,
          `aria-modal`, `aria-labelledby` on its own title, an Escape handler, a Tab focus
          trap, focus moved into the panel on open and restored to the opening control on
          close, a backdrop click to close, a body scroll lock, and a `flex-1 overflow-y-auto`
          body under a `flex-shrink-0` header. Six of those nine the panel had no answer for.

          THE TITLE DUPLICATES THE DETAIL'S OWN HEADING, which is a cost taken deliberately:
          `embedded` suppresses page chrome only (the back link) and must not start hiding the
          surface's own identification, while the Drawer's title is the element its
          `aria-labelledby` points at, so neither heading can simply be dropped.

          `key={selected}` is load-bearing: without it React keeps the mounted instance when
          the id changes and the detail's own fetch effects do not necessarily re-run, so
          selecting a second card can leave the first one's data under the second one's
          heading. Remounting is cheaper than reasoning about which hooks re-fire. */}
      {selected !== null && (
        <Drawer
          open
          /* CLEARS THE SELECTION, not just the drawer. `selected` is the single source for
             which card is ringed and which lanes carry a "next" badge, so leaving it set
             would re-open the drawer on the next render. */
          onClose={() => setSelected(null)}
          /* THE NAME, FALLING BACK TO THE ID - never the word "null". `name` is nullable on
             the wire and a nameless row is a real finding here (the duplicate-name chip
             skips them deliberately), so the id is the honest heading for one. */
          title={selectedRow?.name ?? selected}
          subtitle={selected}
          width="xl"
        >
          {/* ── WHAT THIS ONE CAN DO NEXT, CARRIED IN WITH IT ──
              THE POINT OF THE WHOLE RESTRUCTURE. The lane headers' "next" badges are behind a
              backdrop blur while this is open, so the strip renders the SAME memoised list
              they do - `nextStagesForSelected`, which filters the server's own
              `legal_next_stages` and excludes the two terminals. Three things it must not do:
              derive one-stage-forward from a local stage order (the real graph is not a line -
              Ideation reaches Prototype, Prove Value AND Submitted); call
              `legalFor(...).includes(...)` a third time (that count is pinned at exactly 2
              because a deleted drop guard once hid behind a loose match); or render an empty
              strip, which reads as a rendering failure when "nothing legal from here" is a
              finding. */}
          <div className="mb-4 flex items-center flex-wrap gap-1.5 text-[10px] rounded-lg border border-slate-200/60 bg-slate-50/70 px-2.5 py-1.5">
            <span className="uppercase tracking-wide text-slate-500 shrink-0">Now</span>
            {selectedRow === null ? (
              /* THE ROW IS GONE FROM THE RESPONSE - a refresh can drop one. Its stage is
                 UNKNOWN, which is not the same as absent, so neither this chip nor the arm
                 below may name a stage or claim anything about onward moves. */
              <span
                className="px-1.5 py-0.5 rounded border border-slate-200 bg-white text-slate-400"
                title="This use case is not in the board's current response, so its stage could not be read."
              >
                stage not read
              </span>
            ) : stageOf(selectedRow) === null ? (
              <span
                className="px-1.5 py-0.5 rounded border border-slate-200 bg-white text-slate-500 italic"
                title="This use case has never had a stage recorded, so it is in the intake tray rather than on the board."
              >
                not in the lifecycle
              </span>
            ) : (
              <span className={`px-1.5 py-0.5 rounded border ${bandTone(
                stages.find(s => s.stage === stageOf(selectedRow))?.band ?? 'governance',
              ).chip}`}>
                {stageOf(selectedRow)}
              </span>
            )}
            <Icon name="arrow-right" className="w-3 h-3 shrink-0 text-slate-400" />
            {selectedRow === null ? (
              <span className="text-slate-600">
                <span className="font-medium text-slate-800">onward moves could not be
                read</span> — this use case is not in the board's current response, so this is
                an unread list rather than an empty one
              </span>
            ) : stageOf(selectedRow) === null ? (
              /* ENTERING IS LEGAL AT ANY STAGE, which is not the same answer as "no onward
                 move" and must not render as one. `nextStagesForSelected` is empty for an
                 ungoverned row by design, so this arm states the rule rather than counting
                 it - and it is the rule `legalFor(null, ...)` implements: an already-deployed
                 use case is governed where it actually is. */
              <span className="text-slate-600">
                entering is legal at <span className="font-medium text-slate-800">any stage</span> —
                drag the card onto the lane where this use case actually sits, rather than
                walking it through transitions that never happened
              </span>
            ) : nextStagesForSelected.length === 0 ? (
              /* SAID EXPLICITLY, because an empty strip reads as a rendering failure and no
                 legal onward move is itself a finding. Reachable: a stage the server's table
                 does not list, and a card optimistically moved to a terminal. */
              <span className="text-slate-600">
                <span className="font-medium text-slate-800">no onward move is legal from
                here</span> — the server's transition table publishes none for this stage.
                Suspend and decommission are reachable from the tray below the board, and are
                deliberately not counted as next steps.
              </span>
            ) : (
              <>
                {nextStagesForSelected.map(s => (
                  <span
                    key={s}
                    className="px-1.5 py-0.5 rounded bg-indigo-600 text-white font-semibold"
                    title="A move this use case may legally make next, from the server's own transition table - not a guess at one-stage-forward. The same list marks these lanes on the board."
                  >
                    {s}
                  </span>
                ))}
                <span className="text-slate-500">
                  from the server's transition table — the same lanes carry a
                  <span className="font-medium text-slate-700"> next</span> badge on the board
                </span>
              </>
            )}
            {/* THE STANDALONE ROUTE STAYS REACHABLE. The drawer is modal, so a reader who
                wants to keep this surface open while doing something else needs a URL, and
                this is the only place that offers one. */}
            <Link
              to={`/govern/use-case-portfolio/${selected}`}
              className="ml-auto shrink-0 text-slate-500 hover:text-indigo-700 underline decoration-dotted"
            >
              open full page
            </Link>
          </div>
          {/* NO HEIGHT CAP HERE, and that is the Drawer's doing rather than an omission: its
              body is `flex-1 overflow-y-auto` inside a full-height panel, so the 9630px
              detail surface scrolls inside the drawer instead of inside a 540px window inside
              a page that also scrolled. The old inline panel needed `max-h-[60vh]` to keep
              the board visible above it; nothing is above it now. */}
          <UseCaseDetail key={selected} useCaseId={selected} embedded />
        </Drawer>
      )}

      {/* ── terminal tray ──
          TWO SEMANTICS ON THIS BOARD, BOTH STATED WHERE THE CONTROL IS. A card's name is a
          button that opens the detail drawer; a terminal row's name is a LINK that opens the
          full page. The rows here are a list of outcomes rather than cards, and a use case
          that has left the flow has no next step for the drawer's strip to carry - which is
          the drawer's whole justification - so they navigate, and the prose below says so
          rather than leaving a reader to discover it. (The old reason given here was that
          expanding one "would open a panel ABOVE the control that was clicked". That was true
          of the inline panel and is NOT true of the drawer, which covers the viewport
          wherever it was opened from; the conclusion survives on the reason above it.) What is
          not allowed is a third semantic, a name that does nothing, which is what the intake
          tray shipped until the card's `onSelect` was made required. */}
      <div className={`${CARD} p-3`}>
        <div className="text-xs font-semibold text-slate-900 mb-1">Terminal</div>
        <div className="text-[10px] text-slate-500 mb-2">
          Outcomes rather than steps, so they are not columns — they are reachable from every
          live stage, and a column every card can be dropped into from anywhere is not a
          pipeline stage. Nothing comes back out: a suspended use case stays in the
          abandonment count instead of walking back into the active population. These are
          listed rather than drawn as cards, so each name opens that use case's full page
          instead of opening the detail drawer over the board.
        </div>
        <div className="flex gap-2">
          {terminalStages.map(meta => {
            const rows = rowsByStage.get(meta.stage) ?? [];
            const isTarget =
              dragging !== null && legalFor(stageOf(dragging), stages).includes(meta.stage);
            const isHover = hoverStage === meta.stage;
            return (
              <div
                key={meta.stage}
                onDragOver={e => { if (!isTarget) return; e.preventDefault(); setHoverStage(meta.stage); }}
                onDragLeave={() => setHoverStage(h => (h === meta.stage ? null : h))}
                onDrop={e => { e.preventDefault(); onDrop(meta.stage); }}
                className={`flex-1 rounded-lg border px-2.5 py-2 transition-colors ${
                  isHover && isTarget
                    ? 'bg-rose-50 ring-2 ring-rose-400 border-rose-200'
                    : isTarget
                      ? 'bg-rose-50/40 border-rose-200'
                      : 'bg-slate-50/60 border-slate-200/60'
                }`}
              >
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-700">
                  <Icon
                    name={(STAGE_ICON[meta.stage] ?? 'archive-box') as IconName}
                    className="w-3.5 h-3.5"
                  />
                  {meta.stage}
                  <span className="ml-auto tabular-nums">{rows.length}</span>
                </div>
                {rows.length > 0 && (
                  <div className="mt-1.5 space-y-1">
                    {rows.map(r => (
                      <Link
                        key={r.use_case_id}
                        to={`/govern/use-case-portfolio/${r.use_case_id}`}
                        className="block text-[10px] text-slate-600 hover:text-indigo-700 truncate"
                        title={r.name ?? r.use_case_id}
                      >
                        {r.name ?? r.use_case_id}
                      </Link>
                    ))}
                  </div>
                )}
                {/* 10px/slate-500 below, not 9px/slate-400. The old pair was roughly 2.6:1
                    against a near-white row and below most legibility floors, and it is not
                    decorative text - it states that this terminal stage refuses a move without
                    a reason, which is a rule an operator needs to read BEFORE they try.
                    slate-500 is what the sibling captions on this surface already use, so this
                    aligns rather than invents. (The 2.6:1 was computed from token values and
                    never browser-measured; this is a step toward the darker end of the same
                    scale, which needs no measurement to be an improvement.) */}
                {meta.requires_reason && (
                  <div className="text-[10px] text-slate-500 mt-1">requires a reason</div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

interface CardProps {
  row: UseCasePortfolioRow;
  stage: LifecycleStage | null;
  pending: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onPromote?: () => void;
  /**
   * Selecting OPENS the detail in the shared modal drawer rather than navigating away.
   *
   * REQUIRED, NOT OPTIONAL, AND THE OPTIONALITY WAS THE BUG. The card's title is a button
   * carrying `aria-haspopup="dialog"`, so a mount that omitted this handler would ship an
   * inert control promising a dialog that no click can open - which is precisely what the
   * ungoverned intake tray did when the attribute was `aria-expanded`. An optional handler
   * makes "this name does nothing" a legal, silent, compiling state; a required one makes it
   * a type error.
   */
  onSelect: () => void;
  /** Whether THIS card is the one the drawer is showing. Required rather than optional
   *  because it is the only thing that marks WHICH card was opened, and because the lane
   *  badges and the drawer's strip read the same selection - a card that could not report it
   *  would let the ring and the drawer disagree. */
  selected: boolean;
  /**
   * The board header has already said this fact holds for EVERY card, so the card must not
   * repeat it. A FACT APPEARS IN EXACTLY ONE PLACE: as a count in the header when it is
   * universal, as a chip here when it discriminates. Printing it in both is what made the
   * cards feel compressed - fourteen "not tiered" chips plus a header saying "none tiered" is
   * the same sentence fifteen times.
   *
   * Passed in rather than computed here, because a card cannot see the board.
   */
  tierStatedInHeader?: boolean;
  /**
   * The OTHER use case ids sharing this one's name, or undefined when the name is unique.
   * Passed in for the same reason: whether a name is duplicated is a fact about the board,
   * which a single card cannot see.
   */
  duplicateOf?: string[];
  /**
   * The role gate, passed WHOLE rather than pre-reduced to a boolean.
   *
   * Two reasons. The control needs both halves - `allowed` to disable and `reason` to
   * explain - and splitting them into two props let them drift apart. And the repo's RBAC
   * gate checks that a file declaring a gate also FEEDS it to a `disabled` expression;
   * handing the card a derived `promoteBlocked` boolean satisfied the awareness census
   * while the gate identifier itself reached no control, which is the mutation that
   * census was written to catch.
   */
  gate: RoleGate;
  compact?: boolean;
}

/** Tier tone. Deliberately NOT a red/amber/green ramp off the number: a tier is a control
 *  class, not a score, and a Tier 4 use case under its Tier 4 controls is not "bad". The
 *  ramp conveys CONSEQUENCE, which is what the tier measures. */
const TIER_TONE: Record<number, string> = {
  1: 'bg-slate-100 text-slate-700',
  2: 'bg-sky-100 text-sky-800',
  3: 'bg-amber-100 text-amber-800',
  4: 'bg-rose-100 text-rose-800',
};

/**
 * The risk TIER, which is not the risk SCORE rendered beside it.
 *
 * THREE ABSENT STATES, AND THEY ARE NOT INTERCHANGEABLE:
 *   - `tier_coverage.complete === false` -> the store was unreadable, so render nothing but
 *     a stated unknown. An empty cell here would read as "not tiered".
 *   - the store answered and `risk_tier` is null -> genuinely NOT TIERED. Rendered as such,
 *     and never as Tier 1: an unassessed use case is not a low-risk one, and defaulting it
 *     would hand it the lightest control set on the strength of an empty form.
 *   - a tier exists but is UNSIGNED -> shown with the tier, flagged, because an unsigned
 *     tier is arithmetic rather than a decision somebody put their name to.
 */
function TierChip({ row }: { row: UseCasePortfolioRow }) {
  const unreadable = row.tier_coverage !== null && !row.tier_coverage.complete;
  if (unreadable) {
    return (
      <span
        className="text-[9px] px-1 py-0.5 rounded bg-slate-100 text-slate-400"
        title={row.tier_coverage?.note ?? 'The risk-tier store could not be read.'}
      >
        tier unknown
      </span>
    );
  }
  if (row.risk_tier === null) {
    return (
      <span
        className="text-[9px] px-1 py-0.5 rounded bg-slate-100 text-slate-500 italic"
        title="Nobody has recorded a risk tier for this use case. Deliberately not shown as Tier 1 - an unassessed use case is not a low-risk one."
      >
        not tiered
      </span>
    );
  }
  const tone = TIER_TONE[row.risk_tier] ?? 'bg-slate-100 text-slate-700';
  return (
    <span
      className={`text-[9px] px-1 py-0.5 rounded tabular-nums ${tone}`}
      title={
        (row.risk_tier_label ?? `Tier ${row.risk_tier}`) +
        (row.tier_is_signed
          ? ' - recorded by a named approver.'
          : ' - the record carries no approver, so this tier is arithmetic rather than a signed decision.')
      }
    >
      T{row.risk_tier}
      {row.tier_is_signed === false && <span className="ml-0.5 not-italic">unsigned</span>}
    </span>
  );
}

/** Revalidation state against THIS use case's tier cadence. `unknown` renders as unknown -
 *  never as current - and a null status renders as nothing computed, which is different
 *  again and already covered by the tier chip's unreadable arm. */
const REVAL_TONE: Record<string, { cls: string; label: string }> = {
  overdue: { cls: 'bg-rose-100 text-rose-800', label: 'reval overdue' },
  'due-soon': { cls: 'bg-amber-100 text-amber-800', label: 'reval due' },
  unknown: { cls: 'bg-slate-100 text-slate-400', label: 'reval unknown' },
};

function RevalidationChip({ row }: { row: UseCasePortfolioRow }) {
  // WHAT THE ABSENCE OF THIS CHIP MEANS IS THE WHOLE DESIGN, and my first version got it
  // wrong: it rendered nothing for BOTH `current` and `unknown`, so an empty space asserted
  // "nothing to act on" for a use case whose state could not be determined. That is the
  // same conflation the backend refuses three times over, reintroduced in the one place an
  // operator actually looks.
  //
  // So `unknown` DOES get a chip - but only when a tier exists. When `risk_tier` is null
  // the TierChip beside it already renders "not tiered", which is the reason for the
  // unknown; a second chip saying so would be the same fact twice on a chip row 162px wide.
  // (That figure read "44px" until 2026-12-03, which was the Tailwind token `w-44` misread as
  // a pixel count. Derived on the same 14.4px root as the board comment: a `w-52` lane is
  // 187.2px, the lane body's `p-1.5` takes 5.4px each side and the card's `px-2` takes 7.2px
  // each side, so 187.2 - 10.8 - 14.4 = 162px. A compact tray card is `w-44` = 158.4px, less
  // the same `px-2`, so 144px - narrower still, and neither is 44.)
  // Absence of this chip therefore means exactly one of: current, or the tier chip has
  // already said why we cannot tell.
  const status = row.revalidation_status;
  if (status === 'unknown' && row.risk_tier === null) return null;
  const tone = status ? REVAL_TONE[status] : undefined;
  if (!tone) return null;
  return (
    <span
      className={`text-[9px] px-1 py-0.5 rounded ${tone.cls}`}
      title={
        status === 'unknown'
          ? "This use case has a recorded tier, but when it was last confirmed fit could not be determined - most often because it has never entered Deployed. Not 'up to date'."
          : `Measured against the cadence this use case's recorded tier sets` +
            (row.revalidation_due_at
              ? `. Due ${new Date(row.revalidation_due_at).toISOString().slice(0, 10)}.`
              : '.')
      }
    >
      {tone.label}
    </span>
  );
}

function PipelineCard({
  row, stage, pending, onDragStart, onDragEnd, onPromote, gate, compact, onSelect, selected,
  tierStatedInHeader, duplicateOf,
}: CardProps) {
  return (
    <div
      draggable={!pending}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      className={`rounded-lg border bg-white px-2 py-1.5 ${
        pending ? 'opacity-50 cursor-wait' : 'cursor-grab active:cursor-grabbing'
      } ${
        selected
          ? 'border-indigo-400 ring-2 ring-indigo-300 shadow-sm'
          : 'border-slate-200 hover:border-indigo-300 hover:shadow-sm'
      } transition ${compact ? 'w-44 shrink-0' : ''}`}
    >
      {/* SELECTING OPENS THE DETAIL IN PLACE, IT DOES NOT NAVIGATE. This was a `<Link>` to the
          detail route, so inspecting one card cost the board - you lost the stage context you
          were reading and had to come back to compare the next one. A button rather than a
          styled link because it no longer changes location, and a link that does not link is
          the semantics a screen reader reports wrongly. The full page is still reachable, from
          the drawer's own next-steps strip, where it is a deliberate choice rather than the
          only option.

          `aria-haspopup="dialog"` RATHER THAN `aria-expanded`, since 2026-12-03. The detail
          moved into the shared modal Drawer, and `aria-expanded` describes a DISCLOSURE - a
          region that expands in place, which is what this used to open and no longer is.
          Announcing a collapsible region that does not exist is the same defect the intake
          tray shipped when it mounted this button with no handler at all, one level up: there
          the region could not be opened, here it is not a region. The Drawer supplies
          `role="dialog"`, `aria-modal` and `aria-labelledby` itself, so the control only has
          to say what kind of thing it opens. `onSelect` stays REQUIRED, which is what makes
          that promise honest - while it was optional, a mount could ship this attribute on a
          name that did nothing. */}
      <button
        type="button"
        onClick={e => { e.stopPropagation(); onSelect(); }}
        aria-haspopup="dialog"
        className="block w-full text-left text-[11px] font-medium text-slate-900 hover:text-indigo-700 leading-snug"
        title={row.name ?? row.use_case_id}
      >
        {row.name ?? row.use_case_id}
      </button>
      {/* ── WHAT A CARD CARRIES, AND WHY IT IS THIS LITTLE ──
          A card answers two questions: WHICH ONE IS THIS, and DOES IT NEED ME MORE THAN ITS
          NEIGHBOURS. Only a field that VARIES across the board can answer the second one;
          anything constant is decoration competing for a 187.2px lane (`w-52` at this app's
          14.4px root; this said 208px, the figure the board comment above expressly rejects).

          MEASURED 2026-12-02 over all 14 rows, which is what settled this rather than taste:

            declared_status   1 distinct value  - every row "Concept"
            tier_band         1                 - every row untiered
            agent_count       1                 - every row 0, and NOT-ASKED rather than zero
            days_in_stage     14 values, all ~1.96 days, so every chip rendered "2d"
            risk_score        6 distinct        - 4, 5, 9, 16, 20

          THREE OF THE FOUR THINGS THE CARD ACTUALLY RENDERED SHOWED THE SAME VALUE ON EVERY
          CARD, and this said "four of the five chips", which is wrong twice. Checked against
          `git show HEAD` on 2026-12-03: the card rendered THREE chips plus a text line - the
          risk chip, TierChip, the age chip, and `declared_status` as a line rather than a
          chip. `agent_count` is in the table above because it was considered and rejected; it
          was never rendered on a card at all. And RevalidationChip returned null for every
          row on this estate (`unknown` with a null tier), so it drew nothing either. Of the
          four rendered, only the risk chip varied. They were not telling an operator which
          use case to look at; they were making the one field that does harder to read.
          `declared_status` and the age chip are gone from the card and remain in the detail
          drawer; the universal facts are stated ONCE in the board header instead of fourteen
          times here.

          THIS IS SAFE ONLY BECAUSE LOOKING IS CHEAP NOW. While the detail cost a page
          navigation the card had to hoard fields, because going to look meant losing the
          board. One click to open and one Escape to be back on it is what licenses a lean
          card - the two changes are one decision. (This read "SELECTING NOW EXPANDS IN PLACE
          ... one click that keeps the board on screen" until 2026-12-03. The drawer is MODAL,
          so the board is dimmed and blurred behind it rather than on screen; what survives is
          the round trip, which is what the argument actually rests on.)

          WHAT WOULD CHANGE IT BACK: these counts are this estate today. When use cases spread
          across stages, `days_in_stage` starts to discriminate; when tiers get signed,
          `tier_band` does. Re-measure the distinct counts before assuming this card is still
          the right one. */}
      <div className="flex items-center gap-1 mt-1 flex-wrap">
        {/* THE RISK CHIP IS THE ONE PLACE THIS BOARD DIFFERS MOST FROM THE SOURCE, AND
            DELIBERATELY. The source's cards carry a Critical/High/Medium/Low chip and an eval
            percentage on every card, and this one refuses to render a number as a confident
            band when nobody has scored the use case.

            THE ESTATE HAS MOVED SINCE THAT WAS WRITTEN. This said "on this estate every use
            case still has all 26 sub-scores at the model default, so its risk value is
            arithmetic on an untouched form". Measured 2026-12-02: `scoring_is_default` is
            FALSE on all 14 rows and the portfolio reports `unscored_count: 0`, so they have
            been scored and the value is an assessment. The three-way branch below is still
            exactly right - it is the reason the surface can say so rather than guess - but the
            unscored arm is no longer the live case. */}
        {row.scoring_is_default === true ? (
          <span
            className="text-[9px] px-1 py-0.5 rounded bg-slate-100 text-slate-500 italic"
            title="Every sub-score is still the model default, so nobody has scored this use case. The stored risk value is arithmetic on defaults, not an assessment."
          >
            not assessed
          </span>
        ) : row.scoring_is_default === null ? (
          <span
            className="text-[9px] px-1 py-0.5 rounded bg-slate-100 text-slate-400"
            title="The raw scores could not be read, so whether this use case was assessed is unknown."
          >
            risk unknown
          </span>
        ) : (
          <span className="text-[9px] px-1 py-0.5 rounded bg-amber-100 text-amber-800 tabular-nums">
            risk {row.risk_score ?? '—'}
          </span>
        )}

        {/* TIER AND REVALIDATION STAY, and they are the exception to the varies-or-go rule
            ON PURPOSE. Both render NOTHING in the ordinary case and only appear when there is
            something to act on - TierChip is absent for a tiered use case, RevalidationChip
            returns null when current. A chip that is usually invisible costs no width and
            earns its place the moment it shows, which is the opposite of a chip that always
            says the same thing. On today's estate TierChip does show on all 14 because none
            is tiered; the board header now carries that count once, so this is the per-card
            signal rather than the headline. */}
        {tierStatedInHeader ? null : <TierChip row={row} />}
        <RevalidationChip row={row} />

        {/* SHOWS ONLY WHEN THERE IS A COLLISION, so it costs nothing on a healthy board and
            is impossible to miss on an unhealthy one. The id is on the chip rather than only
            in the tooltip: two cards with one title are told apart by id and by nothing else,
            so putting it behind a hover would leave the reader unable to act on the thing the
            chip just warned them about. Amber rather than red - this is a data-quality finding
            for an operator to resolve, not a failure of the use case itself. */}
        {duplicateOf && duplicateOf.length > 0 && (
          <span
            className="text-[9px] px-1 py-0.5 rounded bg-amber-100 text-amber-900 font-medium"
            title={
              `Another use case on this board carries the same name (${duplicateOf.join(', ')}). ` +
              'A duplicated name makes every name-based join ambiguous: the deployment-anchor ' +
              'tool refuses to join either id rather than guess, so both rows lose their agent ' +
              'attribution. Open each and compare their scores - they are not copies.'
            }
          >
            duplicate name · {row.use_case_id.replace(/^uc-/, '')}
          </span>
        )}
      </div>

      {/* MORE DETAIL PER CARD, AND THE SELECTION IS MEASURED RATHER THAN CHOSEN. The lanes
          went from 72px to 276px wide, so there is room for facts that would not previously
          fit - but "more detail" is only an improvement if the detail DISCRIMINATES. A field
          that reads the same on every card spends width to tell the reader nothing, and the
          board header already carries the universal ones once.

          So the 13 live rows were counted field by field. Exactly five vary: `name` and
          `risk_score` (already shown), `use_case_id` (shown only when it disambiguates a
          duplicate), and these two. Everything else - `declared_status`, `scoring_is_default`,
          `revalidation_status`, `agents_complete`, `risk_tier`, `ai_type`, `governed`, `npv`,
          `cost_usd` - has exactly ONE distinct value across the estate and is stated in the
          header instead.

          `business_domain` is the find: it was null on every row earlier today and now carries
          five distinct values, so it went from unshowable to the most discriminating fact on
          the card after the name. It is rendered with its own caveat on hover, because
          §10.9b establishes it is `domains[0]` - one of several links chosen by sort order -
          and a domain shown without that qualifier reads as an authored fact about the use
          case, which it is not. */}
      {(row.business_domain || row.days_in_stage !== null) && (
        <div className="mt-1.5 pt-1.5 border-t border-slate-100 space-y-0.5">
          {row.business_domain && (
            <div
              className="text-[9px] text-slate-600 truncate"
              title={
                `Business domain: ${row.business_domain}. RESOLVED, NOT AUTHORED: every ` +
                'catalog use case links to between two and five domains, and this is the ' +
                'first by sort order rather than the one marked primary - the junction drops ' +
                'that column before the resolver sees it. It also sets this use case\'s ' +
                'readiness bands, so it moves the composite score. See section 10.9b.'
              }
            >
              {row.business_domain}
            </div>
          )}
          {row.days_in_stage !== null && row.days_in_stage !== undefined && (
            <div
              className="text-[9px] text-slate-500"
              title={
                'Days since this use case last changed stage, from the lifecycle record\'s ' +
                'own updated_at. It measures time in THIS stage, not age since creation, so ' +
                'a long-lived use case that moved yesterday reads as one day.'
              }
            >
              {row.days_in_stage < 1
                ? 'moved today'
                : `${Math.floor(row.days_in_stage)}d in stage`}
            </div>
          )}
        </div>
      )}

      {/* PROMOTE is an explicit button as well as a drag target, because it is the one move
          that is a JUMP rather than a step and is the action an operator comes to this
          board to perform. Only rendered where the server says Submitted is reachable. */}
      {onPromote && stage !== null && (
        <button
          type="button"
          disabled={pending || !gate.allowed}
          onClick={onPromote}
          className="mt-1.5 w-full text-[9px] px-1.5 py-1 rounded bg-indigo-50 text-indigo-700 hover:bg-indigo-100 border border-indigo-200 disabled:opacity-50 disabled:cursor-not-allowed"
          title={
            !gate.allowed
              ? gate.reason ?? undefined
              : 'Promote this idea into the governed lifecycle. Records that it was promoted from this stage rather than walked through the ones between.'
          }
        >
          Promote to use case
        </button>
      )}
    </div>
  );
}
