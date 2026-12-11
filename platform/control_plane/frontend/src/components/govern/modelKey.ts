/**
 * Canonical Bedrock model-id normalization — ONE implementation for the frontend.
 *
 * Three Govern surfaces had grown their own copy of this reduction (`TokenEconomics.normKey`,
 * `LiveModelInventory.normalizeKey`, `ModelMonitoring.prettyModelName`), and they disagreed:
 *
 *   - normKey produced "claudeopus48" (every separator deleted)
 *   - normalizeKey produced "claude opus 4 8" (separators -> space)
 *   - prettyModelName never handled `global.` at all, so its provider regex ate the prefix
 *     and "global.anthropic.claude-x" rendered as "anthropic.claude-x"
 *
 * The first two are supposed to join against EACH OTHER and against the same model catalog,
 * so two key shapes is a latent miss, not a style difference. They are converged here.
 *
 * ## Key shape: space-separated tokens ("claude opus 4 8")
 *
 * Chosen over the collapsed form ("claudeopus48") for two reasons:
 *   1. It preserves token boundaries. The collapsed form maps BOTH `claude-opus-4-8` and a
 *      hypothetical `claude-opus-48` onto "claudeopus48" — silently merging two models.
 *   2. It stays legible in a devtools Map dump and in a failing assertion, which matters for
 *      a key whose whole job is to make a join either work or visibly not work.
 *
 * It keeps the strictly better sub-rules from each previous copy:
 *   - provider regex `[a-z0-9]+` (from normKey) — `ai21.` is a real Bedrock provider and
 *     `[a-z]+` could not strip it, so `ai21.jamba-1-5-large-v1:0` never joined to the Cost
 *     Explorer name "Jamba 1.5 Large".
 *   - a BOUNDED 8-digit datestamp strip (from normKey) rather than `\d{6,}` — a datestamp is
 *     always YYYYMMDD, and the unbounded form risked eating version digits.
 *   - whitespace treated as a separator (from normKey) — its absence is what made the old
 *     normKey match nothing at all.
 *
 * ## Both sides of the wire
 *
 * The backend carries the same prefix list in `backend/src/core/model_id.py`; frontend and
 * backend cannot share code, so there are two lists and they are PARITY-TESTED against each
 * other in `src/tests/test_model_key.test.ts`. That drift — four backend copies missing
 * `global.` — is the root cause this module exists to close. Change one list, change both.
 */

/**
 * Cross-region inference prefixes Bedrock puts in front of a model id. MUST equal
 * `MODEL_ID_REGION_PREFIXES` in backend/src/core/model_id.py — asserted by the parity test.
 */
export const MODEL_ID_REGION_PREFIXES = ['us', 'eu', 'apac', 'us-gov', 'global'] as const;

// `us` is tried before `us-gov` and backtracks on the required '.', so order is irrelevant.
const REGION_PREFIX = new RegExp(`^(${MODEL_ID_REGION_PREFIXES.join('|')})\\.`, 'i');

// Provider segment: amazon., anthropic., meta., cohere., ai21., stability., twelvelabs. …
// Digits are required in the class for `ai21`.
//
// THE `(?=[a-z])` LOOKAHEAD IS LOAD-BEARING — do not drop it, and do not add `/i`.
//
// Bedrock model ids are lowercase (`anthropic.claude-opus-4-8`, `ai21.jamba-1-5`), but
// Cost Explorer USAGE_TYPE fragments are CamelCase with a VERSION dot
// (`Claude4.5Sonnet`, `Claude3.5Haiku`). Without the lookahead, the leading `claude4.`
// matched as a provider segment, so `Claude4.5Sonnet` reduced to `5sonnet` — and
// `Claude3.5Sonnet` reduced to `5sonnet` too. Two different models, one key: any Map
// keyed on it SILENTLY MERGED THEM, and a merge is worse than a miss because the total
// still looks plausible.
//
// Case alone cannot fix this, which is the trap: `modelJoinKey` calls `.toLowerCase()`
// BEFORE stripping, by design, so that CloudWatch ids and catalog display names can
// meet. By the time this regex runs, the CamelCase is gone. The durable discriminator is
// what FOLLOWS the dot — a real provider segment is always followed by a letter
// (`anthropic.c`, `ai21.j`, `meta.l`), whereas a version dot is followed by a digit
// (`claude4.5`). Hence the lookahead, which holds regardless of lowercasing order.
//
// CE fragments are therefore left intact, and must be grouped on their verbatim text
// rather than on a join key — see the grouping comment in finops/TokenEconomics.tsx.
const PROVIDER_PREFIX = /^[a-z0-9]+\.(?=[a-z])/;

/** Trailing API version: `-v1`, `-v2:0`. */
const API_VERSION = /-v\d+(:\d+)?$/;

/** An 8-digit datestamp, only as a WHOLE `-`/`_` segment — never a version number. */
const DATESTAMP = /[-_]\d{8}(?=[-_]|$)/g;

/** Every separator, whitespace included. */
const SEPARATORS = /[\s.:_-]+/g;

/**
 * Reduce a model id or ARN to its region-agnostic bare id, preserving case and `:version`.
 *
 *   arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-pro-v1:0
 *       -> amazon.nova-pro-v1:0
 *   global.anthropic.claude-opus-4-8  -> anthropic.claude-opus-4-8
 *   anthropic.claude-opus-4-8         -> anthropic.claude-opus-4-8
 *
 * Takes the tail after the LAST '/' — identical to the backend's `rsplit("/", 1)[-1]`.
 * Splitting on the last ':' instead would leave the string "0", which is what two of the
 * backend copies actually did.
 */
export const bareModelId = (raw: string): string =>
  raw.slice(raw.lastIndexOf('/') + 1).replace(REGION_PREFIX, '');

/** Drop the provider segment: `anthropic.claude-opus-4-8` -> `claude-opus-4-8`. */
export const stripProviderPrefix = (id: string): string => id.replace(PROVIDER_PREFIX, '');

/**
 * The canonical join key shared by CloudWatch model ids, Bedrock catalog ids/names and
 * Cost Explorer display names — three key spaces that have to meet.
 *
 *   CloudWatch     "anthropic.claude-sonnet-4-5-20250929-v1:0"  -> "claude sonnet 4 5"
 *   Catalog name   "Claude Sonnet 4.5"                          -> "claude sonnet 4 5"
 *   Cost Explorer  "Claude Sonnet 4.5"                          -> "claude sonnet 4 5"
 *
 * Only ever compare a key against another key from THIS function; the shape is an internal
 * detail and nothing persists it.
 */
export const modelJoinKey = (raw: string): string =>
  stripProviderPrefix(bareModelId(raw.toLowerCase()))
    .replace(API_VERSION, '')
    .replace(DATESTAMP, '')
    .replace(SEPARATORS, ' ')
    .trim();
