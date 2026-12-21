import { z } from 'zod';
import { compareVersionStrings } from '$lib/plugins/compat';
import nativeInventory from './package-fixtures/native-inventory.json';
import {
  PACKAGE_LIMITS,
  PackageRejection,
  byteLength,
  checkLimit,
  encodeBounded,
  refuse,
  scanJson,
  type PackageRefusal,
  type StructuralFlags,
  type ResolutionBudget,
} from './package-limits';

const text = z.string();
const id = text.regex(/^[a-z][a-z0-9._-]*$/);
// Tenant identity is host-owned opaque data; existing UUIDs can start with a digit.
const tenantId = text.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const revision = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);
const contracts = z.strictObject({
  hostAbi: text,
  sdk: text,
  server: text,
  eventCatalog: text,
  schemaReader: text,
  schemaWriter: text,
});
const dependency = z.strictObject({ packageId: id, range: text, optional: z.boolean() });
const claim = z.strictObject({
  namespace: text,
  key: text,
  implementation: id,
  slot: text.optional(),
  alias: text.optional(),
});
const manifest = z.strictObject({
  manifestVersion: z.literal(1),
  packageId: id,
  packageVersion: text,
  contracts,
  dependencies: z.array(dependency),
  claims: z.array(claim),
  localizationKey: text,
});
const root = z.strictObject({ packageId: id, range: text });
const installed = z.strictObject({ packageId: id, version: text, optional: z.boolean() });
const edge = z.strictObject({ owner: id, dependency: id, optional: z.boolean() });
const registration = claim.extend({
  owner: id,
  version: text,
  artifact: text,
  provenance: text,
  generation: revision,
});
const snapshot = z.strictObject({
  tenantId,
  revision,
  generation: revision,
  roots: z.array(root),
  packages: z.array(installed),
  edges: z.array(edge),
  registry: z.array(registration),
});
const envelope = z.strictObject({
  tenantId,
  expectedRevision: revision,
  expectedGeneration: revision,
  contracts,
  prior: snapshot,
  roots: z.array(root),
  remove: z.array(z.strictObject({ owner: id, contributionId: id, generation: revision })),
  disabled: z.array(id),
});
const rawRecord = z.strictObject({
  bytes: text.min(1),
  artifact: text.min(1),
  provenance: text.min(1),
});
const nativeIdentities = new Set(
  nativeInventory.records.flatMap((r) => [r.key, ...('alias' in r ? [String(r.alias)] : [])]),
);
const nativeMaximum = Math.max(
  PACKAGE_LIMITS.identifier_bytes,
  ...[...nativeIdentities].map((value) => byteLength(value)),
);

export type PackageManifest = z.infer<typeof manifest>;
export type PackageClaim = z.infer<typeof claim>;
export type PackageRegistration = z.infer<typeof registration>;
export type PackageSnapshot = z.infer<typeof snapshot>;
export type PackageEnvelope = z.infer<typeof envelope>;
export type CatalogDescriptor = {
  manifest: PackageManifest;
  bytes: string;
  artifact: string;
  provenance: string;
};
export type PackageAdmission =
  { ok: true; catalog: CatalogDescriptor[]; envelope: PackageEnvelope } | PackageRefusal;
export const asciiCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function version(v: string): boolean {
  return (
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v) &&
    v
      .split('.')
      .every((s) => Number.isSafeInteger(Number(s)) && Number(s) <= Number.MAX_SAFE_INTEGER)
  );
}
export function assertVersion(v: string): void {
  if (!version(v)) refuse('unsupported_manifest');
}
function comparators(range: string): readonly { op: string; value: string }[] {
  if (range === '*') return [];
  const shorthand = /^([\^~])(.+)$/.exec(range);
  if (shorthand) {
    const v = shorthand[2];
    assertVersion(v);
    const [major, minor, patch] = v.split('.').map(Number);
    const increment = (component: number): number => {
      if (component === Number.MAX_SAFE_INTEGER) refuse('unsupported_manifest');
      return component + 1;
    };
    const upper =
      shorthand[1] === '~'
        ? `${major}.${increment(minor)}.0`
        : major > 0
          ? `${increment(major)}.0.0`
          : minor > 0
            ? `0.${increment(minor)}.0`
            : `0.0.${increment(patch)}`;
    assertVersion(upper);
    return [
      { op: '>=', value: v },
      { op: '<', value: upper },
    ];
  }
  const parts = range.split(' ');
  if (parts.length > 2) refuse('unsupported_manifest');
  return parts.map((part) => {
    const match = /^(>=|<=|>|<|=)?(.+)$/.exec(part);
    if (!match) refuse('unsupported_manifest');
    assertVersion(match[2]);
    return { op: match[1] ?? '=', value: match[2] };
  });
}
export function satisfiesRange(v: string, range: string): boolean {
  return comparators(range).every(({ op, value }) => {
    const n = compareVersionStrings(v, value);
    return op === '>='
      ? n >= 0
      : op === '<='
        ? n <= 0
        : op === '>'
          ? n > 0
          : op === '<'
            ? n < 0
            : n === 0;
  });
}

