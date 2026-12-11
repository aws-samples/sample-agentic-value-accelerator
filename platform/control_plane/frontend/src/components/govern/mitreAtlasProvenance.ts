/**
 * mitreAtlasProvenance — what AVA's MITRE ATLAS mapping actually cites, and what it
 * used to claim.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * AVA's ATLAS catalog numbered its 12 tactics `AML.TA0001` through `AML.TA0012`
 * sequentially, and its technique citations `AML.T0000` through `AML.T0058`
 * sequentially, while the framework description asserted alignment to
 * "official MITRE ATLAS Navigator (atlas.mitre.org)".
 *
 * Neither sequence is ATLAS's. Published ATLAS ids are NOT contiguous, and the two
 * oldest tactics sort BEFORE Reconnaissance:
 *
 *   - `AML.TA0000` is AI Model Access and `AML.TA0001` is AI Attack Adaptation.
 *     Reconnaissance — which any lifecycle ordering puts first — is `AML.TA0002`.
 *   - Of 120 top-level technique ids spanning AML.T0000..AML.T0134, fifteen numbers
 *     in that range are not issued at all.
 *
 * The contiguity was itself the proof of fabrication. The consequences were worse than
 * cosmetic, in two ways:
 *
 * 1. CROSS-WIRED JOIN. `MitreAtlasView.tsx` already held the CORRECT tactic ids and
 *    joined to the catalog by extracting `(AML.TAxxxx)` out of the category name. Because
 *    the catalog's ids were shifted by one for five tactics and scrambled for two more,
 *    the join silently matched the wrong rows: the tactic card captioned
 *    "Reconnaissance" rendered Resource Development's control counts, "Initial Access"
 *    rendered AI Model Access's, "Exfiltration" rendered AI Attack Adaptation's, and
 *    "Impact" rendered Exfiltration's. `AI Model Access` matched nothing and rendered a
 *    red 0/0 "gap" that no control had measured.
 *
 * 2. PLAUSIBLE-AND-WRONG, not merely invalid. Every mis-keyed id was a REAL ATLAS id
 *    naming a DIFFERENT tactic, so nothing looked broken. AVA's "Impact (AML.TA0012)"
 *    collided with the real Privilege Escalation; its "ML Model Access (AML.TA0004)"
 *    with the real Initial Access; its "ML Attack Staging (AML.TA0010)" with the real
 *    Exfiltration. An id that 404s gets noticed; an id that resolves to the wrong page
 *    does not.
 *
 * The technique citations had the same shape, and their origin is visible in the data:
 * the control LABELS are mostly recognisable paraphrases of real ATLAS technique names,
 * but the numbers attached to them were assigned sequentially rather than looked up. So
 * "Craft adversarial data detection" cited `AML.T0027`, a number ATLAS has never issued,
 * when Craft Adversarial Data is `AML.T0043`.
 *
 * WHAT WAS CHECKED
 * ----------------
 * Fetched 2026-10-23. `https://atlas.mitre.org/` is a client-rendered single-page app,
 * so its HTML carries no tactic or technique data; the authoritative machine-readable
 * publication behind it is MITRE's own `mitre-atlas/atlas-data` distribution:
 *
 *   https://atlas.mitre.org/                                                          (HTTP 200, SPA shell only)
 *   https://atlas.mitre.org/data/ATLAS.yaml                                           (HTTP 404)
 *   https://raw.githubusercontent.com/mitre-atlas/atlas-data/main/dist/ATLAS.yaml      (HTTP 200, header declares itself DEPRECATED)
 *   https://raw.githubusercontent.com/mitre-atlas/atlas-data/main/dist/ATLAS-latest.yaml    -> `v6/ATLAS-latest.yaml`
 *   https://raw.githubusercontent.com/mitre-atlas/atlas-data/main/dist/v6/ATLAS-latest.yaml -> `ATLAS-2026.09.yaml`
 *   https://raw.githubusercontent.com/mitre-atlas/atlas-data/main/dist/v6/ATLAS-2026.09.yaml (HTTP 200, the version used here)
 *
 * The deprecated flat `dist/ATLAS.yaml` is ATLAS 5.6.0 and is the trap here: it is the
 * first result for an obvious URL guess, it parses, and it still carries AML.TA0001 under
 * the OLD name "AI Attack Staging". Every id and name in this module comes from
 * `dist/v6/ATLAS-2026.09.yaml`, which self-describes as `format-version: 6.0.0`,
 * `version: '2026.09'`, `modified-date: '2026-09-15'`.
 *
 * WHAT IS AVA'S AND NOT ATLAS'S
 * -----------------------------
 * The 74 control statements are AVA's. ATLAS publishes adversary tactics, techniques and
 * mitigations; it does not publish a control checklist, and it does not assess anyone. A
 * label like "LLM jailbreak prevention" is AVA's control; `AML.T0054 LLM Jailbreak` is the
 * ATLAS technique it defends against. The statuses, owners, evidence strings and due dates
 * are seeded demo data, which is why every ATLAS surface carries a `MockDataBadge`.
 *
 * AVA's 13th category is not an ATLAS tactic at all and is now labelled as AVA-defined.
 */

