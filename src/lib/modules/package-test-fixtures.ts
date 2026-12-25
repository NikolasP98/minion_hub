/** Synthetic contract inputs. No host verification or runtime installation is simulated here. */
import type { PackageManifest, PackageEnvelope } from './package-manifest';

export const hostContracts = {
  hostAbi: '1.0.0',
  sdk: '1.0.0',
  server: '1.0.0',
  eventCatalog: '1.0.0',
  schemaReader: '1.0.0',
  schemaWriter: '1.0.0',
};
export function manifestFor(
  packageId: string,
  dependencies: string[] = [],
  claims: PackageManifest['claims'] = [],
): PackageManifest {
  return {
    manifestVersion: 1,
    packageId,
    packageVersion: '1.0.0',
    contracts: {
      hostAbi: '^1.0.0',
      sdk: '^1.0.0',
      server: '^1.0.0',
      eventCatalog: '^1.0.0',
      schemaReader: '^1.0.0',
      schemaWriter: '^1.0.0',
    },
    dependencies: dependencies.map((id) => ({ packageId: id, range: '*', optional: false })),
    claims,
    localizationKey: 'label',
  };
}
export const recordFor = (m: PackageManifest) => ({
  bytes: JSON.stringify(m),
  artifact: 'artifact-a',
  provenance: 'publisher-a',
});
export function inputFor(
  manifests: PackageManifest[],
  roots: string[] = ['core.rbac'],
): { catalog: ReturnType<typeof recordFor>[]; envelope: PackageEnvelope } {
  return {
    catalog: manifests.map(recordFor),
    envelope: {
      tenantId: 'org-a',
      expectedRevision: 0,
      expectedGeneration: 0,
      contracts: { ...hostContracts },
      prior: {
        tenantId: 'org-a',
        revision: 0,
        generation: 0,
        roots: [],
        packages: [],
        edges: [],
        registry: [],
      },
      roots: roots.map((packageId) => ({ packageId, range: '*' })),
      remove: [],
      disabled: [],
    },
  };
}
export function sharedInput() {
  return inputFor(
    [
      manifestFor('core.rbac'),
      manifestFor('core.notifications', ['core.rbac']),
      manifestFor('business.agenda', ['core.notifications', 'core.rbac']),
      manifestFor('comms.whatsapp', ['core.notifications', 'core.rbac']),
    ],
    ['business.agenda', 'comms.whatsapp'],
  );
}
