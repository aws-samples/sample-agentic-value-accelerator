/**
 * Who owns an SSM document: this account, or AWS?
 *
 * Extracted into its own module rather than left in `RunbookCenter.tsx` for the reason every
 * other `*Derive.ts` in this folder exists: vitest here has no jsdom, so a test that imports
 * a component module pulls in React and recharts at import time. The predicate is the part
 * worth asserting, so it lives where it can be asserted.
 *
 * THE DEFECT THIS SERVES (D8)
 * ---------------------------
 * Measured 2026-10-24: the Runbooks tab led with `SSM DOCUMENTS 250` and
 * `NEVER EXECUTED (7D) 249`, where 249 of the 250 are the `AWS-*` / `AWSSupport-*` /
 * `AmazonCloudWatch-*` library that ships with every AWS account. Both numbers were
 * arithmetically right and operationally meaningless: they describe Amazon's catalog, and
 * they sat where an operator reads "our runbooks are untested".
 */

/** The fields this predicate needs. Structural, so it accepts an `SsmRunbookDoc`. */
export interface SsmDocOwnership {
  owner?: string | null;
  name?: string;
}

/**
 * AWS-owned document name prefixes, consulted ONLY when the payload states no owner.
 *
 * Not a guess at the general case: these are the families AWS actually publishes - `AWS-*`
 * (the core library), `AWSSupport-*` and `AWSPremiumSupport-*` (support automations), and
 * the `Amazon*` service-agent documents. It exists so a backend older than the `owner`
 * field degrades to the previous behaviour rather than declaring 249 Amazon documents to be
 * this account's untested runbooks.
 */
export const AWS_OWNED_DOC_PREFIXES = [
  'AWS-',
  'AWSSupport-',
  'AWSPremiumSupport-',
  'AmazonCloudWatch-',
  'AmazonInspector',
];

/**
 * Is this SSM document part of the AWS-published library rather than this account's own?
 *
 * `owner === 'Amazon'` is the real answer and it is what the backend sends. `_fetch_ssm_runbooks`
 * paginates `list_documents` once per owner in `("Self", "Amazon")` with an explicit
 * `Filters=[{"Key": "Owner", ...}]`, and forwards `owner=mask_account_id(d["Owner"])`. So an
 * Amazon document arrives as the literal `'Amazon'` (no digits, nothing to mask) and one of
 * ours arrives as the masked `'************'` - which is why `owner` can never be compared
 * against an account id, and does not need to be: the negation of `'Amazon'` is sufficient
 * when those are the only two owners requested.
 *
 * Note the ordering: a STATED owner ALWAYS wins. The prefix list is reached only when
 * `owner` is absent, so this cannot misclassify a document AWS has told us is ours - even
 * one this account happened to name `AWS-Something`.
 */
export function isAwsOwnedSsmDoc(doc: SsmDocOwnership): boolean {
  if (doc.owner) return doc.owner === 'Amazon';
  const name = doc.name ?? '';
  return AWS_OWNED_DOC_PREFIXES.some(prefix => name.startsWith(prefix));
}