/** The exact ATLAS publication every id and name in this module was verified against. */
export const ATLAS_SOURCE_URL = 'https://atlas.mitre.org/';

export const ATLAS_DATA_URL =
  'https://raw.githubusercontent.com/mitre-atlas/atlas-data/main/dist/v6/ATLAS-2026.09.yaml';

export const ATLAS_VERIFIED_VERSION = 'v6, collection 2026.09 (modified 2026-09-15)';

export const ATLAS_TACTIC_IDS_VERIFIED_AGAINST =
  'MITRE ATLAS v6, collection 2026.09. atlas.mitre.org is a single-page app and serves no ' +
  'tactic data in its HTML; the ids here come from MITRE’s own atlas-data distribution, ' +
  'NOT from the deprecated flat dist/ATLAS.yaml (5.6.0), which still carries the old name ' +
  'for AML.TA0001.';

/** ATLAS publishes 16 tactics. AVA maps controls to 12 of them. */
export const ATLAS_PUBLISHED_TACTIC_COUNT = 16;
export const AVA_MAPPED_TACTIC_COUNT = 12;

/**
 * The re-key, recorded in full. A silent re-key of 74 controls would be unreviewable, so
 * every row is here with the id AVA used to assert and the published id it now uses.
 *
 * Five tactics were already correct by coincidence — Execution, Persistence, Defense
 * Evasion, Discovery and Collection sit at the same number in both schemes. The claim
 * that "all 12 were mis-keyed" overstated it; seven were.
 */
