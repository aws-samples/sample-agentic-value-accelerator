/**
 * useComplianceAttestations — Hook for managing compliance attestations.
 *
 * Bridges the Compliance API with the UI, providing:
 * - Live attestation data merged with framework definitions
 * - Optimistic updates for status changes
 * - Auto-detection trigger
 * - Evidence management
 * - The `attested` basis stamp (see ./controlBasis) plus derived coverage counters, so no
 *   caller has to guess how much of the 826-control checklist is actually backed
 * - The `seededStatus` stamp: the recovered illustrative verdict for each row, from
 *   ./seededControlStatuses. A field no aggregate reads, which is why it is safe to carry.
 *   This hook is the only place with both the framework id and the control id in scope, and
 *   the recovered catalog is keyed on that pair.
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  complianceApi,
  type CompliancePosture,
  type ControlAttestation,
  type ControlAttestationUpdate,
  type ControlStatus,
  type Evidence,
  type EvidenceCreate,
  type AutoDetectionResult,
} from '../../api/client';
import { COMPLIANCE_CENTER_FRAMEWORKS, type ComplianceFramework, type ControlStatus as MockControlStatus } from './mockData';
import { seededVerdictFor } from './seededControlStatuses';
import { bucketOf, type ControlProvenance } from './controlBasis';

export interface AttestationState {
  /** Overall posture from API (null if not loaded yet). */
  posture: CompliancePosture | null;
  /** Loading state. */
  loading: boolean;
  /** Error message if API failed. */
  error: string | null;
  /** Whether we're using live API data vs fallback. */
  live: boolean;
  /** Frameworks with merged attestation data. */
  frameworks: ComplianceFramework[];
  /** Map of control attestations by "frameworkId#controlId". */
  attestations: Map<string, ControlAttestation>;
  /** Last auto-detection results. */
  autoDetectionResults: AutoDetectionResult[];
  /**
   * Controls in the frontend framework catalog, counted from the catalog itself.
   *
   * This is the ONLY denominator this hook will supply, and it is the frontend's count of
   * the rows it is rendering (826 today).
   *
   * It now AGREES with the backend's own control total, which is the point of the catalog
   * unification: `FRAMEWORK_META.total_controls` is derived from this very catalog via
   * ./complianceCatalogSource and backend/src/data/compliance_catalog.json, so
   * `posture.total_controls` and this number are the same 826. The comment here used to
   * say the opposite - "deliberately does NOT agree with the backend's own control total,
   * which is smaller and keyed differently" - and it was accurate: the backend carried a
   * second hand-written catalog of 301 controls with ids that did not align. Both sides
   * now enumerate one list, and `src/tests/test_compliance_catalog_drift.test.ts` fails if
   * they separate.
   *
   * Still counted here rather than read from `posture`, for two reasons. It must be
   * available before the API answers (and when the API is down), and the two numbers
   * agreeing is a property worth being able to CHECK rather than one to assume - reading
   * the backend's figure would make the agreement unobservable. Any surface showing this
   * number should still say whose count it is.
   */
  catalogControlCount: number;
  /**
   * Attestations the backend returned, across all frameworks.
   *
   * NOT a count of measured controls - an attestation whose `control_id` is not a
   * `ctrl.id` in this checklist resolves to no row and changes nothing on screen. This is
   * reported next to `attestedControlCount` precisely so the gap between them is visible
   * instead of being papered over; they are 24 and 14 on the live backend today.
   */
  storedAttestationCount: number;
  /** Catalog controls a stored attestation actually resolved onto. The honest numerator. */
  attestedControlCount: number;
  /**
   * Stored attestations whose `control_id` resolves to NO row in
   * COMPLIANCE_CENTER_FRAMEWORKS — so they are counted by `storedAttestationCount` and by
   * nothing the UI can describe.
   *
   * `storedAttestationCount - attestedControlCount` is NOT a safe substitute and that is
   * why this is its own count: `attestedControlCount` counts catalog ROWS, this counts
   * ATTESTATIONS, and the two denominators differ the moment the store holds an
   * attestation for a framework id the catalog does not list either.
   *
   * On the live backend the known member of this set is `finos-air` / `AIR-D-002`, written
   * by the aws-config scanner. It is deliberately NOT in the catalog: the published FINOS
   * AIR taxonomy has 46 controls and none of them means "configuration compliance
   * monitoring", so hosting the measurement would mean inventing a 47th control that FINOS
   * does not publish. Excluding it and SAYING SO is the honest handling; adding it would
   * fabricate a regulatory obligation to make a count tidy. See the `AIR-D-002` notes in
   * FinosAirView.tsx and GOVERN_DATA_QUALITY.md, which record the same decision.
   */
  unresolvedAttestationCount: number;
}

