import inventory from './package-fixtures/native-inventory.json';
import {
  asciiCompare,
  type CatalogDescriptor,
  type PackageEnvelope,
  type PackageRegistration,
} from './package-manifest';
import { refuse, type RefusalCode, type ResolutionBudget } from './package-limits';

const SUPPORTED = new Set([
  'module',
  'toggle',
  'policy',
  'dataset',
  'table',
  'action',
  'tool',
  'broker',
  'route',
  'slot',
  'page',
  'panel',
  'widget',
  'nav',
  'search',
]);
const CONTRIBUTIONS = new Set(['page', 'panel', 'widget', 'nav', 'search']);
export const isRemovableContribution = (namespace: string): boolean => CONTRIBUTIONS.has(namespace);
const identity = (namespace: string, key: string) => `${namespace}:${key}`;
const native = new Map(inventory.records.map((r) => [identity(r.namespace, r.key), r]));
const aliases = new Map(
  inventory.records.flatMap((r) => ('alias' in r ? [[String(r.alias), r] as const] : [])),
);
const nativeRoutes = inventory.records.filter((r) => r.namespace === 'route');
const priority: readonly RefusalCode[] = [
  'reserved_key',
  'ownership_conflict',
  'dispatch_collision',
  'unsupported_namespace',
  'unsupported_host_binding',
];