export const ATLAS_TACTIC_REKEY: ReadonlyArray<{
  avaLabelBefore: string;
  idBefore: string;
  idAfter: string;
  nameAfter: string;
  changed: boolean;
  /** What the id AVA used to assert actually names in published ATLAS. */
  idBeforeActuallyNames: string;
}> = [
  { avaLabelBefore: 'Reconnaissance', idBefore: 'AML.TA0001', idAfter: 'AML.TA0002', nameAfter: 'Reconnaissance', changed: true, idBeforeActuallyNames: 'AI Attack Adaptation' },
  { avaLabelBefore: 'Resource Development', idBefore: 'AML.TA0002', idAfter: 'AML.TA0003', nameAfter: 'Resource Development', changed: true, idBeforeActuallyNames: 'Reconnaissance' },
  { avaLabelBefore: 'Initial Access', idBefore: 'AML.TA0003', idAfter: 'AML.TA0004', nameAfter: 'Initial Access', changed: true, idBeforeActuallyNames: 'Resource Development' },
  { avaLabelBefore: 'ML Model Access', idBefore: 'AML.TA0004', idAfter: 'AML.TA0000', nameAfter: 'AI Model Access', changed: true, idBeforeActuallyNames: 'Initial Access' },
  { avaLabelBefore: 'Execution', idBefore: 'AML.TA0005', idAfter: 'AML.TA0005', nameAfter: 'Execution', changed: false, idBeforeActuallyNames: 'Execution' },
  { avaLabelBefore: 'Persistence', idBefore: 'AML.TA0006', idAfter: 'AML.TA0006', nameAfter: 'Persistence', changed: false, idBeforeActuallyNames: 'Persistence' },
  { avaLabelBefore: 'Defense Evasion', idBefore: 'AML.TA0007', idAfter: 'AML.TA0007', nameAfter: 'Defense Evasion', changed: false, idBeforeActuallyNames: 'Defense Evasion' },
  { avaLabelBefore: 'Discovery', idBefore: 'AML.TA0008', idAfter: 'AML.TA0008', nameAfter: 'Discovery', changed: false, idBeforeActuallyNames: 'Discovery' },
  { avaLabelBefore: 'Collection', idBefore: 'AML.TA0009', idAfter: 'AML.TA0009', nameAfter: 'Collection', changed: false, idBeforeActuallyNames: 'Collection' },
  { avaLabelBefore: 'ML Attack Staging', idBefore: 'AML.TA0010', idAfter: 'AML.TA0001', nameAfter: 'AI Attack Adaptation', changed: true, idBeforeActuallyNames: 'Exfiltration' },
  { avaLabelBefore: 'Exfiltration', idBefore: 'AML.TA0011', idAfter: 'AML.TA0010', nameAfter: 'Exfiltration', changed: true, idBeforeActuallyNames: 'Impact' },
  { avaLabelBefore: 'Impact', idBefore: 'AML.TA0012', idAfter: 'AML.TA0011', nameAfter: 'Impact', changed: true, idBeforeActuallyNames: 'Privilege Escalation' },
];

/**
 * ATLAS renamed AML.TA0001 from "AI Attack Staging" to "AI Attack Adaptation" on
 * 2026-08-31. The id did not change. Recorded because the deprecated 5.6.0 distribution
 * still carries the old name, so a future reader checking the obvious URL will see a
 * conflict and should trust 2026.09.
 */
export const ATLAS_TA0001_RENAMED =
  'AML.TA0001 was renamed from "AI Attack Staging" to "AI Attack Adaptation" in ATLAS, ' +
  'modified-date 2026-08-31. The id is unchanged.';

/**
 * ATLAS tactics AVA maps no controls to. Reported as a coverage gap, NOT filled in:
 * inventing controls to square a count would be the same defect in the other direction.
 */
export const ATLAS_TACTICS_NOT_COVERED: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'AML.TA0012', name: 'Privilege Escalation' },
  { id: 'AML.TA0013', name: 'Credential Access' },
  { id: 'AML.TA0014', name: 'Command and Control' },
  { id: 'AML.TA0015', name: 'Lateral Movement' },
];

/**
 * AVA's 13th catalog category. It is not an ATLAS tactic and has no AML.TAxxxx id; it is
 * now named so on the surface rather than sitting unlabelled among twelve that are.
 * Same treatment as CRI's 274-vs-230 split: the instrument's shape and AVA's are stated
 * separately rather than blended.
 */
export const ATLAS_AVA_DEFINED_CATEGORY =
  'LLM/GenAI-Specific Controls (AVA-defined) is AVA’s own grouping of 6 controls. It is ' +
  'NOT an ATLAS tactic and deliberately carries no AML.TAxxxx id. ATLAS covers LLM and ' +
  'agent behaviour inside its existing tactics (AML.T0051 LLM Prompt Injection sits under ' +
  'Execution, AML.T0054 LLM Jailbreak under Defense Evasion), so it issues no separate ' +
  '"LLM-specific" tactic.';

