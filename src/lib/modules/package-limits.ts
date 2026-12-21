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

/** Account SDK bytes before reporting structural errors; never recurse or invoke accessors. */
export function encodeBounded(value: unknown, flags: StructuralFlags = {}): string {
  const chunks: string[] = [];
  const ancestors = new Set<object>();
  let size = 0;
  const append = (s: string) => {
    size += byteLength(s);
    checkLimit('catalog_bytes', size);
    chunks.push(s);
  };
  const string = (v: string) => {
    // Measure escaped size before allocating JSON's encoded string buffer.
    let encoded = 2;
    for (const c of v) {
      const cp = c.codePointAt(0)!;
      encoded +=
        cp >= 0xd800 && cp <= 0xdfff
          ? 6
          : ['\b', '\t', '\n', '\f', '\r', '"', '\\'].includes(c)
            ? 2
            : cp < 32
              ? 6
              : byteLength(c);
      checkLimit('catalog_bytes', size + encoded);
    }
    append(JSON.stringify(v));
  };
  function* keys(v: object): Generator<string> {
    for (const key in v) yield key;
  }
  type Frame = { value: object; keys: Generator<string>; array: boolean; count: number };
  const stack: Frame[] = [];
  const visit = (v: unknown): void => {
    if (typeof v === 'string') string(v);
    else if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)))
      append(JSON.stringify(v));
    else if (typeof v === 'object') {
      const array = Array.isArray(v);
      if (
        ancestors.has(v) ||
        (!array &&
          Object.getPrototypeOf(v) !== Object.prototype &&
          Object.getPrototypeOf(v) !== null)
      ) {
        flags.invalid_manifest = 1;
        append('null');
        return;
      }
      if (stack.length + 1 > PACKAGE_LIMITS.json_depth)
        flags.json_depth = PACKAGE_LIMITS.json_depth + 1;
      ancestors.add(v);
      append(array ? '[' : '{');
      stack.push({ value: v, keys: keys(v), array, count: 0 });
    } else {
      flags.invalid_manifest = 1;
      append('null');
    }
  };
  visit(value);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    const next = frame.keys.next();
    if (next.done) {
      if (Array.isArray(frame.value) && frame.count !== frame.value.length)
        flags.invalid_manifest = 1;
      append(frame.array ? ']' : '}');
      ancestors.delete(frame.value);
      stack.pop();
      continue;
    }
    const key = next.value;
    if (!Object.hasOwn(frame.value, key)) {
      flags.invalid_manifest = 1;
      continue;
    }
    const property = Object.getOwnPropertyDescriptor(frame.value, key);
    if (frame.array && key !== String(frame.count)) flags.invalid_manifest = 1;
    if (frame.count++) append(',');
    if (!frame.array) {
      string(key);
      append(':');
    }
    if (!property || !('value' in property)) {
      flags.invalid_manifest = 1;
      append('null');
    } else visit(property.value);
  }
  return chunks.join('');
}

export type StructuralFlags = Partial<
  Record<PackageLimit | 'invalid_manifest' | 'incomplete_snapshot', number>
