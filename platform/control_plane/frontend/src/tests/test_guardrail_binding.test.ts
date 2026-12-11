/**
 * Tests for the guardrail-to-deployment join — `resolveBoundGuardrail` +
 * `deriveProtectionStatus` in `components/govern/data/useDataGovernance.ts` — AND for the
 * surface that actually renders it, `components/govern/data/useDataLineage.ts`.
 *
 * THE DEFECT THESE GUARD AGAINST is not arithmetic, it is a fabricated association.
 * THREE call sites used to build per-agent protection from
 * `guardrails.filter(g => g.status === 'active')` — every active guardrail attached to
 * every deployment. Two false claims followed: per-agent coverage was identical across the
 * fleet, and a deployment counted as protected as soon as ONE guardrail existed anywhere
 * in the account.
 *
 * They were fixed one at a time, and the LAST one to be fixed was the only one a user could
 * see. A `lineageFlows` memo in `useDataGovernance` was corrected first and had zero
 * consumers; `agentProfiles` was corrected next; the copy inside `useDataLineage` — the
 * hook behind `/govern/data/lineage` — kept `const hasGuardrails = activeGuardrails.length
 * > 0` applied to every flow, so `unprotectedFlows` was structurally 0 and the page could
 * not render an unprotected flow even if every deployment were unguardrailed.
 *
 * That is why this file now asserts against BOTH the shared resolver and
 * `buildProtectionFlows`, the function the page renders. A test that only covers the copy
 * nothing renders is how the miss happened. `lineageFlows` is deleted; the resolver is
 * imported by the surviving hook.
 *
 *   1. The join is per-deployment. Two deployments bound to different guardrails must get
 *      different protection; the cartesian product cannot come back.
 *   2. Guardrail EXISTENCE grants nothing. A deployment naming no `GUARDRAIL_ID` is
 *      unprotected however many active guardrails the account holds.
 *   3. `null` means unknown and is never `false`. A dangling reference leaves all three
 *      flags strictly `null` — asserted with `toBeNull`, not a falsy check, because
 *      `?? false` on these is exactly the bug.
 *   4. A measured zero stays distinguishable from an unknown. A guardrail configuring no
 *      PII entities yields `piiProtected: false`; a dangling id yields `null`.
 *   5. The resolver does NOT filter on guardrail lifecycle status. The old code only ever
 *      considered `active` templates, so a live deployment bound to a `deleting`/`draft`
 *      guardrail would have been reported as unprotected — an understatement in the
 *      opposite direction.
 *   6. The three summary buckets are mutually exclusive and total the fleet.
 *   7. The RENDERED page has three protection states, and `unprotected` is reachable.
 *   8. The real SageMaker lineage graph is not silently truncated, and an empty live graph
 *      stays an empty live graph.
 */

import { describe, it, expect } from 'vitest';
import {
  resolveBoundGuardrail,
  deriveProtectionStatus,
} from '../components/govern/data/useDataGovernance';
import {
  buildProtectionFlows,
  toProtectionState,
  buildGraph,
} from '../components/govern/data/useDataLineage';
import type { Deployment, GuardrailTemplate, GuardrailStatus, PiiEntityConfig, ContentFilterConfig } from '../types';

// ─────────────────────────── Fixtures ───────────────────────────

function deployment(id: string, parameters?: Record<string, string>): Deployment {
  return {
    deployment_id: id,
    deployment_name: `deploy-${id}`,
    template_id: 'tmpl-a',
    iac_type: 'terraform',
    aws_account: '000000000000',
    aws_region: 'us-east-1',
    s3_bucket: 'bucket',
    status: 'deployed',
    status_history: [],
    created_by: 'tester',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...(parameters ? { parameters } : {}),
  };
}

const PII: PiiEntityConfig[] = [
  { type: 'EMAIL', action: 'ANONYMIZE' },
  { type: 'SSN', action: 'BLOCK' },
];
const FILTERS: ContentFilterConfig[] = [
  { type: 'HATE', input_strength: 'HIGH', output_strength: 'HIGH' },
];