/** The 74 control statements are AVA's, not an ATLAS publication. */
export const ATLAS_CONTROL_DECOMPOSITION_IS_AVA =
  'ATLAS publishes adversary tactics, techniques and mitigations — not a control ' +
  'checklist, and no assessment of anyone. AVA’s 74 control statements across 12 ATLAS ' +
  'tactics plus 1 AVA-defined category are AVA’s decomposition. Where a control cites ' +
  'an AML.Txxxx id, the id and name are ATLAS’s; the control statement, status, owner ' +
  'and evidence are AVA’s and are seeded demo data.';

/**
 * Technique citations that were REMOVED rather than repointed.
 *
 * An unverifiable claim is removed or recorded, never hedged — so these are not
 * re-pointed at a best guess. Each row names a control whose label does not correspond to
 * exactly one published ATLAS technique, so no honest id exists to cite. The control
 * statement itself is kept; only the false citation is gone.
 *
 * Four of these are worth naming as a class: "Spearphishing attachment", "Indicator
 * removal", "Network service scanning" and "Data from cloud storage" are all MITRE
 * ATT&CK concepts (T1566.001, T1070, T1046, T1530) that ATLAS does not re-issue under an
 * AML.T number. Citing them as ATLAS was a category error, not a typo.
 */
export const ATLAS_REMOVED_TECHNIQUE_CITATIONS: ReadonlyArray<{
  controlId: string;
  citedBefore: string;
  reason: string;
}> = [
  { controlId: 'ATLAS-REC-1', citedBefore: 'AML.T0000', reason: 'Label matches no single ATLAS technique; AML.T0000 is Search Open Technical Databases.' },
  { controlId: 'ATLAS-REC-2', citedBefore: 'AML.T0001', reason: 'Label matches no single ATLAS technique; AML.T0001 is Search Open AI Vulnerability Analysis.' },
  { controlId: 'ATLAS-REC-3', citedBefore: 'AML.T0002', reason: 'Label matches no single ATLAS technique; AML.T0002 is Acquire Public AI Artifacts.' },
  { controlId: 'ATLAS-REC-4', citedBefore: 'AML.T0003', reason: 'Label matches no single ATLAS technique; AML.T0003 is Search Victim-Owned Websites.' },
  { controlId: 'ATLAS-REC-5', citedBefore: 'AML.T0004', reason: 'Label matches no single ATLAS technique; AML.T0004 is Search Application Repositories.' },
  { controlId: 'ATLAS-RES-6', citedBefore: 'AML.T0018', reason: 'ATLAS issues no "Backdoor AI Model" technique; the nearest are AML.T0018 Manipulate AI Model and AML.T0043.004 Insert Backdoor Trigger, neither an unambiguous match under Resource Development.' },
  { controlId: 'ATLAS-IA-4', citedBefore: 'AML.T0009', reason: 'AML.T0009 is not issued by ATLAS. "Spearphishing attachment" is ATT&CK T1566.001; ATLAS issues only AML.T0052 Phishing with social-engineering and deepfake subtechniques.' },
  { controlId: 'ATLAS-IA-7', citedBefore: 'AML.T0011', reason: 'Label matches no single ATLAS technique; AML.T0011 is User Execution.' },
  { controlId: 'ATLAS-AMA-4', citedBefore: 'AML.T0043', reason: 'AML.T0043 is Craft Adversarial Data. ATLAS’s AML.T0120 AI Artifact Repository is a command-and-control channel, not registry access control.' },
  { controlId: 'ATLAS-PER-2', citedBefore: 'AML.T0017', reason: 'ATLAS issues no "Backdoor AI Model" technique; AML.T0017 is Develop Capabilities.' },
  { controlId: 'ATLAS-PER-3', citedBefore: 'AML.T0016', reason: 'ATLAS issues no "Modify ML Pipeline" technique; AML.T0016 is Obtain Capabilities.' },
  { controlId: 'ATLAS-DEV-4', citedBefore: 'AML.T0021', reason: 'AML.T0021 is Establish Accounts. "Adversarial example detection" is not a distinct ATLAS technique.' },
  { controlId: 'ATLAS-DEV-5', citedBefore: 'AML.T0045', reason: 'AML.T0045 is not issued by ATLAS. "Indicator Removal" is ATT&CK T1070.' },
  { controlId: 'ATLAS-DIS-6', citedBefore: 'AML.T0047', reason: 'AML.T0047 is AI-Enabled Product or Service. "Network service scanning" is ATT&CK T1046.' },
  { controlId: 'ATLAS-COL-3', citedBefore: 'AML.T0049', reason: 'AML.T0049 is Exploit Public-Facing Application. "Data from Cloud Storage" is ATT&CK T1530.' },
  { controlId: 'ATLAS-EXF-2', citedBefore: 'AML.T0033', reason: 'AML.T0033 is not issued by ATLAS, and ATLAS issues no "Extract Training Data" technique.' },
];