/** Conservative segment comparison; native parameters/rest cannot be shadowed by a new static path. */
function overlaps(a: string, b: string): boolean {
  if (a === '/' || b === '/') return a === b;
  const left = a.split('/').slice(1);
  const right = b.split('/').slice(1);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i].includes('...') || right[i].includes('...')) return true;
    if (left[i].startsWith('[') || right[i].startsWith('[')) continue;
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function stageRegistry(
  selected: readonly CatalogDescriptor[],
  env: PackageEnvelope,
  budget: ResolutionBudget,
): PackageRegistration[] {
  const errors = new Set<RefusalCode>();
  let nativeOwnershipConflict = false;
  const candidates: PackageRegistration[] = [];
  const slots = new Set(inventory.records.filter((r) => r.namespace === 'slot').map((r) => r.key));
  const staged = new Map<string, PackageRegistration>();
  for (const descriptor of selected) {
    for (const claim of descriptor.manifest.claims) {
      budget.step();
      const record = {
        ...claim,
        owner: descriptor.manifest.packageId,
        version: descriptor.manifest.packageVersion,
        artifact: descriptor.artifact,
        provenance: descriptor.provenance,
        generation: env.prior.generation + 1,
      };
      candidates.push(record);
      if (claim.namespace === 'slot') slots.add(claim.key);
    }
  }
  candidates.sort(
    (a, b) =>
      asciiCompare(identity(a.namespace, a.key), identity(b.namespace, b.key)) ||
      asciiCompare(a.owner, b.owner) ||
      asciiCompare(a.implementation, b.implementation),
  );
  for (const record of candidates) {
    budget.step();
    const key = identity(record.namespace, record.key);
    const reserved = native.get(key);
    if (
      record.key.startsWith('host/') ||
      (record.key.startsWith('core.rbac/') && record.owner !== 'core.rbac') ||
      reserved?.owner === 'host' ||
      reserved?.owner.startsWith('host:')
    )
      errors.add('reserved_key');
    else if (reserved && reserved.owner !== record.owner) {
      errors.add('ownership_conflict');
      nativeOwnershipConflict = true;
    }
    if (record.alias) {
      budget.step();
      const alias = aliases.get(record.alias);
      if (
        !alias ||
        alias.owner !== record.owner ||
        alias.key !== record.key ||
        alias.namespace !== record.namespace ||
        !('slot' in alias) ||
        alias.slot !== record.slot
      ) {
        errors.add('ownership_conflict');
        nativeOwnershipConflict = true;
      }
    }
    const previous = staged.get(key);
    if (
      previous &&
      (previous.owner !== record.owner ||
        previous.implementation !== record.implementation ||
        previous.slot !== record.slot ||
        previous.alias !== record.alias)
    )
      errors.add('dispatch_collision');
    if (!previous) staged.set(key, record);
    if (!SUPPORTED.has(record.namespace))
      errors.add(
        inventory.unsupported.includes(record.namespace)
          ? 'unsupported_host_binding'
          : 'unsupported_namespace',
      );
    if (
      !reserved &&
      record.namespace !== 'route' &&
      (!record.key.startsWith(`${record.owner}/`) ||
        !/^[a-z][a-z0-9._-]*$/.test(record.key.slice(record.owner.length + 1)))
    ) {
      // Formatting is considered after cross-owner collisions, regardless of descriptor order.
      errors.add('ownership_conflict');
    }
    if (CONTRIBUTIONS.has(record.namespace) && (!record.slot || !slots.has(record.slot)))
      errors.add('unsupported_host_binding');
    if (!CONTRIBUTIONS.has(record.namespace) && (record.slot || record.alias))
      errors.add('ownership_conflict');
    if (record.namespace === 'route') {
      if (
        !reserved &&
        (!record.key.startsWith(`/extensions/${record.owner}/`) ||
          !/^[a-z][a-z0-9._-]*$/.test(record.key.slice(`/extensions/${record.owner}/`.length)))
      )
        errors.add('ownership_conflict');
      for (const route of nativeRoutes) {
        budget.step();
        if (!reserved && overlaps(record.key, route.key)) errors.add('reserved_key');
      }
    }
  }
  // Host/native ownership precedes collisions; new-key formatting follows collisions.
  if (errors.has('reserved_key')) refuse('reserved_key');
  if (nativeOwnershipConflict) refuse('ownership_conflict');
  if (errors.has('dispatch_collision')) refuse('dispatch_collision');
  for (const code of priority) if (errors.has(code)) refuse(code);
  const prior = new Map(env.prior.registry.map((r) => [identity(r.namespace, r.key), r]));
  const records = [...staged.values()].map((record) => {
    budget.step();
    const old = prior.get(identity(record.namespace, record.key));
    return old &&
      old.owner === record.owner &&
      old.implementation === record.implementation &&
      old.slot === record.slot &&
      old.alias === record.alias &&
      old.version === record.version &&
      old.artifact === record.artifact &&
      old.provenance === record.provenance
      ? { ...old }
      : record;
  });
  for (let i = 0; i < records.length; i++) {
    const a = records[i];
    if (a.namespace !== 'route') continue;
    for (let j = i + 1; j < records.length; j++) {
      budget.step();
      const b = records[j];
      if (b.namespace !== 'route' || !overlaps(a.key, b.key)) continue;
      const bothNative =
        native.has(identity('route', a.key)) && native.has(identity('route', b.key));
      const allowed =
        bothNative &&
        (a.owner === b.owner ||
          inventory.nativeRouteOverlap.some(
            ([parent, child]) =>
              (a.key === parent && b.key === child) || (b.key === parent && a.key === child),
          ));
      if (!allowed) refuse('dispatch_collision');
    }
  }
  for (const removal of env.remove) {
    budget.step();
    if (removal.owner === 'core.rbac') refuse('mandatory_package');
    const key = `${removal.owner}/${removal.contributionId}`;
    const old = env.prior.registry.filter(
      (r) => r.owner === removal.owner && r.key === key && CONTRIBUTIONS.has(r.namespace),
    );
    if (!old.length) refuse('incomplete_snapshot');
    if (
      old.some((r) => r.generation !== removal.generation) ||
      records.some(
        (r) =>
          r.owner === removal.owner &&
          r.key === key &&
          isRemovableContribution(r.namespace) &&
          r.generation !== removal.generation,
      )
    )
      refuse('stale_generation');
    for (let i = records.length - 1; i >= 0; i--) {
      budget.step();
      if (
        records[i].owner === removal.owner &&
        records[i].key === key &&
        CONTRIBUTIONS.has(records[i].namespace)
      )
        records.splice(i, 1);
    }
  }
  return records;
}