>;
const ARRAY_LIMITS: Readonly<Record<string, { maximum: number; flag: keyof StructuralFlags }>> = {
  dependencies: {
    maximum: PACKAGE_LIMITS.dependencies_per_descriptor,
    flag: 'dependencies_per_descriptor',
  },
  claims: { maximum: PACKAGE_LIMITS.claims_per_descriptor, flag: 'claims_per_descriptor' },
  roots: { maximum: PACKAGE_LIMITS.roots, flag: 'roots' },
  packages: { maximum: PACKAGE_LIMITS.selected_packages, flag: 'selected_packages' },
  edges: { maximum: PACKAGE_LIMITS.selected_edges, flag: 'selected_edges' },
  registry: {
    maximum: PACKAGE_LIMITS.selected_packages * PACKAGE_LIMITS.claims_per_descriptor,
    flag: 'incomplete_snapshot',
  },
  remove: {
    maximum: PACKAGE_LIMITS.selected_packages * PACKAGE_LIMITS.claims_per_descriptor,
    flag: 'incomplete_snapshot',
  },
  disabled: { maximum: PACKAGE_LIMITS.selected_packages, flag: 'incomplete_snapshot' },
};
const ID_FIELDS = new Set([
  'disabled',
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

/** Bounded JSON decoder: never construct an oversized array/object and discard it later. */
export function scanJson(
  raw: string,
  flags: StructuralFlags,
  nativeIdentities: ReadonlySet<string> = new Set(),
  nativeMaximum: number = PACKAGE_LIMITS.identifier_bytes,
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
        const limit = identity ? 'identifier_bytes' : 'string_bytes';
        const maximum = PACKAGE_LIMITS[limit];
        // A JSON escape needs at most six raw characters per decoded byte.
        if (i - start - 2 > 6 * (nativeAlias ? Math.max(maximum, nativeMaximum) : maximum)) {
          flags[limit] = maximum + 1;
          return '';
        }
        let value: unknown;
        try {
          value = JSON.parse(raw.slice(start, i));
        } catch {
          refuse('invalid_manifest');
        }
        if (typeof value !== 'string') refuse('invalid_manifest');
        const length = byteLength(value, PACKAGE_LIMITS[limit]);
        if (length > PACKAGE_LIMITS[limit] && !(nativeAlias && nativeIdentities.has(value))) {
          flags[limit] = length;
          return value.slice(0, maximum + 1);
        }
        return value;
      }
      escaped = !escaped && c === '\\';
    }
    return refuse('invalid_manifest');
  }
  function value(depth: number, field = ''): unknown {
    ws();
    const c = raw[i];
    if (c === '{' || c === '[') {
      if (depth > PACKAGE_LIMITS.json_depth) {
        flags.json_depth = PACKAGE_LIMITS.json_depth + 1;
        // No recursive descent or allocation beyond the structural ceiling.
        return null;
      }
      const object = c === '{';
      const end = object ? '}' : ']';
      const keys = new Set<string>();
      const objectValue: Record<string, unknown> = Object.create(null);
      const arrayValue: unknown[] = [];
      const bound = (Object.hasOwn(ARRAY_LIMITS, field) ? ARRAY_LIMITS[field] : undefined) ?? {
        maximum: PACKAGE_LIMITS.raw_records,
        flag: 'invalid_manifest' as const,
      };
      let count = 0;
      i++;
      ws();
      if (raw[i] === end) {
        i++;
        return object ? objectValue : arrayValue;
      }
      for (;;) {
        let key = '';
        if (object) {
          if (raw[i] !== '"') refuse('invalid_manifest');
          key = string(false);
          if (keys.has(key)) refuse('invalid_manifest');
          if (keys.size <= PACKAGE_LIMITS.raw_records) keys.add(key);
          ws();
          if (raw[i++] !== ':') refuse('invalid_manifest');
        }
        const child = value(depth + 1, object ? key : field);
        if (flags.json_depth) return null;
        count++;
        if (object) {
          if (count <= PACKAGE_LIMITS.raw_records) objectValue[key] = child;
          else flags.invalid_manifest = 1;
        } else if (count <= bound.maximum) arrayValue.push(child);
        else flags[bound.flag] = bound.maximum + 1;
        ws();
        if (raw[i] === end) {
          i++;
          return object ? objectValue : arrayValue;
        }
        if (raw[i++] !== ',') refuse('invalid_manifest');
        ws();
      }
    } else if (c === '"')
      return string(ID_FIELDS.has(field), ['key', 'slot', 'alias'].includes(field));
    else {
      primitive.lastIndex = i;
      const token = primitive.exec(raw);
      if (!token) refuse('invalid_manifest');
      if (!['true', 'false', 'null'].includes(token[0]) && !Number.isFinite(Number(token[0])))
        refuse('invalid_manifest');
      i += token[0].length;
      return token[0] === 'null'
        ? null
        : token[0] === 'true'
          ? true
          : token[0] === 'false'
            ? false
            : Number(token[0]);
    }
  }
  const decoded = value(1);
  ws();
  if (flags.json_depth) return null;
  if (i !== raw.length) refuse('invalid_manifest');
  return decoded;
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
