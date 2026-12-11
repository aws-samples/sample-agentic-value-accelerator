/**
 * THE CONTENT-CAPTURE FACT IS IMPORTED, NEVER RESTATED.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS FILE EXISTS, AND WHY IT IS MODELLED ON `test_sr26_provenance_propagation`
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `HallucinationDetection.tsx` carried seven `MockDataBadge integration=` strings describing
 * prompt/completion capture, grounding verification and blocked-response capture as
 * integrations nobody had wired. The measured truth is different and more useful: Bedrock
 * invocation logging is ON, and CONTENT delivery is OFF.
 *
 *     aws bedrock get-model-invocation-logging-configuration --region us-east-1
 *     -> textDataDeliveryEnabled: false   (also image, embedding, video)
 *
 * Measured 2026-11-10. So those panels are not one ticket away; they are behind a privacy
 * decision taken on 2026-10-24, and the objects written before it hold unmasked bodies.
 *
 * ── THE FAILURE MODE THIS DEFENDS AGAINST IS WELL EVIDENCED IN THIS REPO ──────────────────
 * A claim about SR 26-2 that was REFUTED in 2026 — it used to be asserted that the letter
 * never mentions AI, and it is NOT silent: footnote 3 of the attachment excludes generative
 * and agentic AI from scope — reached SIX rendered strings and SIX code comments, each author
 * restating what the previous one had written, and the guarding test was unfailable.
 * `sr26Provenance.ts` was the fix and `test_sr26_provenance_propagation` is what keeps it
 * fixed.
 *
 * THAT PARAGRAPH IS WORDED THE WAY IT IS ON PURPOSE. My first draft quoted the refuted
 * claim bare, and `test_sr26_provenance_propagation` went RED on this very line — correctly.
 * It scans the whole tree for the refuted phrasing and requires any line carrying it to also
 * carry a correction marker, because a good correction quotes what it supersedes and would
 * otherwise be indistinguishable from a fresh assertion of the falsehood. The gate catching
 * its own documentation is the gate working.
 *
 * A capture fact is the same shape: it is a statement about an AWS account setting that can
 * CHANGE, and seven copies of it would all be wrong the day someone flips the flag. So the
 * fact lives in one module and this asserts nothing restates it.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  BEDROCK_CAPTURE_PROBE,
  BEDROCK_CONTENT_CAPTURE_ENABLED,
  BEDROCK_CONTENT_CAPTURE_SETTING,
  BEDROCK_CONTENT_NOT_CAPTURED,
  BEDROCK_CONTENT_NOT_CAPTURED_SHORT,
  BEDROCK_METADATA_IS_AVAILABLE,
} from '../components/govern/bedrockCaptureProvenance';
import { codeOnly } from './sourceText';

const SRC = resolve(__dirname, '..');
const GOVERN = join(SRC, 'components', 'govern');
const HALLU = codeOnly(readFileSync(join(GOVERN, 'HallucinationDetection.tsx'), 'utf8'));

describe('the Bedrock content-capture fact has exactly one home', () => {
  it('publishes the setting NAME and its state as data, not as prose', () => {
    /**
     * A BOOLEAN, not a sentence. A consumer must be able to BRANCH on this, and the day the
     * flag is turned on one edit must flip every surface — where seven hand-written strings
     * would need seven rewrites and would be found one at a time.
     */
    expect(BEDROCK_CONTENT_CAPTURE_SETTING).toBe('textDataDeliveryEnabled');
    expect(BEDROCK_CONTENT_CAPTURE_ENABLED).toBe(false);
    // The probe is quoted so a reader can re-measure rather than trust this file.
    expect(BEDROCK_CAPTURE_PROBE).toContain('get-model-invocation-logging-configuration');
    expect(BEDROCK_CAPTURE_PROBE).toContain('--region us-east-1');
  });

  it('keeps METADATA and CONTENT as separate claims', () => {
    /**
     * THE DISTINCTION THAT STOPS THIS BECOMING A BLANKET EXCUSE. Invocation metadata IS
     * logged and is what every invocation count in this product reads — the 7,716 figure on
     * the comparison surface, the 9 invoked models on the lifecycle surface. Only the bodies
     * are missing.
     *
     * Without this separation, "Bedrock capture is off" would become a reason to badge any
     * invocation-derived number as unavailable, which would be false in the opposite
     * direction.
     */
    expect(BEDROCK_METADATA_IS_AVAILABLE).toContain('IS logged');
    expect(BEDROCK_METADATA_IS_AVAILABLE).toContain('Only the bodies');
    // And the blocked-content explanation names the setting, so the two cannot be read as
    // one undifferentiated "Bedrock is not connected".
    expect(BEDROCK_CONTENT_NOT_CAPTURED).toContain(BEDROCK_CONTENT_CAPTURE_SETTING);
    expect(BEDROCK_CONTENT_NOT_CAPTURED).toContain('logging is ON');
  });

  it('says it is a DECISION, not an oversight, and gives the consequence', () => {
    // A reader who thinks this is unwired will file a ticket for it. A reader who knows it
    // is a privacy decision with a retention consequence will escalate it correctly.
    expect(BEDROCK_CONTENT_NOT_CAPTURED).toContain('deliberately');
    expect(BEDROCK_CONTENT_NOT_CAPTURED).toContain('2026-10-24');
    expect(BEDROCK_CONTENT_NOT_CAPTURED).toContain('unmasked');
  });

  it('carries no em dash and no banned vocabulary, since all of it RENDERS', () => {
    /**
     * Every export here reaches a screen through `integration=` or a `title=`, so the
     * module's rendered-text rules apply to this file as if it were JSX.
     */
    const rendered = [
      BEDROCK_CONTENT_NOT_CAPTURED,
      BEDROCK_CONTENT_NOT_CAPTURED_SHORT,
      BEDROCK_METADATA_IS_AVAILABLE,
    ];
    for (const s of rendered) {
      expect(s, `em dash in a rendered string: ${s.slice(0, 40)}`).not.toMatch(/—/);
      expect(s, `banned vocabulary in: ${s.slice(0, 40)}`)
        .not.toMatch(/\b(population|spine|cadence|rungs?|inversions?|ladder|tombstones?)\b/i);
      // Non-vacuity: these are real sentences, not empty strings that pass every ban.
      expect(s.length).toBeGreaterThan(60);
    }
  });

  it('the surface IMPORTS the fact and restates none of the old strings', () => {
    /**
     * THE PROPAGATION HALF. The three badges the setting directly blocks must consume the
     * constant, and the sentences they replaced must be gone — asserted over `codeOnly`, so
     * the comment recording the change does not satisfy a ban on the thing it describes.
     */
    expect(HALLU).toContain("from './bedrockCaptureProvenance'");
    expect(HALLU).toContain('<MockDataBadge integration={BEDROCK_CONTENT_NOT_CAPTURED} />');
    expect(HALLU).toContain('<MockDataBadge integration={BEDROCK_CONTENT_NOT_CAPTURED_SHORT} />');

    // COUNTED, because a guard that must exist in three places is satisfied by any one of
    // them if you only ask `toContain` — the trap that let a sibling copy pass an agent's
    // gate earlier today.
    const consumed = (HALLU.match(/integration=\{BEDROCK_CONTENT_NOT_CAPTURED/g) ?? []);
    expect(consumed).toHaveLength(3);

    // The superseded literals, banned by name. Each implied an unwired integration.
    for (const stale of [
      'Bedrock model-invocation log capture of prompt and completion bodies',
      'Bedrock blocked-response capture via CloudWatch Logs',
      'Per-claim source verification via Bedrock Guardrails grounding',
    ]) {
      expect(HALLU, `restated: ${stale}`).not.toContain(stale);
    }

    // NON-VACUITY: the file is really being read, and still has its OTHER badges — the ones
    // this fact does not explain must not have been swept up by it.
    expect(HALLU.length).toBeGreaterThan(20000);
    expect((HALLU.match(/<MockDataBadge/g) ?? []).length).toBeGreaterThanOrEqual(6);
  });

  it('no OTHER file in the module restates the setting name', () => {
    // This walks every file under `components/govern` and reads it -- seconds of real
    // work. It crossed vitest's 5000ms default under full-suite contention while passing
    // in isolation. Fixed GLOBALLY in `vitest.config.ts` (`testTimeout: 30_000`) rather
    // than per-test: eight distinct tests across six files tripped over four runs and the
    // set differed every time, so a per-test override only records which one lost the
    // race that day. See that config for why a timeout is NO INFORMATION, not a red.
    /**
     * THE SCAN THAT MAKES "one home" TRUE rather than asserted. A second file hand-writing
     * `textDataDeliveryEnabled` is the first copy of the drift this file exists to prevent,
     * and it would look entirely reasonable in review.
     *
     * The owning module is excluded by name — it is where the string is SUPPOSED to be.
     */
    const OWNER = 'bedrockCaptureProvenance.ts';
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) { walk(p); continue; }
        if (!/\.tsx?$/.test(e.name) || e.name === OWNER) continue;
        if (codeOnly(readFileSync(p, 'utf8')).includes(BEDROCK_CONTENT_CAPTURE_SETTING)) {
          offenders.push(p.slice(GOVERN.length + 1));
        }
      }
    };
    walk(GOVERN);
    expect(offenders, 'these files restate the capture setting instead of importing it')
      .toEqual([]);
    // Non-vacuity: the walk really visited the tree and the owner really holds the string.
    expect(codeOnly(readFileSync(join(GOVERN, OWNER), 'utf8')))
      .toContain(BEDROCK_CONTENT_CAPTURE_SETTING);
  });
});
