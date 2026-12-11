/**
 * The token and tool rungs of the span ladder, on the frontend side.
 *
 * Every test here exists to defend ONE property: a token count a span did not report and
 * a token count of zero are different facts, and only the second is a measurement. The
 * two idiomatic ways to get this wrong are `Boolean(span.input_tokens)` (hides a measured
 * 0) and `span.input_tokens ?? 0` (invents one), so the suite crosses the boundary in
 * both directions rather than only testing the absent side.
 *
 * Shapes are taken from spans measured live on 2026-10-30 across 9 AgentCore runtimes.
 */
import { describe, expect, it } from 'vitest';

import {
  shouldShowRequestModel,
  spanReportedTokens,
  spanUsedCache,
} from '../components/govern/audit/AgentTraceExplorer';
import {
  applyIsReachable,
  crossCheckVerdict,
  formatUsd,
  tokenCoverageIsComplete,
} from '../components/govern/audit/AgentSessionExplorer';

describe('spanReportedTokens', () => {
  it('is true when a span reported both counts', () => {
    expect(spanReportedTokens({ input_tokens: 1467, output_tokens: 474 })).toBe(true);
  });

  it('is true for a MEASURED ZERO, which truthiness would have hidden', () => {
    // The case that breaks `Boolean(span.input_tokens)`. A model call that consumed zero
    // output tokens reported a result; suppressing the chip would discard a measurement.
    expect(spanReportedTokens({ input_tokens: 0, output_tokens: 0 })).toBe(true);
    expect(spanReportedTokens({ input_tokens: 0, output_tokens: null })).toBe(true);
    expect(spanReportedTokens({ input_tokens: null, output_tokens: 0 })).toBe(true);
  });

  it('is true when only one of the two was reported', () => {
    expect(spanReportedTokens({ input_tokens: 735, output_tokens: null })).toBe(true);
    expect(spanReportedTokens({ input_tokens: null, output_tokens: 68 })).toBe(true);
  });

  it('is false only when neither was reported', () => {
    // `execute_event_loop_cycle`, `execute_tool ...`, `POST /invocations` — real spans
    // that carry no gen_ai.usage attributes at all.
    expect(spanReportedTokens({ input_tokens: null, output_tokens: null })).toBe(false);
    expect(spanReportedTokens({ input_tokens: undefined, output_tokens: undefined })).toBe(false);
    expect(spanReportedTokens({})).toBe(false);
  });
});

describe('shouldShowRequestModel', () => {
  it('shows the model for a span whose own name does not contain it', () => {
    // Measured: the INTERNAL `chat` wrapper carries gen_ai.request.model while naming no
    // model at all. This is half of all spans reporting a model, so dropping this case
    // would lose half the model attribution.
    expect(
      shouldShowRequestModel({ operation_name: 'chat', request_model: 'us.amazon.nova-pro-v1:0' }),
    ).toBe(true);
    expect(
      shouldShowRequestModel({
        operation_name: 'invoke_agent Strands Agents',
        request_model: 'us.amazon.nova-pro-v1:0',
      }),
    ).toBe(true);
  });

  it('does NOT repeat a model the span name already prints', () => {
    // The CLIENT span is named `chat <model>` and its category chip already shows the id.
    expect(
      shouldShowRequestModel({
        operation_name: 'chat us.amazon.nova-pro-v1:0',
        request_model: 'us.amazon.nova-pro-v1:0',
      }),
    ).toBe(false);
  });

  it('is false when the span named no model', () => {
    expect(shouldShowRequestModel({ operation_name: 'execute_tool check_kms_encryption', request_model: null })).toBe(false);
    expect(shouldShowRequestModel({ operation_name: 'KMS.ListKeys', request_model: undefined })).toBe(false);
    expect(shouldShowRequestModel({ operation_name: 'POST /invocations' })).toBe(false);
  });

  it('treats an empty model string as "named no model" rather than showing a blank chip', () => {
    expect(shouldShowRequestModel({ operation_name: 'chat', request_model: '' })).toBe(false);
  });
});

