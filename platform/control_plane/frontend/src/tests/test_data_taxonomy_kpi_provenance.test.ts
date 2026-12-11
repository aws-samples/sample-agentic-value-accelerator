/**
 * DATA TAXONOMY'S UN-BADGED KPI ROW: a deployment count labelled "Using taxonomy".
 *
 * The four-tile "Live AVA Stats" row carried NO BADGE OF ANY KIND, ten lines above a
 * sibling row whose comment and gate exist precisely because the un-badged version
 * "presented the fallback structure's 3 / 12 / 15 as a measurement". Two of its four
 * sub-labels also misdescribed their numbers:
 *
 *   "Using taxonomy" labelled the unfiltered `deployments.length`. A deployment record
 *   carries no taxonomy signal at all, so the tile asserted a relationship no field
 *   expresses.
 *
 *   "Tagged" labelled a sum of `dataSources.length` built by pushing one entry per
 *   deployment parameter KEY matching s3/bucket/data_path, with NO DEDUPE ON THE VALUE —
 *   so one bucket named by `s3_bucket`, `s3_prefix` and `data_path` counted as 3. Nothing
 *   there is tagged by anything.
 *
 * Those pushes also hardcoded `sensitivity: 'internal'` / `'confidential'`: a data
 * classification derived from the NAME OF A PARAMETER KEY, for a bucket nobody looked
 * inside. Nothing read the field.
 *
 * "Categorized" counted every `useCaseRequirements` row while the `domains` derivation
 * immediately to its left drops a falsy `businessDomain`, so a requirement with no domain
 * was reported as categorized and contributed nothing to the domain count beside it.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeOnly } from './sourceText';
import { dataSourcesFromParameters } from '../components/govern/data/useDataGovernance';

const DATA = join(__dirname, '..', 'components', 'govern', 'data');
const taxSrc = codeOnly(readFileSync(join(DATA, 'DataTaxonomy.tsx'), 'utf8'));

describe('data sources are counted once per distinct path', () => {
  it('three parameter keys naming ONE bucket count as one source', () => {
    const params = {
      s3_bucket: 's3://ava-corpus',
      s3_prefix: 's3://ava-corpus',
      data_path: 's3://ava-corpus',
    };
    // THE DEFECT: this used to be 3.
    expect(dataSourcesFromParameters(params)).toHaveLength(1);
  });

  it('genuinely distinct paths are all kept', () => {
    const params = {
      s3_bucket: 's3://one',
      s3_prefix: 's3://two',
      data_path: 's3://three',
    };
    expect(dataSourcesFromParameters(params).map(d => d.path)).toEqual([
      's3://one', 's3://two', 's3://three',
    ]);
  });

  it('a knowledge base is still picked up, and not double-counted', () => {
    const out = dataSourcesFromParameters({
      knowledge_base_id: 'KB123',
      s3_bucket: 'KB123',
    });
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('knowledge_base');
  });

  it('no sensitivity is invented for any source', () => {
    const out = dataSourcesFromParameters({
      knowledge_base_id: 'KB123',
      s3_bucket: 's3://ava-corpus',
    });
    expect(out).toHaveLength(2);
    for (const d of out) {
      // THE DEFECT: 'internal' on the KB branch, 'confidential' on the S3 branch — a
      // classification stamped from the name of a parameter key.
      expect(d.sensitivity).toBeUndefined();
    }
  });

  it('an empty or absent parameter map yields nothing, not a fabricated row', () => {
    expect(dataSourcesFromParameters(undefined)).toEqual([]);
    expect(dataSourcesFromParameters(null)).toEqual([]);
    expect(dataSourcesFromParameters({})).toEqual([]);
  });

  it('a parameter with an empty value is not a data source', () => {
    expect(dataSourcesFromParameters({ s3_bucket: '' })).toEqual([]);
  });

  it('a non-matching parameter is ignored', () => {
    expect(dataSourcesFromParameters({ model_id: 'claude', temperature: '0.2' })).toEqual([]);
  });
});

describe('the KPI row is badged and its labels describe its numbers', () => {
  it('the row carries a provenance badge', () => {
    // The badge must sit inside the registry-counts block, not only on the taxonomy
    // rows below it.
    const block = taxSrc.slice(
      taxSrc.indexOf('AVA Registry'),
      taxSrc.indexOf('Taxonomy Structure'),
    );
    expect(block.length).toBeGreaterThan(0);
    expect(block).toContain('LiveDataBadge');
    expect(block).toContain('MockDataBadge');
  });

  it('no tile claims a deployment count is "Using taxonomy"', () => {
    expect(taxSrc).not.toContain('Using taxonomy');
    expect(taxSrc).toContain('deployments in the registry');
  });

  it('no tile claims a parameter-key count is "Tagged"', () => {
    expect(taxSrc).not.toContain('>Tagged<');
    expect(taxSrc).toContain('distinct paths in deployment parameters, not a tag');
  });

  it('Categorized is aligned with the derivation that drops empty domains', () => {
    expect(taxSrc).toContain('dg.useCaseRequirements.filter(uc => !!uc.businessDomain).length');
    expect(taxSrc).toContain('{categorizedUseCases}');
    // ...and publishes its denominator.
    expect(taxSrc).toContain('of {dg.useCaseRequirements.length} carry a business domain');
  });

  it('the data-source tile reads the deduplicated count', () => {
    expect(taxSrc).toContain('{dataSourceParameterCount}');
    expect(taxSrc).not.toContain('dg.agentProfiles.reduce((acc, p) => acc + p.dataSources.length, 0)}</div>');
  });
});