function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) refuse('invalid_manifest');
  return result.data;
}

function admit(input: unknown, budget?: ResolutionBudget): PackageAdmission {
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse('invalid_manifest');
  // The bounded encoder rejects accessors/cycles before the schema reads any object values.
  // Descriptor raw strings have separate byte accounting, so do not double-count JSON escaping.
  if (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
    refuse('invalid_manifest');
  for (const key in input)
    if (!Object.hasOwn(input, key) || (key !== 'catalog' && key !== 'envelope'))
      refuse('invalid_manifest');
  const catalogProperty = Object.getOwnPropertyDescriptor(input, 'catalog');
  const envelopeProperty = Object.getOwnPropertyDescriptor(input, 'envelope');
  if (
    !catalogProperty ||
    !envelopeProperty ||
    !('value' in catalogProperty) ||
    !('value' in envelopeProperty)
  )
    refuse('invalid_manifest');
  const catalogInput: unknown = catalogProperty.value;
  const envelopeInput: unknown = envelopeProperty.value;
  if (!Array.isArray(catalogInput)) refuse('invalid_manifest');
  const flags: StructuralFlags = {};
  const envelopeRaw =
    typeof envelopeInput === 'string' ? envelopeInput : encodeBounded(envelopeInput, flags);
  let total = byteLength(envelopeRaw);
  checkLimit('catalog_bytes', total);
  const records: z.infer<typeof rawRecord>[] = [];
  let recordBytes = 0;
  const readRecord = (index: number, accountTransport: boolean): z.infer<typeof rawRecord> => {
    const property = Object.getOwnPropertyDescriptor(catalogInput, String(index));
    const entry: unknown = property && 'value' in property ? property.value : undefined;
    const result = { bytes: '', artifact: '', provenance: '' };
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      (Object.getPrototypeOf(entry) !== Object.prototype && Object.getPrototypeOf(entry) !== null)
    ) {
      flags.invalid_manifest = 1;
      return result;
    }
    for (const key in entry) {
      if (!Object.hasOwn(entry, key) || !Object.hasOwn(result, key)) {
        flags.invalid_manifest = 1;
        // Unknown data still consumes transport budget, without calling getters.
        const extra = Object.getOwnPropertyDescriptor(entry, key);
        if (accountTransport && extra && 'value' in extra) {
          total += byteLength(encodeBounded(extra.value, flags));
          checkLimit('catalog_bytes', total);
        }
      }
    }
    for (const key of ['bytes', 'artifact', 'provenance'] as const) {
      const field = Object.getOwnPropertyDescriptor(entry, key);
      if (field && 'value' in field && typeof field.value === 'string') result[key] = field.value;
      else flags.invalid_manifest = 1;
      if (!result[key]) flags.invalid_manifest = 1;
    }
    return result;
  };
  // First complete total-byte accounting, including malformed records. Schema errors wait.
  for (let index = 0; index < catalogInput.length; index++) {
    const raw = readRecord(index, true);
    const bytes = byteLength(raw.bytes);
    total += Math.max(1, bytes) + byteLength(raw.artifact) + byteLength(raw.provenance);
    checkLimit('catalog_bytes', total);
    for (const binding of [raw.artifact, raw.provenance]) {
      const length = byteLength(binding, PACKAGE_LIMITS.string_bytes);
      if (length > PACKAGE_LIMITS.string_bytes) flags.string_bytes = length;
    }
    recordBytes = Math.max(recordBytes, bytes);
    if (records.length <= PACKAGE_LIMITS.raw_records) records.push(raw);
  }
  checkLimit('descriptor_bytes', recordBytes);
  const rawValues: unknown[] = [];
  const ids = new Set<string>();
  const scan = (raw: string): unknown => {
    try {
      return scanJson(raw, flags, nativeIdentities, nativeMaximum);
    } catch (error) {
      if (!(error instanceof PackageRejection) || error.refusal.code !== 'invalid_manifest')
        throw error;
      flags.invalid_manifest = 1;
      return null;
    }
  };
  // Structural rereads beyond retention never charge transport bytes a second time.
  // Scan all bounded headers even when raw_records has saturated, preserving table priority.
  for (let index = 0; index < catalogInput.length; index++) {
    const raw = records[index] ?? readRecord(index, false);
    const value = scan(raw.bytes);
    if (rawValues.length <= PACKAGE_LIMITS.raw_records) rawValues.push(value);
    if (
      value &&
      typeof value === 'object' &&
      'packageId' in value &&
      typeof value.packageId === 'string' &&
      ids.size <= PACKAGE_LIMITS.package_ids
    )
      ids.add(value.packageId);
  }
  const envValue = scan(envelopeRaw);
  for (const limit of ['json_depth', 'identifier_bytes', 'string_bytes'] as const)
    checkLimit(limit, flags[limit] ?? 0);
  checkLimit('package_ids', ids.size);
  checkLimit('raw_records', catalogInput.length);
  // Count bounded decoded headers before schema errors. Conflicting equal-version headers
  // use maximum local counts, so their input order cannot alter a higher-priority bound.
  const headers = new Map<string, { packageId: string; dependencies: number; claims: number }>();
  for (const value of rawValues) {
    if (
      !value ||
      typeof value !== 'object' ||
      !('packageId' in value) ||
      !('packageVersion' in value) ||
      typeof value.packageId !== 'string' ||
      typeof value.packageVersion !== 'string'
    )
      continue;
    const key = `${value.packageId}@${value.packageVersion}`;
    const previous = headers.get(key);
    const dependencies =
      'dependencies' in value && Array.isArray(value.dependencies) ? value.dependencies.length : 0;
    const claims = 'claims' in value && Array.isArray(value.claims) ? value.claims.length : 0;
    headers.set(key, {
      packageId: value.packageId,
      dependencies: Math.max(previous?.dependencies ?? 0, dependencies),
      claims: Math.max(previous?.claims ?? 0, claims),
    });
  }
  checkLimit('descriptors', headers.size);
  const versions = new Map<string, number>();
  for (const h of headers.values()) versions.set(h.packageId, (versions.get(h.packageId) ?? 0) + 1);
  checkLimit('versions_per_package', Math.max(0, ...versions.values()));
  checkLimit('roots', flags.roots ?? 0);
  checkLimit('dependencies_per_descriptor', flags.dependencies_per_descriptor ?? 0);
  checkLimit(
    'catalog_edges',
    [...headers.values()].reduce((n, h) => n + h.dependencies, 0),
  );
  checkLimit('claims_per_descriptor', flags.claims_per_descriptor ?? 0);
  checkLimit(
    'catalog_claims',
    [...headers.values()].reduce((n, h) => n + h.claims, 0),
  );
  checkLimit('selected_packages', flags.selected_packages ?? 0, 'resolution');
  checkLimit('selected_edges', flags.selected_edges ?? 0, 'resolution');
  if (flags.invalid_manifest) refuse('invalid_manifest');
  const env = parse(envelope, envValue);
  const parsed = rawValues.map((value) => {
    budget?.step();
    if (
      value &&
      typeof value === 'object' &&
      'manifestVersion' in value &&
      value.manifestVersion !== 1
    )
      refuse('unsupported_manifest');
    return parse(manifest, value);
  });
  const unique = new Map<string, CatalogDescriptor>();
  let conflict = false;
  for (let i = 0; i < parsed.length; i++) {
    const m = parsed[i];
    const r = records[i];
    const key = `${m.packageId}@${m.packageVersion}`;
    const previous = unique.get(key);
    if (
      previous &&
      (previous.bytes !== r.bytes ||
        previous.artifact !== r.artifact ||
        previous.provenance !== r.provenance)
    )
      conflict = true;
    else unique.set(key, { manifest: m, ...r });
  }
  const catalog = [...unique.values()].sort(
    (a, b) =>
      asciiCompare(a.manifest.packageId, b.manifest.packageId) ||
      asciiCompare(a.manifest.packageVersion, b.manifest.packageVersion),
  );
  if (flags.incomplete_snapshot) refuse('incomplete_snapshot');
  if (conflict) refuse('descriptor_conflict');
  for (const d of catalog) {
    assertVersion(d.manifest.packageVersion);
    Object.values(d.manifest.contracts).forEach((range) => {
      budget?.step();
      comparators(range);
    });
    const deps = new Set<string>();
    for (const dep of d.manifest.dependencies) {
      budget?.step();
      comparators(dep.range);
      if (deps.has(dep.packageId)) refuse('invalid_manifest');
      deps.add(dep.packageId);
    }
  }
  for (const r of [...env.roots, ...env.prior.roots]) comparators(r.range);
  Object.values(env.contracts).forEach(assertVersion);
  return { ok: true, catalog, envelope: env };
}

export function admitPackageInput(input: unknown, budget?: ResolutionBudget): PackageAdmission {
  try {
    return admit(input, budget);
  } catch (error) {
    if (error instanceof PackageRejection) return error.refusal;
    throw error;
  }
}
