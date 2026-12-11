/**
 * complianceCatalogSource — the one place that decides what the BACKEND learns about the
 * compliance control catalog.
 *
 * ## The defect this module exists to remove
 *
 * There used to be two hand-maintained control catalogs:
 *
 *   - `COMPLIANCE_CENTER_FRAMEWORKS` in ./mockData.ts — 15 frameworks, 826 controls, each
 *     with an id, a label, a section and a seeded status. This is the checklist a user
 *     actually reads.
 *   - `FRAMEWORK_META` in backend/src/api/routes/govern_compliance.py — the same 15
 *     framework ids, but 301 controls, written out as integer `total_controls` literals.
 *
 * They disagreed on counts (`nist-ai-rmf` 15 vs 62, `cri-fs-ai-rmf` 45 vs 274) and, worse,
 * on control IDS. `FRAMEWORK_META.total_controls` is the denominator for the API's
 * attestation coverage and posture percentages, so the Govern module reported two
 * different estate sizes at once and which one a card showed moved with PROVENANCE rather
 * than with the estate. An attestation written against a frontend control id was invisible
 * to the backend's denominator, and vice versa.
 *
 * ## The fix
 *
 * The frontend catalog is the SOURCE OF TRUTH and the backend DERIVES from it. This module
 * is the derivation: it reduces `COMPLIANCE_CENTER_FRAMEWORKS` to the structural facts the
 * backend needs, and `scripts/generate-compliance-catalog.mjs` writes the result to
 * `backend/src/data/compliance_catalog.json`, which the backend reads at import time.
 *
 * Nothing is hand-maintained on the backend side any more. `src/tests/test_compliance_catalog_drift.test.ts`
 * re-runs this derivation and compares it byte-for-byte against the committed JSON, so
 * editing mockData.ts without regenerating fails the suite.
 *
 * ## What is deliberately NOT exported to the backend
 *
 * `status`. Every one of the 826 statuses in mockData.ts is a SEEDED LITERAL (see the
 * `ComplianceControl` docstring there). Shipping them into the backend would let an API
 * response hand a caller a seeded `pass` with the authority of a server, and the honest
 * `measured | attested | seeded` basis (see ./controlBasis) would have nothing left to
 * discriminate. The backend is told which controls EXIST; it is never told how they are
 * doing. The same reasoning excludes `evidence`, `owner`, `lastReviewed` and `dueDate` —
 * all authored reference data.
 *
 * `id`, `label` and `section` are exported because they are identity and obligation text,
 * not assessment: the id is the attestation join key, the label is what the obligation
 * says, and the section is the citation into the source instrument.
 */

import { COMPLIANCE_CENTER_FRAMEWORKS, type ComplianceFramework } from './mockData';

/**
 * Bumped only when the JSON SHAPE changes, never when the control content does.
 * The backend loader refuses a version it was not written against, so a shape change
 * cannot silently half-land across the two sides.
 */
export const COMPLIANCE_CATALOG_SCHEMA_VERSION = 1;

/** Relative path, from the repo root, of the artifact this module generates. */
export const COMPLIANCE_CATALOG_ARTIFACT_PATH =
  'platform/control_plane/backend/src/data/compliance_catalog.json';

/** The command that regenerates the artifact. Quoted in the file itself and in errors. */
export const COMPLIANCE_CATALOG_REGEN_COMMAND =
  'cd platform/control_plane/frontend && node scripts/generate-compliance-catalog.mjs';

export interface CatalogControl {
  id: string;
  label: string;
  /** Citation into the source instrument. Omitted when the catalog entry has none. */
  section?: string;
}

export interface CatalogCategory {
  name: string;
  controls: CatalogControl[];
}

export interface CatalogFramework {
  id: string;
  /** Full instrument name, e.g. 'Colorado AI Act (SB 26-189)'. */
  name: string;
  /** The label the UI puts on a tab, e.g. 'Colorado AI'. */
  short_name: string;
  categories: CatalogCategory[];
}

export interface ComplianceCatalogFile {
  schema_version: number;
  /** Human-readable provenance, written into the artifact so a reader of the JSON alone
   *  can tell it is generated and find the generator. */
  generated_from: string;
  regenerate_with: string;
  /** Counted, never authored. Present so the backend can assert its own parse. */
  framework_count: number;
  control_count: number;
  frameworks: CatalogFramework[];
}

/**
 * Reduce the frontend catalog to the backend's view of it.
 *
 * Pure and total: no I/O, no clock, no randomness, so the generator and the drift test
 * produce identical output from identical input. That property is what makes the drift
 * test meaningful — if this function were not deterministic, a failure could not
 * distinguish "mockData changed" from "the generator ran on a different day".
 */
export function buildComplianceCatalog(
  frameworks: ComplianceFramework[] = COMPLIANCE_CENTER_FRAMEWORKS
): ComplianceCatalogFile {
  const out: CatalogFramework[] = frameworks.map((fw) => ({
    id: fw.id,
    name: fw.name,
    short_name: fw.shortName,
    categories: fw.categories.map((cat) => ({
      name: cat.name,
      controls: cat.controls.map((ctrl) => {
        const entry: CatalogControl = { id: ctrl.id, label: ctrl.label };
        // Conditional rather than `section: ctrl.section` so an absent section is an
        // absent KEY, not a `null`. The backend treats presence as meaningful when it
        // indexes sections, and `null` would have to be special-cased on both sides.
        if (ctrl.section !== undefined) entry.section = ctrl.section;
        return entry;
      }),
    })),
  }));

  const controlCount = out.reduce(
    (n, fw) => n + fw.categories.reduce((m, cat) => m + cat.controls.length, 0),
    0
  );

  return {
    schema_version: COMPLIANCE_CATALOG_SCHEMA_VERSION,
    generated_from: 'platform/control_plane/frontend/src/components/govern/mockData.ts (COMPLIANCE_CENTER_FRAMEWORKS)',
    regenerate_with: COMPLIANCE_CATALOG_REGEN_COMMAND,
    framework_count: out.length,
    control_count: controlCount,
    frameworks: out,
  };
}

/**
 * Serialize to the exact bytes that belong on disk.
 *
 * The drift test compares STRINGS, not parsed objects, so this function is part of the
 * contract: two-space indent and a trailing newline. Comparing strings catches a
 * reordering that a deep-equal would wave through, and key order here is the insertion
 * order above rather than sorted, so the JSON reads in the same order as the TypeScript.
 */
export function serializeComplianceCatalog(file: ComplianceCatalogFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}