describe('applyIsReachable', () => {
  const plan = (over: Partial<Parameters<typeof applyIsReachable>[0] & object> = {}) => ({
    dry_run: true,
    live: true,
    to_create: ['a'],
    to_update: [],
    ...over,
  });

  it('is reachable only after a live dry run with pending changes', () => {
    expect(applyIsReachable(plan())).toBe(true);
    expect(applyIsReachable(plan({ to_create: [], to_update: ['b'] }))).toBe(true);
  });

  it('is NOT reachable without a plan — nobody writes before fetching one', () => {
    expect(applyIsReachable(null)).toBe(false);
  });

  it('is NOT reachable on an already-applied plan, so it cannot be applied twice', () => {
    expect(applyIsReachable(plan({ dry_run: false }))).toBe(false);
  });

  it('is NOT reachable when there is nothing to do', () => {
    expect(applyIsReachable(plan({ to_create: [], to_update: [] }))).toBe(false);
  });

  it('is NOT reachable when the plan is not live', () => {
    // A plan built after a failed describe_alarms read was diffed against an EMPTY
    // existing set, so applying it would create alarms that may already exist. The server
    // refuses this too; the button is the second line.
    expect(applyIsReachable(plan({ live: false }))).toBe(false);
  });

  it('requires ALL four conditions, not any of them', () => {
    // Each one alone must be able to block, or the guard is weaker than it reads.
    expect(applyIsReachable(plan({ dry_run: false, live: false }))).toBe(false);
    expect(applyIsReachable(plan({ live: false, to_create: [] }))).toBe(false);
  });
});

describe('spanUsedCache', () => {
  it('is true only when a cache count is NON-ZERO', () => {
    expect(spanUsedCache({ cache_read_tokens: 4096, cache_write_tokens: 0 })).toBe(true);
    expect(spanUsedCache({ cache_read_tokens: 0, cache_write_tokens: 512 })).toBe(true);
  });

  it('is false for a MEASURED ZERO, which is the fleet’s actual state', () => {
    // 13 of 332 live spans report cache attributes and every value is zero — caching is
    // instrumented and unused. A chip on those rows would carry no information, so the
    // measurement stays in the payload and tooltip without earning its own chip.
    expect(spanUsedCache({ cache_read_tokens: 0, cache_write_tokens: 0 })).toBe(false);
  });

  it('is false when nothing was reported', () => {
    expect(spanUsedCache({ cache_read_tokens: null, cache_write_tokens: null })).toBe(false);
    expect(spanUsedCache({})).toBe(false);
  });

  it('does not confuse "unreported" with "zero" in the other direction either', () => {
    // A span reporting only a read count must still render, not be suppressed because the
    // write count is absent.
    expect(spanUsedCache({ cache_read_tokens: 10, cache_write_tokens: null })).toBe(true);
  });
});

describe('formatUsd', () => {
  it('keeps sub-cent figures visible instead of rounding them to $0.00', () => {
    // A session costs fractions of a cent — measured live, $0.003496 for an 11-span
    // session. `toFixed(2)` would render the entire column as $0.00 and the cost view
    // would be decoration.
    expect(formatUsd(0.003496)).toBe('$0.00350');
    expect(formatUsd(0.0008)).toBe('$0.00080');
  });

  it('renders a MEASURED zero as $0.00, not as unknown', () => {
    // A guardrail-blocked call consumes no tokens and really did cost nothing.
    expect(formatUsd(0)).toBe('$0.00');
  });

  it('renders "not priceable" as a dash, never as $0.00', () => {
    // The distinction the whole cost column rests on: nothing priceable is not free.
    expect(formatUsd(null)).toBe('—');
    expect(formatUsd(undefined)).toBe('—');
    expect(formatUsd(NaN)).toBe('—');
  });

  it('uses two decimals once the figure is at least a cent', () => {
    expect(formatUsd(1.2345)).toBe('$1.23');
    expect(formatUsd(0.01)).toBe('$0.01');
  });
});

describe('tokenCoverageIsComplete', () => {
  it('is true when every model call reported tokens', () => {
    expect(tokenCoverageIsComplete({ model_call_count: 2, spans_reporting_tokens: 2 })).toBe(true);
  });

  it('is false when only some did — the figure is then a floor', () => {
    expect(tokenCoverageIsComplete({ model_call_count: 2, spans_reporting_tokens: 1 })).toBe(false);
  });

  it('is true for a session with no model calls at all', () => {
    // Nothing to be short of. Flagging this as partial would put a warning on a session
    // that is not missing anything.
    expect(tokenCoverageIsComplete({ model_call_count: 0, spans_reporting_tokens: 0 })).toBe(true);
  });
});

describe('crossCheckVerdict', () => {
  it('distinguishes agreement, disagreement and NO comparison', () => {
    // Three outcomes, not two. `null` means one of the two measurements was absent, and
    // rendering that as agreement would claim a check that never happened.
    expect(crossCheckVerdict({ token_totals_agree: true })).toBe('agree');
    expect(crossCheckVerdict({ token_totals_agree: false })).toBe('disagree');
    expect(crossCheckVerdict({ token_totals_agree: null })).toBe('not-comparable');
    expect(crossCheckVerdict({ token_totals_agree: undefined })).toBe('not-comparable');
    expect(crossCheckVerdict({})).toBe('not-comparable');
  });
});
