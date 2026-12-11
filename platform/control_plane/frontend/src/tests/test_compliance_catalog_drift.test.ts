/**
 * The frontend catalog and the backend's copy of it must not be able to drift apart.
 *
 * THE DEFECT THIS FILE EXISTS FOR
 * ------------------------------
 * The Compliance Center had two hand-maintained control catalogs:
 *
 *   - `COMPLIANCE_CENTER_FRAMEWORKS` in components/govern/mockData.ts — 15 frameworks, 826
 *     controls with ids, labels and section citations. The checklist a user reads, and the
 *     source of the `control_id` an attestation is stored under.
 *   - `FRAMEWORK_META` in backend/src/api/routes/govern_compliance.py — the same 15
 *     framework ids again, with `total_controls` as integer literals totalling 301.
 *
 * They disagreed on counts (`nist-ai-rmf` 15 vs 62, `cri-fs-ai-rmf` 45 vs 274) and on
 * control IDS. `total_controls` is the denominator of the API's coverage and posture
 * percentages, so the Govern module reported two different estate sizes for one estate and
 * which number a card showed moved with provenance rather than with the estate.
 *
 * The frontend catalog is now the single source of truth. `scripts/generate-compliance-catalog.mjs`
 * derives the backend's artifact from it; this test is the gate that makes the derivation
 * mandatory. Editing mockData.ts without regenerating fails HERE, which is the whole point:
 * the previous arrangement had nothing that could fail.
 *
 * The companion half lives at backend/tests/test_govern_compliance_catalog.py, which proves
 * the backend derives `FRAMEWORK_META` from the artifact rather than from literals, that no
 * framework id lost its attestation write gate, and that every control id the auto-detector
 * writes exists in the catalog.
 *
 * Deliberately a STRING comparison, not a deep-equal: the artifact's byte content is the
 * contract (two-space indent, trailing newline), and a deep-equal would wave through a
 * reordering that makes every future diff unreadable.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildComplianceCatalog,
  serializeComplianceCatalog,
  COMPLIANCE_CATALOG_SCHEMA_VERSION,
  COMPLIANCE_CATALOG_ARTIFACT_PATH,
  COMPLIANCE_CATALOG_REGEN_COMMAND,
} from '../components/govern/complianceCatalogSource';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';

// <repo>/platform/control_plane/frontend/src/tests -> <repo>
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const ARTIFACT = resolve(REPO_ROOT, COMPLIANCE_CATALOG_ARTIFACT_PATH);

function countCatalogControls(): number {
  return COMPLIANCE_CENTER_FRAMEWORKS.reduce(
    (n, fw) => n + fw.categories.reduce((m, cat) => m + cat.controls.length, 0),
    0
  );
}

describe('compliance catalog anti-drift', () => {
  it('resolves the generated artifact where both sides agree it lives', () => {
    // A path that stopped resolving would make every assertion below throw rather than
    // pass vacuously, but the failure would read as a mystery. Say it plainly instead.
    expect(existsSync(ARTIFACT), `generated catalog missing at ${ARTIFACT}`).toBe(true);
  });

  it('the committed artifact is byte-identical to a fresh derivation', () => {
    const expected = serializeComplianceCatalog(buildComplianceCatalog());
    const actual = readFileSync(ARTIFACT, 'utf8');

    if (actual !== expected) {
      const onDisk = JSON.parse(actual) as { framework_count: number; control_count: number };
      const fresh = JSON.parse(expected) as { framework_count: number; control_count: number };
      throw new Error(
        `${COMPLIANCE_CATALOG_ARTIFACT_PATH} is STALE: COMPLIANCE_CENTER_FRAMEWORKS has ` +
          `changed since it was generated (on disk: ${onDisk.framework_count} frameworks / ` +
          `${onDisk.control_count} controls; now: ${fresh.framework_count} / ` +
          `${fresh.control_count}). The backend's attestation write gate and every coverage ` +
          `denominator read from that file, so regenerate it:\n  ${COMPLIANCE_CATALOG_REGEN_COMMAND}`
      );
    }
    expect(actual).toBe(expected);
  });

  it('the derivation is deterministic', () => {
    // If it were not, a failure above could not distinguish "mockData changed" from "the
    // generator ran twice and disagreed with itself", which would make the gate useless.
    expect(serializeComplianceCatalog(buildComplianceCatalog())).toBe(
      serializeComplianceCatalog(buildComplianceCatalog())
    );
  });

  it('the artifact counts the same controls the UI counts', () => {
    // The number the Compliance Center quotes as its checklist size and the number the
    // backend divides by are now one number. Counted on both sides, never written down:
    // the literal that used to live in a comment went stale the moment HKMA added 20.
    const artifact = JSON.parse(readFileSync(ARTIFACT, 'utf8'));
    expect(artifact.control_count).toBe(countCatalogControls());
    expect(artifact.framework_count).toBe(COMPLIANCE_CENTER_FRAMEWORKS.length);
    expect(artifact.schema_version).toBe(COMPLIANCE_CATALOG_SCHEMA_VERSION);
    // Non-vacuity: every equality above holds for an empty catalog too.
    expect(artifact.control_count).toBeGreaterThan(100);
    expect(artifact.framework_count).toBeGreaterThan(1);
  });

  it('exports every framework id, so none can lose its attestation write gate', () => {
    // FRAMEWORK_META membership is what the backend's attestation PUT checks. A framework
    // the UI renders but the artifact omits would 404 every attestation written from it.
    const artifact = JSON.parse(readFileSync(ARTIFACT, 'utf8'));
    expect(artifact.frameworks.map((fw: { id: string }) => fw.id)).toEqual(
      COMPLIANCE_CENTER_FRAMEWORKS.map((fw) => fw.id)
    );
  });

  it('exports every control id, so no attestation key can become unreachable', () => {
    const artifact = JSON.parse(readFileSync(ARTIFACT, 'utf8'));
    const exported = new Set<string>(
      artifact.frameworks.flatMap((fw: { id: string; categories: { controls: { id: string }[] }[] }) =>
        fw.categories.flatMap((cat) => cat.controls.map((c) => `${fw.id}#${c.id}`))
      )
    );
    const missing = COMPLIANCE_CENTER_FRAMEWORKS.flatMap((fw) =>
      fw.categories.flatMap((cat) =>
        cat.controls.map((c) => `${fw.id}#${c.id}`).filter((k) => !exported.has(k))
      )
    );
    expect(missing).toEqual([]);
  });

  it('carries NO control statuses into the backend', () => {
    // HONESTY INVARIANT, and the reason this derivation is a projection rather than a copy.
    // Every status in mockData.ts is a seeded literal (see the `ComplianceControl`
    // docstring). Shipping one to the backend lets an API response return a seeded `pass`
    // with a server behind it, and the `measured | attested | seeded` basis would have
    // nothing left to discriminate.
    const artifact = JSON.parse(readFileSync(ARTIFACT, 'utf8'));
    const forbidden = ['status', 'evidence', 'owner', 'lastReviewed', 'dueDate', 'basis'];
    const offenders: string[] = [];
    for (const fw of artifact.frameworks) {
      for (const cat of fw.categories) {
        for (const ctrl of cat.controls) {
          for (const key of forbidden) {
            if (key in ctrl) offenders.push(`${fw.id}#${ctrl.id}.${key}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
    // And the keys it DOES carry are only the three it is allowed to.
    const keys = new Set<string>(
      artifact.frameworks.flatMap((fw: { categories: { controls: object[] }[] }) =>
        fw.categories.flatMap((cat) => cat.controls.flatMap((c) => Object.keys(c)))
      )
    );
    expect([...keys].sort()).toEqual(['id', 'label', 'section']);
  });
});