function guardrail(
  templateId: string,
  guardrailId: string | undefined,
  opts: {
    status?: GuardrailStatus;
    pii?: PiiEntityConfig[];
    filters?: ContentFilterConfig[];
  } = {},
): GuardrailTemplate {
  return {
    template_id: templateId,
    name: `gr-${templateId}`,
    status: opts.status ?? 'active',
    guardrail_id: guardrailId,
    content_filters: opts.filters ?? FILTERS,
    denied_topics: [],
    pii_entities: opts.pii ?? PII,
    sensitive_regexes: [],
    status_history: [],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

// ─────────────────────────── Tests ───────────────────────────

describe('resolveBoundGuardrail', () => {
  it('resolves the ONE guardrail the deployment names', () => {
    const guardrails = [guardrail('t1', 'abc123'), guardrail('t2', 'def456')];
    const { boundGuardrail, danglingGuardrailId, referencedGuardrailId } = resolveBoundGuardrail(
      deployment('d1', { GUARDRAIL_ID: 'def456' }),
      guardrails,
    );

    expect(referencedGuardrailId).toBe('def456');
    expect(boundGuardrail?.template_id).toBe('t2');
    expect(danglingGuardrailId).toBeNull();
  });

  it('is per-deployment: the cartesian product cannot come back', () => {
    // The regression test for the original defect. Under the old code both deployments
    // received BOTH guardrails and therefore identical protection.
    const guardrails = [
      guardrail('t1', 'abc123', { pii: PII }),
      guardrail('t2', 'def456', { pii: [] }),
    ];
    const a = resolveBoundGuardrail(deployment('d1', { GUARDRAIL_ID: 'abc123' }), guardrails);
    const b = resolveBoundGuardrail(deployment('d2', { GUARDRAIL_ID: 'def456' }), guardrails);

    expect(a.boundGuardrail?.template_id).toBe('t1');
    expect(b.boundGuardrail?.template_id).toBe('t2');
    expect(deriveProtectionStatus(a).piiProtected).toBe(true);
    expect(deriveProtectionStatus(b).piiProtected).toBe(false);
  });

  it('grants nothing from the mere EXISTENCE of guardrails in the account', () => {
    // Five active guardrails, and a deployment that references none of them.
    const guardrails = ['g1', 'g2', 'g3', 'g4', 'g5'].map((id, i) => guardrail(`t${i}`, id));
    const binding = resolveBoundGuardrail(deployment('d1'), guardrails);

    expect(binding.referencedGuardrailId).toBeNull();
    expect(binding.boundGuardrail).toBeNull();
    expect(binding.danglingGuardrailId).toBeNull();
    // Measured ABSENCE: the deploy record is the register of what was attached and it
    // names nothing. This must be false, not null.
    expect(deriveProtectionStatus(binding)).toEqual({
      hasGuardrails: false,
      piiProtected: false,
      contentFiltered: false,
    });
  });

  it('treats an unresolvable id as DANGLING, not as unguardrailed', () => {
    const guardrails = [guardrail('t1', 'abc123')];
    const binding = resolveBoundGuardrail(deployment('d1', { GUARDRAIL_ID: 'ghost999' }), guardrails);

    expect(binding.boundGuardrail).toBeNull();
    expect(binding.danglingGuardrailId).toBe('ghost999');
  });

  it('does not filter on guardrail lifecycle status', () => {
    // The old code considered only `status === 'active'`, so a live deployment bound to a
    // guardrail mid-delete would have been reported as having no guardrail at all.
    for (const status of ['draft', 'creating', 'updating', 'deleting', 'failed'] as GuardrailStatus[]) {
      const binding = resolveBoundGuardrail(
        deployment('d1', { GUARDRAIL_ID: 'abc123' }),
        [guardrail('t1', 'abc123', { status })],
      );
      expect(binding.boundGuardrail?.status).toBe(status);
      expect(binding.danglingGuardrailId).toBeNull();
      expect(deriveProtectionStatus(binding).hasGuardrails).toBe(true);
    }
  });

  it('ignores guardrail templates that have no Bedrock guardrail id', () => {
    // A draft template has no `guardrail_id`. An empty/absent id must not match an
    // empty/absent parameter and produce a phantom binding.
    const binding = resolveBoundGuardrail(deployment('d1'), [guardrail('t1', undefined)]);
    expect(binding.boundGuardrail).toBeNull();
    expect(binding.referencedGuardrailId).toBeNull();
  });

  it('treats an empty-string GUARDRAIL_ID as no reference, not as a dangling one', () => {
    const binding = resolveBoundGuardrail(deployment('d1', { GUARDRAIL_ID: '' }), [guardrail('t1', 'abc123')]);
    expect(binding.referencedGuardrailId).toBeNull();
    expect(binding.danglingGuardrailId).toBeNull();
    expect(deriveProtectionStatus(binding).hasGuardrails).toBe(false);
  });
});

describe('deriveProtectionStatus', () => {
  it('leaves every flag strictly null for a dangling reference', () => {
    const binding = resolveBoundGuardrail(
      deployment('d1', { GUARDRAIL_ID: 'ghost999' }),
      [guardrail('t1', 'abc123')],
    );
    const status = deriveProtectionStatus(binding);

    // `toBeNull`, not a falsy assertion: the whole point is that these are NOT false.
    // Something IS attached in AWS whose config is unreadable here, so neither
    // "protected" nor "unprotected" is a measured claim.
    expect(status.hasGuardrails).toBeNull();
    expect(status.piiProtected).toBeNull();
    expect(status.contentFiltered).toBeNull();
  });

  it('keeps a measured zero distinguishable from an unknown', () => {
    const bound = resolveBoundGuardrail(
      deployment('d1', { GUARDRAIL_ID: 'abc123' }),
      [guardrail('t1', 'abc123', { pii: [], filters: [] })],
    );
    const dangling = resolveBoundGuardrail(
      deployment('d2', { GUARDRAIL_ID: 'ghost999' }),
      [guardrail('t1', 'abc123')],
    );

    // A guardrail IS attached, and it configures no PII entities: that is a measurement.
    expect(deriveProtectionStatus(bound)).toEqual({
      hasGuardrails: true,
      piiProtected: false,
      contentFiltered: false,
    });
    // Versus: nobody could tell. These two must never collapse into each other.
    expect(deriveProtectionStatus(dangling).piiProtected).toBeNull();
    expect(deriveProtectionStatus(bound).piiProtected).not.toBeNull();
  });

  it('reports PII and content filtering independently', () => {
    const binding = resolveBoundGuardrail(
      deployment('d1', { GUARDRAIL_ID: 'abc123' }),
      [guardrail('t1', 'abc123', { pii: PII, filters: [] })],
    );
    expect(deriveProtectionStatus(binding)).toEqual({
      hasGuardrails: true,
      piiProtected: true,
      contentFiltered: false,
    });
  });
});

describe('summary bucketing', () => {
  it('splits the fleet into three mutually exclusive buckets that total it', () => {
    // Mirrors the derivation in `useDataGovernance`'s `summary` memo.
    const guardrails = [guardrail('t1', 'abc123'), guardrail('t2', 'def456')];
    const deployments = [
      deployment('bound-1', { GUARDRAIL_ID: 'abc123' }),
      deployment('bound-2', { GUARDRAIL_ID: 'def456' }),
      deployment('none-1'),
      deployment('none-2', { SOME_OTHER_PARAM: 'x' }),
      deployment('dangling-1', { GUARDRAIL_ID: 'ghost999' }),
    ];

    const bindings = deployments.map(d => resolveBoundGuardrail(d, guardrails));
    const withGuardrails = bindings.filter(b => b.boundGuardrail).length;
    const unresolved = bindings.filter(b => b.danglingGuardrailId).length;
    const without = bindings.filter(b => !b.referencedGuardrailId).length;

    expect(withGuardrails).toBe(2);
    expect(without).toBe(2);
    expect(unresolved).toBe(1);
    expect(withGuardrails + without + unresolved).toBe(deployments.length);
  });

  it('does not count a dangling reference as protected', () => {
    // The old summary used `Object.keys(d.parameters).some(k => k.includes('guardrail'))`,
    // which tested only for the KEY's presence — so a dangling id would have counted as
    // protected. (It was also case-sensitive against `GUARDRAIL_ID`, so in practice it
    // matched nothing at all and coverage was structurally 0.)
    const bindings = [
      resolveBoundGuardrail(deployment('d1', { GUARDRAIL_ID: 'ghost999' }), [guardrail('t1', 'abc123')]),
    ];
    expect(bindings.filter(b => b.boundGuardrail).length).toBe(0);
    expect(bindings.filter(b => b.danglingGuardrailId).length).toBe(1);
  });

  it('matches the parameter name the Build module writes, case-sensitively', () => {
    // `DeploymentList.tsx` / `DeploymentDetail.tsx` read `parameters.GUARDRAIL_ID`. A
    // lowercase key is a different parameter and must not resolve.
    const guardrails = [guardrail('t1', 'abc123')];
    expect(
      resolveBoundGuardrail(deployment('d1', { guardrail_id: 'abc123' }), guardrails).boundGuardrail,
    ).toBeNull();
    expect(
      resolveBoundGuardrail(deployment('d2', { GUARDRAIL_ID: 'abc123' }), guardrails).boundGuardrail,
    ).not.toBeNull();
  });
});

// ──────────── The RENDERED surface: /govern/data/lineage protection flows ────────────

describe('buildProtectionFlows (the join the lineage page renders)', () => {
  it('has THREE protection states, and unprotected is reachable', () => {
    // THE REGRESSION TEST FOR THE ORIGINAL MISS. The old hook computed
    // `hasGuardrails = activeGuardrails.length > 0` once and stamped it on every flow, so
    // `unprotectedFlows` was structurally 0: with any guardrail anywhere in the account the
    // page could not render an unprotected deployment. Here one guardrail exists and only
    // one of three deployments is bound to it.
    const guardrails = [guardrail('t1', 'abc123')];
    const flows = buildProtectionFlows(
      [
        deployment('bound', { GUARDRAIL_ID: 'abc123' }),
        deployment('none'),
        deployment('dangling', { GUARDRAIL_ID: 'ghost999' }),
      ],
      guardrails,
    );

    expect(flows.map(f => f.protectionState)).toEqual(['protected', 'unprotected', 'unknown']);
    expect(flows.filter(f => f.protectionState === 'unprotected')).toHaveLength(1);
    // Three buckets, mutually exclusive, totalling the fleet.
    expect(new Set(flows.map(f => f.protectionState)).size).toBe(3);
  });

  it('never folds unknown into unprotected', () => {
    // `status.hasGuardrails ? 'protected' : 'unprotected'` would make this pass as
    // 'unprotected'. It must be its own state.
    expect(toProtectionState({ hasGuardrails: null, piiProtected: null, contentFiltered: null })).toBe('unknown');
    expect(toProtectionState({ hasGuardrails: false, piiProtected: false, contentFiltered: false })).toBe('unprotected');
    expect(toProtectionState({ hasGuardrails: true, piiProtected: true, contentFiltered: true })).toBe('protected');
  });

  it('keeps PII and filter counts null for a dangling reference, not 0', () => {
    // 0 would render as a measured zero under a Live badge. The guardrail's config is
    // genuinely unreadable when the id resolves to nothing.
    const [dangling] = buildProtectionFlows(
      [deployment('d1', { GUARDRAIL_ID: 'ghost999' })],
      [guardrail('t1', 'abc123')],
    );
    expect(dangling.piiTypeCount).toBeNull();
    expect(dangling.contentFilterCount).toBeNull();
    expect(dangling.danglingGuardrailId).toBe('ghost999');

    // Versus a bound guardrail that really configures nothing: that IS 0.
    const [bound] = buildProtectionFlows(
      [deployment('d2', { GUARDRAIL_ID: 'abc123' })],
      [guardrail('t1', 'abc123', { pii: [], filters: [] })],
    );
    expect(bound.piiTypeCount).toBe(0);
    expect(bound.contentFilterCount).toBe(0);
  });

  it('treats a deleted template as a dangling reference, not as unguardrailed', () => {
    // Matches `useDataGovernance`, which filters `status !== 'deleted'` before resolving.
    // Understating this as "unprotected" would be a false measured claim.
    const [flow] = buildProtectionFlows(
      [deployment('d1', { GUARDRAIL_ID: 'abc123' })],
      [guardrail('t1', 'abc123', { status: 'deleted' })],
    );
    expect(flow.protectionState).toBe('unknown');
    expect(flow.danglingGuardrailId).toBe('abc123');
  });

  it('is empty for zero deployments rather than inventing a flow', () => {
    // The old hook had a `flows.length === 0 && totalInvocations > 0` branch that
    // synthesised a generic "Bedrock Inference Flow" out of unrelated telemetry. An
    // account with no deployments must report no flows.
    expect(buildProtectionFlows([], [guardrail('t1', 'abc123')])).toEqual([]);
  });
});

// ──────────── The real SageMaker lineage graph ────────────

describe('buildGraph (SageMaker ML Lineage)', () => {
  it('keeps associations whose endpoints the enumeration did not return', () => {
    // GET /govern/sagemaker/lineage composes ListArtifacts + ListContexts, but NOT trial
    // components. In the live account 12 of 15 associations point at a trial component, so
    // dropping unresolvable edges would discard most of the real graph. The node is
    // synthesised from the type the association itself declares and flagged.
    const graph = buildGraph({
      artifacts: [{ artifact_arn: 'arn:a:1', artifact_type: 'DataSet', source_uri: 's3://bucket/train/' }],
      contexts: [],
      associations: [
        {
          source_arn: 'arn:a:1',
          destination_arn: 'arn:tc:1',
          association_type: 'ContributedTo',
          source_type: 'DataSet',
          destination_type: 'SageMakerTrainingJob',
        },
      ],
      live: true,
      source: 'sagemaker-lineage',
    });

    expect(graph.edges).toHaveLength(1);
    expect(graph.nodes).toHaveLength(2);
    expect(graph.artifactCount).toBe(1);
    expect(graph.referenceOnlyNodeCount).toBe(1);

    const synthesised = graph.nodes.find(n => n.id === 'arn:tc:1');
    // Its type is MEASURED — the association record declares it — but it is marked as not
    // enumerated so the entity counts above stay honest.
    expect(synthesised?.entityType).toBe('SageMakerTrainingJob');
    expect(synthesised?.referenceOnly).toBe(true);
    expect(graph.nodes.find(n => n.id === 'arn:a:1')?.referenceOnly).toBe(false);
  });

  it('treats a 200 with empty arrays as an honestly-live EMPTY graph', () => {
    // The backend docstring calls this "the honest outcome, not a fabricated graph". The
    // page must render the empty state rather than fall back to a synthesised topology.
    const graph = buildGraph({ artifacts: [], contexts: [], associations: [], live: true, source: 'sagemaker-lineage' });
    expect(graph.live).toBe(true);
    expect(graph.nodes).toEqual([]);
    expect(graph.edges).toEqual([]);
    expect(graph.associationCount).toBe(0);
  });

  it('is not live when the feed did not resolve', () => {
    // `null` payload = a failed read. It must not present as a measured empty graph.
    expect(buildGraph(null).live).toBe(false);
    expect(buildGraph({ artifacts: [], contexts: [], associations: [], live: false }).live).toBe(false);
  });
});
