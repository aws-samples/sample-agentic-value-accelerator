/**
 * WHY NO SURFACE IN THIS PRODUCT CAN SHOW A PROMPT OR A COMPLETION.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * ONE PLACE, BECAUSE THE ALTERNATIVE IS SEVEN PLACES THAT DRIFT
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `HallucinationDetection.tsx` carried seven badges saying things like "Bedrock
 * model-invocation log capture of prompt and completion bodies" and "Per-claim source
 * verification via Bedrock Guardrails grounding". Every one read as an integration nobody
 * had got round to wiring.
 *
 * That is not what is true. MEASURED 2026-11-10 by
 * `aws bedrock get-model-invocation-logging-configuration --region us-east-1`:
 *
 *     loggingConfig.cloudWatchConfig.logGroupName   /aws/bedrock/model-invocations
 *     loggingConfig.s3Config.bucketName             bedrock-invocation-logs-<acct>-us-east-1
 *     textDataDeliveryEnabled                       FALSE
 *     imageDataDeliveryEnabled                      FALSE
 *     embeddingDataDeliveryEnabled                  FALSE
 *     videoDataDeliveryEnabled                      FALSE
 *
 * So invocation logging IS ON and is what every invocation count in this product reads. What
 * is off is CONTENT delivery: the bodies are not written anywhere. No amount of frontend or
 * backend work can surface a prompt that was never stored.
 *
 * ── WHY THAT IS A DECISION AND NOT AN OVERSIGHT ───────────────────────────────────────────
 * Content capture was switched off deliberately on 2026-10-24. The 15,290 invocation objects
 * written before that date DO hold bodies, and locking the bucket for forensic retention
 * would have made unmasked PII in them permanent. Turning it back on is a privacy decision
 * with a retention consequence, not a wiring task, which is why no code change here can or
 * should route around it.
 *
 * ── THE DISTINCTION EVERY CONSUMER MUST KEEP ──────────────────────────────────────────────
 * METADATA is available (model id, timestamps, token counts, guardrail intervention events).
 * CONTENT is not. A feature that needs to read what the model SAID is blocked; a feature
 * that needs to know THAT it said something is not. Conflating the two is how a surface comes
 * to claim it could show grounding evidence if only someone wired it.
 *
 * Import these strings. Do not restate them: this module has already had one false claim
 * about a primary source reach six rendered strings and six code comments, each author
 * copying the last, and `sr26Provenance.ts` exists for the same reason.
 */

/** The AWS setting, named exactly, so a reader can go and check it. */
export const BEDROCK_CONTENT_CAPTURE_SETTING = 'textDataDeliveryEnabled';

/**
 * The measured state of that setting. A BOOLEAN, not prose, so a consumer branches on it
 * rather than matching a sentence — and so the day it is turned on, one edit here flips
 * every surface instead of seven string rewrites.
 */
export const BEDROCK_CONTENT_CAPTURE_ENABLED = false;

/** Where the measurement came from, for a tooltip that has to be checkable. */
export const BEDROCK_CAPTURE_PROBE =
  'aws bedrock get-model-invocation-logging-configuration --region us-east-1';

/**
 * The reader-facing explanation. Used as a `MockDataBadge integration=` value, so it must
 * name a real cause rather than hand-wave, and must avoid this module's banned vocabulary.
 */
export const BEDROCK_CONTENT_NOT_CAPTURED =
  'Bedrock invocation logging is ON, but content delivery is OFF '
  + '(textDataDeliveryEnabled is false for text, image, embedding and video), so no prompt '
  + 'or completion body is stored anywhere. This cannot be wired from here: it is a privacy '
  + 'setting, switched off deliberately, and the objects written before 2026-10-24 hold '
  + 'unmasked bodies.';

/** Shorter form, for a tile whose badge sits in a tight row. */
export const BEDROCK_CONTENT_NOT_CAPTURED_SHORT =
  'Needs Bedrock content capture, which is OFF by decision (textDataDeliveryEnabled false). '
  + 'Metadata is logged; bodies are not stored.';

/**
 * METADATA IS A DIFFERENT ANSWER, and this exists so a surface can say so without implying
 * the content half is one ticket away.
 */
export const BEDROCK_METADATA_IS_AVAILABLE =
  'Invocation metadata (model id, timestamps, token counts, guardrail intervention events) '
  + 'IS logged and is what every invocation count in this product reads. Only the bodies '
  + 'are absent.';