/**
 * Technique ids AVA cited that MITRE has never issued. Kept as a standing check: these
 * are exactly the gaps in ATLAS's real numbering, which is how the sequential fabrication
 * was detected. If a future edit reintroduces any of them, it has guessed again.
 */
export const ATLAS_NEVER_ISSUED_TECHNIQUE_IDS: ReadonlyArray<string> = [
  'AML.T0009', 'AML.T0019', 'AML.T0022', 'AML.T0023', 'AML.T0026', 'AML.T0027',
  'AML.T0028', 'AML.T0030', 'AML.T0032', 'AML.T0033', 'AML.T0038', 'AML.T0039',
  'AML.T0045', 'AML.T0058',
];

/** Counts for the citation sweep, so a reviewer can confirm nothing was quietly dropped. */
export const ATLAS_TECHNIQUE_CITATION_AUDIT = {
  citedBefore: 62,
  keptUnchanged: 9,
  repointed: 37,
  removed: 16,
  /** Every surviving citation resolves to a real id in ATLAS 2026.09. */
  remaining: 46,
} as const;

export const ATLAS_PROVENANCE_NOTE =
  'Tactic and technique ids verified against MITRE ATLAS v6, collection 2026.09. ATLAS ids ' +
  'are not contiguous: AML.TA0000 is AI Model Access and AML.TA0001 is AI Attack ' +
  'Adaptation, both sorting before AML.TA0002 Reconnaissance. Do not renumber them into a ' +
  'sequence. AVA maps controls to 12 of the 16 published tactics; the 13th catalog ' +
  'category is AVA-defined and is not an ATLAS tactic.';

/** Claims the product used to make that the primary source refutes. */
export const ATLAS_REFUTED_CLAIMS: ReadonlyArray<{ claim: string; correction: string }> = [
  {
    claim: 'Tactics numbered AML.TA0001 through AML.TA0012 sequentially.',
    correction: 'ATLAS issues AML.TA0000..AML.TA0015 with Reconnaissance at AML.TA0002. Seven of AVA’s twelve were mis-keyed, each onto a real id naming a different tactic.',
  },
  {
    claim: 'Technique citations numbered AML.T0000 through AML.T0058 contiguously.',
    correction: 'ATLAS issues 120 top-level technique ids across AML.T0000..AML.T0134 with fifteen numbers in that range never issued. Fourteen of the ids AVA cited do not exist.',
  },
  {
    claim: '"Covers all 12 ATLAS tactics ... aligned to official MITRE ATLAS Navigator".',
    correction: 'ATLAS publishes 16 tactics. AVA covers 12, and one of its 13 categories is not an ATLAS tactic at all.',
  },
  {
    claim: 'The tactic named "ML Model Access", and "ML Attack Staging".',
    correction: 'ATLAS renamed these to AI Model Access (AML.TA0000) and AI Attack Adaptation (AML.TA0001); the "ML" spellings are retired.',
  },
];