export interface UseComplianceAttestationsReturn extends AttestationState {
  /** Refresh posture and attestations from API. */
  refresh: () => Promise<void>;
  /** Update a control's status. */
  updateStatus: (frameworkId: string, controlId: string, status: ControlStatus, notes?: string) => Promise<void>;
  /** Add evidence to a control. */
  addEvidence: (frameworkId: string, controlId: string, evidence: EvidenceCreate) => Promise<Evidence | null>;
  /** Run auto-detection sync. */
  runAutoDetection: () => Promise<AutoDetectionResult[]>;
  /** Get attestation for a specific control. */
  getAttestation: (frameworkId: string, controlId: string) => ControlAttestation | undefined;
}

function attestationKey(frameworkId: string, controlId: string): string {
  return `${frameworkId}#${controlId}`;
}

function mapApiStatusToMock(status: ControlStatus): MockControlStatus {
  switch (status) {
    case 'pass': return 'pass';
    case 'in-progress': return 'in-progress';
    case 'fail': return 'fail';
    case 'not-started': return 'not-started';
    default: return 'not-started';
  }
}

export function useComplianceAttestations(): UseComplianceAttestationsReturn {
  const [posture, setPosture] = useState<CompliancePosture | null>(null);
  const [attestations, setAttestations] = useState<Map<string, ControlAttestation>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [autoDetectionResults, setAutoDetectionResults] = useState<AutoDetectionResult[]>([]);

  // Fetch posture and attestations on mount
  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      // Fetch overall posture
      const postureData = await complianceApi.getPosture();
      setPosture(postureData);

      // Fetch attestations for all frameworks
      const allAttestations = new Map<string, ControlAttestation>();
      await Promise.all(
        COMPLIANCE_CENTER_FRAMEWORKS.map(async (fw) => {
          try {
            const fwAttestations = await complianceApi.listAttestations(fw.id);
            fwAttestations.forEach((att) => {
              allAttestations.set(attestationKey(att.framework_id, att.control_id), att);
            });
          } catch {
            // Framework might not have any attestations yet
          }
        })
      );
      setAttestations(allAttestations);
      // Honesty gate: posture alone (all controls not_started with empty
      // attestations) is not live compliance data. Only mark live when real
      // attestation/evidence data exists, so the LIVE badge and posture strip
      // don't misrepresent mock control statuses as live.
      //
      // This flag answers exactly one question - "did any attestation arrive" - and it is
      // deliberately NOT a per-control provenance claim. Callers must not spend it as one.
      // What a caller needs instead is `attestedControlCount` / `catalogControlCount`
      // below, both derived, and the per-control `basis` field this hook now stamps.
      //
      // The comment that used to sit here said "24 of 806 controls are measured". Both
      // numbers were wrong and the sentence conflated two different quantities:
      //
      //   - 24 is the number of attestations STORED by the backend, not the number of
      //     controls measured. Those are different because an attestation only reaches a
      //     control when its `control_id` is a `ctrl.id` in this checklist (see the JOIN
      //     KEY note below), and 10 of the 24 do not resolve. Measured against the live
      //     backend on 2026-10-21: 24 stored, 14 resolved. The old comment ALSO had the
      //     direction backwards, claiming the 2026-09-14 re-key "made the merge below land
      //     24 attestations where 14 used to land" - it is still 14, and the 10 misses are
      //     precisely the ids that note says were fixed: nist-ai-rmf sending `section`
      //     values ("GOVERN 1.6", "MANAGE 3.1", "MEASURE 1.1") and 7 finos-air
      //     AIR-D-###/AIR-P-### ids. Nothing logs a miss, which is how the claim survived.
      //   - 806 was a stale checklist total. COMPLIANCE_CENTER_FRAMEWORKS is 826 controls
      //     since hkma-art's 20 were added, and hard-coding either number is what let it
      //     rot, so `catalogControlCount` is now counted from the catalog itself.
      //
      // Why `size === 0` yields false rather than counting as a measured zero: a reachable
      // store that holds no attestations has measured nothing *about these controls*, so
      // there is no zero to report - the page would be 826 seeded rows under a Live badge.
      // That is different from a store being queried for a quantity and honestly answering
      // 0, which would be live data.
      setLive(allAttestations.size > 0);
    } catch (err) {
      console.warn('Compliance API unavailable, using mock data:', err);
      setError('API unavailable — showing mock data');
      setLive(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Merge attestations into framework definitions.
  //
  // THIS IS THE `attested` BASIS MERGE POINT (see ./controlBasis). Every control that
  // leaves here carries a basis: `attested` when a stored attestation resolved onto it,
  // `seeded` otherwise. `seeded` is written explicitly rather than left undefined so that
  // a row which came through this merge is distinguishable, in a debugger, from a row that
  // bypassed it entirely - both read as `seeded` through `basisOf`, which is correct, but
  // only one of them was actually looked up.
  const frameworks = useMemo((): ComplianceFramework[] => {
    return COMPLIANCE_CENTER_FRAMEWORKS.map((fw) => ({
      ...fw,
      categories: fw.categories.map((cat) => ({
        ...cat,
        controls: cat.controls.map((ctrl) => {
          // JOIN KEY: `${fw.id}#${ctrl.id}` - the framework id from this checklist plus the
          // control's own `id`, never its `section`. The backend's auto-detector is written
          // against exactly this contract (see the "CONTROL ID CONTRACT" block in
          // backend/src/services/govern_compliance_service.py), and the two sides now agree:
          // every stored attestation resolves to a control here.
          //
          // Until 2026-09-14 they did not. 10 of the 24 stored attestations used an id this
          // checklist has nowhere - the 3 nist-ai-rmf rows sent `section` values ("GOVERN
          // 1.6" where the id is "NIST-GV-1.6"), and 7 finos-air rows used AIR-P-### /
          // AIR-D-###, prefixes absent from the FINOS taxonomy entirely. That was closed on
          // the backend by re-keying to the ids below; this side was already correct to key
          // on `ctrl.id`, so nothing changed here.
          //
          // What would break the agreement again: any backend `control_id` that is not a
          // `ctrl.id` in COMPLIANCE_CENTER_FRAMEWORKS. There is no runtime signal when that
          // happens, which is why it survived so long. `attestations.get()` simply misses,
          // the control keeps its seeded status, and a miss is indistinguishable from "not
          // assessed" - while `setLive()` above has already flipped the page to LIVE because
          // the *other* attestations did arrive. So a seeded PASS renders under a Live badge
          // and nothing logs. The provenance claim ends up true of the response and false of
          // the row.
          //
          // One id is expected to miss, by design: `finos-air` / `AIR-D-002`, written by the
          // backend's aws-config scanner. No FINOS control means "configuration compliance
          // monitoring", and inventing one to host the measurement was rejected, so it stays
          // measured-but-undisplayable rather than pointed at an approximate control.
          //
          // Still true regardless of the key: only a small minority of the 826 controls in
          // this checklist are backed by anything at all (14 resolved attestations as of
          // 2026-10-21), and each of those is an existence probe, not an efficacy test.
          // Agreeing on ids makes them land on the right rows; it does not make the
          // remaining ~812 anything other than seeded literals. The `basis` stamp below is
          // what lets the UI say so per row instead of blending them into one score.
          // THE THIRD STAMP: the recovered illustrative verdict for this row, or undefined.
          //
          // Attached to every control on BOTH arms below, including the attested one. It is
          // not a status and it never becomes one — `seededStatus` is a field no percentage,
          // coverage count or Live badge on the Compliance Center reads (see the field doc
          // in ./controlBasis). Keeping it on the attested arm as well costs nothing and
          // means `bucketOf` can report the supersession rather than having to infer it from
          // an absence: the row is `measured`, and the literal that used to be displayed
          // under it is still inspectable in a debugger and in the JSON export.
          //
          // Stamped HERE because this is the only merge point that has both the framework
          // id and the control id in scope, and the recovered catalog is keyed on the pair —
          // control ids are framework-local, so a flat lookup would cross-apply one
          // framework's literal onto another's row.
          const seededStatus = seededVerdictFor(fw.id, ctrl.id) ?? undefined;
          // THE OTHER FOUR LITERALS, QUARANTINED. `status` was the only field the seeded
          // apparatus ever covered; the catalog also authors evidence, owner, lastReviewed
          // and dueDate on the same rows, and the two merges below used to fall BACK to
          // them with `||` whenever the backend field was absent. See the block on
          // `ComplianceControl` in ./mockData for the shipped consequence — a hand-authored
          // evidence string and owner inside a solid emerald card, counted as measured and
          // exported under Provenance="Measured".
          //
          // Stamped on BOTH arms and the raw fields cleared on both, so there is exactly
          // one place a catalog literal can live and `bucketOf` decides whether it shows.
          const quarantined = {
            seededEvidence: ctrl.evidence,
            seededOwner: ctrl.owner,
            seededLastReviewed: ctrl.lastReviewed,
            seededDueDate: ctrl.dueDate,
            evidence: undefined,
            owner: undefined,
            lastReviewed: undefined,
            dueDate: undefined,
          };
          const att = attestations.get(attestationKey(fw.id, ctrl.id));
          if (att) {
            return {
              ...ctrl,
              ...quarantined,
              seededStatus,
              status: mapApiStatusToMock(att.status),
              // From the backend record ALONE. `?? undefined` and not `|| ctrl.X`: the
              // absence of a backend field is the absence of a measurement, and the
              // catalog literal is not a stand-in for one. An empty-string note from the
              // backend is also not evidence, hence the `|| undefined` on notes only.
              evidence: att.notes || undefined,
              owner: att.owner || undefined,
              lastReviewed: att.last_reviewed?.split('T')[0] || undefined,
              dueDate: att.due_date?.split('T')[0] || undefined,
              basis: 'attested' as const,
              basisSource: att.auto_detected
                ? `backend auto-detection (${att.auto_detection_source || 'source not named'})`
                : `attested by ${att.updated_by || 'unknown'}`,
              basisAt: att.updated_at,
              basisNote: att.notes || undefined,
              // Flag auto-detected controls
              ...(att.auto_detected && { autoDetected: true, autoSource: att.auto_detection_source }),
            };
          }
          return { ...ctrl, ...quarantined, seededStatus, basis: 'seeded' as const };
        }),
      })),
    }));
  }, [attestations]);

  // Derived coverage counters. Counted from the catalog and the merge result, never
  // written down: the literal that used to live in the comment above went stale the moment
  // HKMA added 20 controls, and no test could have caught it.
  const catalogControlCount = useMemo(
    () =>
      COMPLIANCE_CENTER_FRAMEWORKS.reduce(
        (n, fw) => n + fw.categories.reduce((m, cat) => m + cat.controls.length, 0),
        0
      ),
    []
  );

  const attestedControlCount = useMemo(
    () =>
      frameworks.reduce(
        (n, fw) =>
          n +
          fw.categories.reduce(
            (m, cat) => m + cat.controls.filter((c) => c.basis === 'attested').length,
            0
          ),
        0
      ),
    [frameworks]
  );

  // Attestations that landed on no catalog row. Derived by running the SAME join key the
  // merge above uses, in the opposite direction, so the two cannot disagree about what
  // "resolves" means. Counted here rather than left as a subtraction — see the doc on
  // `unresolvedAttestationCount` for why the subtraction is not equivalent.
  const unresolvedAttestationCount = useMemo(() => {
    const catalogKeys = new Set<string>();
    COMPLIANCE_CENTER_FRAMEWORKS.forEach((fw) =>
      fw.categories.forEach((cat) =>
        cat.controls.forEach((ctrl) => catalogKeys.add(attestationKey(fw.id, ctrl.id))),
      ),
    );
    let unresolved = 0;
    attestations.forEach((att) => {
      if (!catalogKeys.has(attestationKey(att.framework_id, att.control_id))) unresolved += 1;
    });
    return unresolved;
  }, [attestations]);

  // Update a control's status
  const updateStatus = useCallback(
    async (frameworkId: string, controlId: string, status: ControlStatus, notes?: string) => {
      const key = attestationKey(frameworkId, controlId);

      // Optimistic update
      const existing = attestations.get(key);
      const optimistic: ControlAttestation = existing
        ? { ...existing, status, notes: notes ?? existing.notes, updated_at: new Date().toISOString() }
        : {
            control_id: controlId,
            framework_id: frameworkId,
            status,
            notes,
            evidence: [],
            auto_detected: false,
            updated_at: new Date().toISOString(),
            // 'unknown' rather than 'user' because that is what the server will actually
            // store: the route resolves attribution from the x-user-email header and
            // falls back to 'unknown', and we deliberately no longer send an updated_by
            // param. An optimistic row that guesses a different value than the write it
            // is predicting would flicker to the real one a moment later, and 'user'
            // named nobody in the first place.
            updated_by: 'unknown',
          };

      setAttestations((prev) => new Map(prev).set(key, optimistic));

      try {
        const update: ControlAttestationUpdate = { status, notes };
        const result = await complianceApi.updateAttestation(frameworkId, controlId, update);
        setAttestations((prev) => new Map(prev).set(key, result));
      } catch (err) {
        console.error('Failed to update attestation:', err);
        // Revert optimistic update
        if (existing) {
          setAttestations((prev) => new Map(prev).set(key, existing));
        } else {
          setAttestations((prev) => {
            const next = new Map(prev);
            next.delete(key);
            return next;
          });
        }
        throw err;
      }
    },
    [attestations]
  );

  // Add evidence
  const addEvidence = useCallback(
    async (frameworkId: string, controlId: string, evidence: EvidenceCreate): Promise<Evidence | null> => {
      try {
        const result = await complianceApi.addEvidence(frameworkId, controlId, evidence);
        // Refresh attestation to get updated evidence list
        const updated = await complianceApi.getAttestation(frameworkId, controlId);
        const key = attestationKey(frameworkId, controlId);
        setAttestations((prev) => new Map(prev).set(key, updated));
        return result;
      } catch (err) {
        console.error('Failed to add evidence:', err);
        return null;
      }
    },
    []
  );

  // Run auto-detection
  const runAutoDetection = useCallback(async (): Promise<AutoDetectionResult[]> => {
    try {
      const results = await complianceApi.runAutoDetection();
      setAutoDetectionResults(results);
      // Refresh attestations to reflect auto-detected changes
      await refresh();
      return results;
    } catch (err) {
      console.error('Auto-detection failed:', err);
      return [];
    }
  }, [refresh]);

  // Get single attestation
  const getAttestation = useCallback(
    (frameworkId: string, controlId: string): ControlAttestation | undefined => {
      return attestations.get(attestationKey(frameworkId, controlId));
    },
    [attestations]
  );

  return {
    posture,
    loading,
    error,
    live,
    frameworks,
    attestations,
    autoDetectionResults,
    catalogControlCount,
    storedAttestationCount: attestations.size,
    attestedControlCount,
    unresolvedAttestationCount,
    refresh,
    updateStatus,
    addEvidence,
    runAutoDetection,
    getAttestation,
  };
}

// ──────────── The four quarantined catalog fields, at render time ────────────

/** Where a rendered control field's value came from. */
export type ControlFieldProvenance = 'measured' | 'illustrative' | 'absent';

export interface ControlDisplayField {
  /** `undefined` when `provenance` is `'absent'`. */
  value: string | undefined;
  provenance: ControlFieldProvenance;
}

export interface ControlDisplayFields {
  evidence: ControlDisplayField;
  owner: ControlDisplayField;
  lastReviewed: ControlDisplayField;
  dueDate: ControlDisplayField;
  /** True when at least one of the four displays a catalog literal. */
  anyIllustrative: boolean;
}

/** The subset of a control this resolver reads. Structural, so tests need no catalog row. */
export interface ControlDisplayInput extends ControlProvenance {
  evidence?: string;
  owner?: string;
  lastReviewed?: string;
  dueDate?: string;
  seededEvidence?: string;
  seededOwner?: string;
  seededLastReviewed?: string;
  seededDueDate?: string;
}

/**
 * Resolve evidence / owner / lastReviewed / dueDate for display, with provenance.
 *
 * THE RULE, and it is a biconditional so it can be checked against the screen:
 * a catalog literal is displayed IF AND ONLY IF `bucketOf(control) !== 'measured'`, and
 * when it is displayed it is labelled `Illustrative`.
 *
 * The defect this replaces was a one-line `||` at each of two merge points:
 * `evidence: att.notes || ctrl.evidence`. Setting a control to Compliant from the row
 * dropdown sends `{status, notes}` only, so `owner` is None server-side — and the row then
 * rendered the catalog's hand-authored owner and evidence inside a SOLID EMERALD card,
 * counted into `basis.backed` under the Measured Coverage Live badge, and exported with
 * Provenance="Measured" in the CSV column headed "ONLY THESE ARE EVIDENCE".
 *
 * Note which direction the test goes: `measured` is decided by the BACKEND FIELD being
 * present, not by the bucket. A measured row whose evaluator supplied no evidence string
 * reports `absent` — NOT the catalog literal, and not an empty measured claim either.
 */
export function controlDisplayFields(control: ControlDisplayInput): ControlDisplayFields {
  const measuredRow = bucketOf(control) === 'measured';

  const resolve = (backend: string | undefined, seeded: string | undefined): ControlDisplayField => {
    const b = backend?.trim();
    if (b) return { value: b, provenance: 'measured' };
    const s = measuredRow ? undefined : seeded?.trim();
    if (s) return { value: s, provenance: 'illustrative' };
    return { value: undefined, provenance: 'absent' };
  };

  const fields = {
    evidence: resolve(control.evidence, control.seededEvidence),
    owner: resolve(control.owner, control.seededOwner),
    lastReviewed: resolve(control.lastReviewed, control.seededLastReviewed),
    dueDate: resolve(control.dueDate, control.seededDueDate),
  };
  return {
    ...fields,
    anyIllustrative: Object.values(fields).some(f => f.provenance === 'illustrative'),
  };
}
