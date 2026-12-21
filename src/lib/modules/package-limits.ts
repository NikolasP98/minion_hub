/** Spec 212 WP1: host-fixed limits. A caller cannot supply larger budgets. */
export const PACKAGE_LIMITS = Object.freeze({
  catalog_bytes: 1_048_576,
  descriptor_bytes: 16_384,
  json_depth: 16,
  identifier_bytes: 96,
  string_bytes: 256,
  package_ids: 128,
  raw_records: 512,
  descriptors: 256,
  versions_per_package: 4,
  roots: 16,
  dependencies_per_descriptor: 16,
  catalog_edges: 2_048,
  claims_per_descriptor: 32,
  catalog_claims: 4_096,
  selected_packages: 64,
  selected_edges: 256,
  graph_depth: 16,
  candidate_trials: 4_096,
  resolution_steps: 65_536,
});
export type PackageLimit = keyof typeof PACKAGE_LIMITS;
export type RefusalCode =
  | 'invalid_manifest'
  | 'unsupported_manifest'
  | 'descriptor_conflict'
  | 'reserved_key'
  | 'ownership_conflict'
  | 'dispatch_collision'
  | 'unsupported_namespace'
  | 'unsupported_host_binding'
  | 'missing_package'
  | 'version_conflict'
  | 'cycle'
  | 'stale_revision'
  | 'stale_generation'
  | 'incomplete_snapshot'
  | 'required_dependency'
  | 'mandatory_package'
  | 'cancelled';
export type PackageRefusal =
  | { ok: false; code: RefusalCode }
  | {
      ok: false;
      code: 'limit_exceeded';
      phase: 'preflight' | 'resolution';
      limit: PackageLimit;
      maximum: number;
      observed: number;
    };

export class PackageRejection extends Error {
  constructor(readonly refusal: PackageRefusal) {
    super(refusal.code);
  }
}
export function refuse(code: RefusalCode): never {
  throw new PackageRejection({ ok: false, code });
}
export function checkLimit(
  limit: PackageLimit,
  observed: number,
  phase: 'preflight' | 'resolution' = 'preflight',
): void {
  const maximum = PACKAGE_LIMITS[limit];
  if (observed > maximum)
    throw new PackageRejection({
      ok: false,
      code: 'limit_exceeded',
      phase,
      limit,
      maximum,
      observed: maximum + 1,
    });
}

/** Stops measuring at cap+1; never encodes an oversized hostile string into another buffer. */
export function byteLength(text: string, maximum: number = PACKAGE_LIMITS.catalog_bytes): number {
  let bytes = 0;
  for (const character of text) {
    const cp = character.codePointAt(0) ?? 0;
    bytes += cp < 128 ? 1 : cp < 2_048 ? 2 : cp < 65_536 ? 3 : 4;
    if (bytes > maximum) return maximum + 1;
  }
  return bytes;
}

/** Encode plain SDK data with bounded depth/bytes, rejecting cycles, getters and non-JSON values. */
export function encodeBounded(value: unknown): string {
  const chunks: string[] = [];
  const ancestors = new Set<object>();
  let size = 0;
  const append = (s: string) => {
    size += byteLength(s);
    checkLimit('catalog_bytes', size);
    chunks.push(s);
  };
  function visit(v: unknown, depth: number): void {
    if (typeof v === 'string') {
      checkLimit('catalog_bytes', byteLength(v));
      append(JSON.stringify(v));
    } else if (
      v === null ||
      typeof v === 'boolean' ||
      (typeof v === 'number' && Number.isFinite(v))
    ) {
      append(JSON.stringify(v));
    } else if (typeof v === 'object') {
      checkLimit('json_depth', depth);
      if (ancestors.has(v)) refuse('invalid_manifest');
      const array = Array.isArray(v);
      if (
        !array &&
        Object.getPrototypeOf(v) !== Object.prototype &&
        Object.getPrototypeOf(v) !== null
      )
        refuse('invalid_manifest');
      ancestors.add(v);
      append(array ? '[' : '{');
      let count = 0;
      for (const key in v) {
        if (!Object.hasOwn(v, key)) refuse('invalid_manifest');
        const property = Object.getOwnPropertyDescriptor(v, key);
        if (!property || !('value' in property)) refuse('invalid_manifest');
        if (array && key !== String(count)) refuse('invalid_manifest');
        if (count++) append(',');
        if (!array) {
          append(JSON.stringify(key));
          append(':');
        }
        visit(property.value, depth + 1);
      }
      if (Array.isArray(v) && count !== v.length) refuse('invalid_manifest');
      append(array ? ']' : '}');
      ancestors.delete(v);
    } else refuse('invalid_manifest');
  }
  visit(value, 1);
  return chunks.join('');
}

