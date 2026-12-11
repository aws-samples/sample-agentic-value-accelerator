/**
 * generate-compliance-catalog.mjs — write the backend's copy of the compliance control
 * catalog from the frontend's authoritative one.
 *
 *   cd platform/control_plane/frontend && node scripts/generate-compliance-catalog.mjs
 *   ... --check   exit 1 instead of writing, when the artifact is stale
 *
 * The catalog is authored ONCE, as `COMPLIANCE_CENTER_FRAMEWORKS` in
 * src/components/govern/mockData.ts. The backend needs the same framework ids, names and
 * control ids to gate attestation writes and to compute an honest coverage denominator,
 * and for a long time it carried a SECOND hand-written catalog that disagreed on both the
 * counts and the ids. This script is what makes the backend's copy derived instead of
 * authored. See src/components/govern/complianceCatalogSource.ts for what is and is not
 * exported, and why the seeded statuses are not.
 *
 * WHY VITE AND NOT A PARSER: the obvious implementation reads mockData.ts with a regex.
 * That would be a third thing that has to understand the catalog's syntax, and it would be
 * wrong the first time a control literal wrapped onto two lines. Loading the real module
 * through Vite's SSR pipeline means the input to the generator is the actual exported
 * value, so the artifact cannot disagree with what the UI renders. `node
 * --experimental-strip-types` is not an option: mockData.ts imports './riskScoring'
 * extensionless, which bare Node ESM will not resolve.
 */

import { createServer } from 'vite';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FRONTEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_MODULE = '/src/components/govern/complianceCatalogSource.ts';

async function loadCatalogSource() {
  // configFile: false — vite.config.ts pulls in @vitejs/plugin-react and a dev-server
  // proxy, neither of which this script needs, and the react plugin's JSX transform is
  // irrelevant to a .ts data module. Skipping it also keeps the script runnable when the
  // config is mid-edit.
  const server = await createServer({
    configFile: false,
    root: FRONTEND_ROOT,
    logLevel: 'error',
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    return await server.ssrLoadModule(SOURCE_MODULE);
  } finally {
    await server.close();
  }
}

const check = process.argv.includes('--check');

const { buildComplianceCatalog, serializeComplianceCatalog, COMPLIANCE_CATALOG_ARTIFACT_PATH } =
  await loadCatalogSource();

const catalog = buildComplianceCatalog();
const serialized = serializeComplianceCatalog(catalog);

// COMPLIANCE_CATALOG_ARTIFACT_PATH is repo-root-relative; the frontend root is four levels
// down from it (<repo>/platform/control_plane/frontend).
const repoRoot = resolve(FRONTEND_ROOT, '..', '..', '..');
const target = resolve(repoRoot, COMPLIANCE_CATALOG_ARTIFACT_PATH);

const existing = await readFile(target, 'utf8').catch(() => null);

if (existing === serialized) {
  console.log(
    `compliance catalog up to date: ${catalog.framework_count} frameworks, ${catalog.control_count} controls`
  );
  process.exit(0);
}

if (check) {
  console.error(
    `STALE: ${COMPLIANCE_CATALOG_ARTIFACT_PATH} does not match mockData.ts ` +
      `(would be ${catalog.framework_count} frameworks / ${catalog.control_count} controls). ` +
      'Regenerate with: node scripts/generate-compliance-catalog.mjs'
  );
  process.exit(1);
}

await mkdir(dirname(target), { recursive: true });
await writeFile(target, serialized, 'utf8');
console.log(
  `${existing === null ? 'created' : 'updated'} ${COMPLIANCE_CATALOG_ARTIFACT_PATH}: ` +
    `${catalog.framework_count} frameworks, ${catalog.control_count} controls`
);
