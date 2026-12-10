// These exact pairs predate the guard. Neither is evidence that both files ran.
const historical = new Map<string, readonly string[]>([
  [
    '20260725030000',
    ['20260725030000_fin_product_components.sql', '20260725030000_qdrant_owned_embeddings.sql'],
  ],
  [
    '20261204120000',
    [
      '20261204120000_sched_event_kinds_default_fill.sql',
      '20261204120000_whatsapp_number_claims.sql',
    ],
  ],
]);

export function inspectMigrationVersions(filenames: readonly string[]) {
  const versions = new Map<string, string[]>();
  for (const file of filenames.filter((name) => name.endsWith('.sql')).sort()) {
    const version = file.replace(/_.*/, '');
    const group = versions.get(version) ?? [];
    group.push(file);
    versions.set(version, group);
  }
  const unexpected = [...versions].filter(([version, files]) => {
    if (files.length < 2) return false;
    const allowed = historical.get(version);
    return allowed?.length !== files.length || !allowed.every((file) => files.includes(file));
  });
  if (unexpected.length > 0) {
    throw new Error(
      'Duplicate migration versions (the ledger applies only one file per version):\n' +
        unexpected.map(([version, files]) => `  - ${version}: ${files.join(', ')}`).join('\n'),
    );
  }
  return versions;
}

export function warnLegacyVersions(versions: ReturnType<typeof inspectMigrationVersions>) {
  for (const [version, files] of versions) {
    if (files.length > 1) {
      console.warn(
        `Legacy migration collision ${version}: ${files.join(', ')}. ` +
          'The ledger stores only a version and cannot attest which file ran.',
      );
    }
  }
}