export type StructuralFlags = Partial<
  Record<'json_depth' | 'identifier_bytes' | 'string_bytes', number>
>;
const ID_FIELDS = new Set([
  'packageId',
  'key',
  'slot',
  'alias',
  'owner',
  'dependency',
  'contributionId',
  'tenantId',
  'implementation',
  'namespace',
]);

/** Scan before JSON.parse: duplicate properties, finite numbers, depth and string budgets. */
export function scanJson(
  raw: string,
  flags: StructuralFlags,
  nativeIdentities: ReadonlySet<string> = new Set(),
): unknown {
  let i = 0;
  const primitive = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
  const ws = () => {
    while (i < raw.length && /[\t\n\r ]/.test(raw[i])) i++;
  };
  function string(identity: boolean, nativeAlias = false): string {
    const start = i++;
    let escaped = false;
    while (i < raw.length) {
      const c = raw[i++];
      if (!escaped && c === '"') {
        let value: unknown;
        try {
          value = JSON.parse(raw.slice(start, i));
        } catch {
          refuse('invalid_manifest');
        }
        if (typeof value !== 'string') refuse('invalid_manifest');
        const limit = identity ? 'identifier_bytes' : 'string_bytes';
        const length = byteLength(value, PACKAGE_LIMITS[limit]);
        if (length > PACKAGE_LIMITS[limit] && !(nativeAlias && nativeIdentities.has(value)))
          flags[limit] = length;
        return value;
      }
      escaped = !escaped && c === '\\';
    }
    return refuse('invalid_manifest');
  }
  function value(depth: number, field = ''): void {
    ws();
    const c = raw[i];
    if (c === '{' || c === '[') {
      if (depth > PACKAGE_LIMITS.json_depth) {
        flags.json_depth = PACKAGE_LIMITS.json_depth + 1;
        // No recursive descent or allocation beyond the structural ceiling.
        return;
      }
      const object = c === '{';
      const end = object ? '}' : ']';
      const keys = new Set<string>();
      i++;
      ws();
      if (raw[i] === end) {
        i++;
        return;
      }
      for (;;) {
        let key = '';
        if (object) {
          if (raw[i] !== '"') refuse('invalid_manifest');
          key = string(false);
          if (keys.has(key)) refuse('invalid_manifest');
          keys.add(key);
          ws();
          if (raw[i++] !== ':') refuse('invalid_manifest');
        }
        value(depth + 1, key);
        if (flags.json_depth) return;
        ws();
        if (raw[i] === end) {
          i++;
          return;
        }
        if (raw[i++] !== ',') refuse('invalid_manifest');
        ws();
      }
    } else if (c === '"') string(ID_FIELDS.has(field), ['key', 'slot', 'alias'].includes(field));
    else {
      primitive.lastIndex = i;
      const token = primitive.exec(raw);
      if (!token) refuse('invalid_manifest');
      if (!['true', 'false', 'null'].includes(token[0]) && !Number.isFinite(Number(token[0])))
        refuse('invalid_manifest');
      i += token[0].length;
    }
  }
  value(1);
  ws();
  if (flags.json_depth) return null;
  if (i !== raw.length) refuse('invalid_manifest');
  try {
    return JSON.parse(raw);
  } catch {
    return refuse('invalid_manifest');
  }
}

export class ResolutionBudget {
  candidate_trials = 0;
  resolution_steps = 0;
  readonly expansions: Record<string, number> = Object.create(null);
  constructor(private readonly signal?: AbortSignal) {}
  step(): void {
    if (this.signal?.aborted) refuse('cancelled');
    checkLimit('resolution_steps', ++this.resolution_steps, 'resolution');
  }
  trial(): void {
    this.step();
    checkLimit('candidate_trials', ++this.candidate_trials, 'resolution');
  }
}
