/**
 * Spec 204 slice 2, step 2.1: the pure half of the `spec204-shadow-compare` operator job.
 * Parses the run manifest, the operator destination registry and approved source exports,
 * guards the destination before any connection, normalizes exports with the Hub's own
 * channel mapping, compares candidate state and builds the redacted receipt.
 *
 * Isolation is structural: this module, storage.ts, job.ts and cli.ts import only Node
 * built-ins, `postgres` and the pure channel-projection module (contract.test.ts checks it).
 * Spec: minion-meta specs/204-gateway-replica-parity/spec.md, "Shadow storage and
 * comparison receipt" and S2-T1.
 */
import { createHash, createHmac } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  CHANNEL_TYPES,
  gatewayConfigToChannelRows,
  toResolvedChannels,
  type BindingRow,
  type ChannelRow,
  type GatewayConfig,
} from '../../services/channel-projection';

export const JOB = 'spec204-shadow-compare';
export const RECEIPT_SCHEMA_VERSION = 1;
export const CANDIDATE_MARKER = 'spec204-shadow-candidate:v1';

/**
 * The fixed destination allowlist. Production IDs are added together with signed-manifest
 * verification; until then this build can only write the synthetic fixture destination.
 */
// TODO(handoff): add production destination IDs only together with signed-manifest verification
// (owner signature over fields, record set, owner map, endpoints, key owners, retention, expiry). minion-meta proposals/2026-12-14-spec204-shadow-compare-open-items.md
export const CANDIDATE_DESTINATIONS: readonly string[] = ['spec204-candidate-fixture'];
/** Canonical stores refused by name before the registry is consulted. */
export const CANONICAL_DESTINATIONS: readonly string[] = [
  'hub-canonical',
  'hub-supabase',
  'gateway-default',
  'gateway-faces',
];
/** Environment names that hold canonical connection strings; a registry may not use them. */
const CANONICAL_URL_ENVS = [
  'SUPABASE_DB_URL',
  'DATABASE_URL',
  'TURSO_DB_URL',
  'HUB_TEST_DB_URL',
  'MINION_QC_DATABASE_URL',
];

export type RefusalCode =
  | 'manifest-invalid'
  | 'registry-invalid'
  | 'export-invalid'
  | 'unapproved-export'
  | 'export-revision'
  | 'export-regressed'
  | 'export-conflict'
  | 'missing-destination'
  | 'unknown-destination'
  | 'canonical-destination'
  | 'destination-invalid'
  | 'alias-key'
  | 'run-expired'
  | 'run-stopped'
  | 'run-discarded'
  | 'not-expired'
  | 'candidate-unavailable'
  | 'candidate-marker'
  | 'candidate-write-failed'
  | 'receipt-store';

/** Every refusal carries a bounded code only: never a value, path, URL or driver message. */
export class ShadowRefusal extends Error {
  constructor(readonly code: RefusalCode) {
    super(code);
  }
}

function ensure(condition: unknown, code: RefusalCode): asserts condition {
  if (!condition) throw new ShadowRefusal(code);
}

type Json = Record<string, unknown>;
const record = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: Json, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const hex = (length: number) => new RegExp(`^[0-9a-f]{${length}}$`);
const isoMs = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  new Date(value).toISOString() === value;
const STORE = /^store-[0-9a-f]{16}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CANDIDATE_DB = /^spec204_shadow_[a-z0-9_]{1,48}$/;
const WRITER_ROLE = /^spec204_shadow_[a-z0-9_]{1,40}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
export const MAX_INPUT_BYTES = 4 * 1024 * 1024;

export function parseJson(text: string, code: RefusalCode): unknown {
  ensure(text.length <= MAX_INPUT_BYTES, code);
  try {
    return JSON.parse(text);
  } catch {
    throw new ShadowRefusal(code);
  }
}

export const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

/** Canonical JSON: sorted keys at every depth, so digests do not depend on key order. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (record(value)) {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

// ── Run manifest ────────────────────────────────────────────────────────────────

export type Family = 'channels';
// TODO(handoff): only the channel family is mapped. Agents, workspace prompts (object writes), pairing,
// credential and ledger metadata, skills and schedules need their own pure mappers. minion-meta proposals/2026-12-14-spec204-shadow-compare-open-items.md
export const FAMILIES: readonly Family[] = ['channels'];

export interface ApprovedExport {
  sourceStore: string;
  sequence: number;
  sha256: string;
}
export interface Manifest {
  version: 1;
  job: typeof JOB;
  cohort: string;
  runId: string;
  /** Validated by resolveDestination, so a bad selector gets its own refusal code. */
  destination: unknown;
  hubRevision: string;
  gatewayRevision: string;
  bindingRevision: number;
  families: Family[];
  sources: string[];
  orgs: string[];
  exports: ApprovedExport[];
  approvedBy: string;
  evidenceMaxAgeSeconds: number;
  expiresAt: string;
}

const MANIFEST_KEYS = [
  'version',
  'job',
  'cohort',
  'runId',
  'destination',
  'hubRevision',
  'gatewayRevision',
  'bindingRevision',
  'families',
  'sources',
  'orgs',
  'exports',
  'approvedBy',
  'evidenceMaxAgeSeconds',
  'expiresAt',
];

const uniqueStrings = (value: unknown, pattern: RegExp, min = 1): value is string[] =>
  Array.isArray(value) &&
  value.length >= min &&
  value.length <= 256 &&
  value.every((item) => typeof item === 'string' && pattern.test(item)) &&
  new Set(value).size === value.length;
const positiveInt = (value: unknown, max = 2 ** 31 - 1): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= max;

/** The manifest may name the destination as missing; every other field must be valid. */
export function parseManifest(text: string): Manifest {
  const raw = parseJson(text, 'manifest-invalid');
  ensure(record(raw), 'manifest-invalid');
  const keys = Object.keys(raw).filter((key) => key !== 'destination');
  ensure(
    keys.length === MANIFEST_KEYS.length - 1 && keys.every((key) => MANIFEST_KEYS.includes(key)),
    'manifest-invalid',
  );
  const exportsValid =
    Array.isArray(raw.exports) &&
    raw.exports.length >= 1 &&
    raw.exports.length <= 256 &&
    raw.exports.every(
      (entry) =>
        record(entry) &&
        exactKeys(entry, ['sourceStore', 'sequence', 'sha256']) &&
        typeof entry.sourceStore === 'string' &&
        STORE.test(entry.sourceStore) &&
        positiveInt(entry.sequence) &&
        typeof entry.sha256 === 'string' &&
        hex(64).test(entry.sha256),
    );
  ensure(
    raw.version === 1 &&
      raw.job === JOB &&
      typeof raw.cohort === 'string' &&
      NAME.test(raw.cohort) &&
      typeof raw.runId === 'string' &&
      NAME.test(raw.runId) &&
      typeof raw.hubRevision === 'string' &&
      hex(40).test(raw.hubRevision) &&
      typeof raw.gatewayRevision === 'string' &&
      hex(40).test(raw.gatewayRevision) &&
      positiveInt(raw.bindingRevision) &&
      uniqueStrings(raw.families, /^channels$/) &&
      uniqueStrings(raw.sources, STORE) &&
      uniqueStrings(raw.orgs, UUID) &&
      exportsValid &&
      typeof raw.approvedBy === 'string' &&
      NAME.test(raw.approvedBy) &&
      positiveInt(raw.evidenceMaxAgeSeconds, 30 * 86_400) &&
      isoMs(raw.expiresAt),
    'manifest-invalid',
  );
  const manifest = raw as unknown as Manifest;
  // Each approved snapshot belongs to an approved store and has one sequence position.
  const positions = manifest.exports.map((entry) => `${entry.sourceStore}:${entry.sequence}`);
  ensure(
    manifest.exports.every((entry) => manifest.sources.includes(entry.sourceStore)) &&
      new Set(positions).size === positions.length,
    'manifest-invalid',
  );
  return manifest;
}

// ── Destination registry and guard ──────────────────────────────────────────────

export interface ResolvedDestination {
  id: string;
  writerUrl: string;
  adminUrl: string;
  writerRole: string;
  database: string;
  receiptRoot: string;
}

const REGISTRY_ENTRY_KEYS = ['writerUrlEnv', 'adminUrlEnv', 'writerRole', 'receiptRoot'];

function candidateUrl(raw: string | undefined, role: string | null): { url: string; db: string } {
  ensure(raw, 'destination-invalid');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ShadowRefusal('destination-invalid');
  }
  const db = decodeURIComponent(url.pathname.slice(1));
  ensure(
    ['postgres:', 'postgresql:'].includes(url.protocol) &&
      url.hostname &&
      !url.search &&
      !url.hash &&
      CANDIDATE_DB.test(db) &&
      (role === null || url.username === role),
    'destination-invalid',
  );
  return { url: raw, db };
}

/**
 * Resolve the manifest's destination through the operator registry. Every refusal happens
 * here, before any client exists: missing, unknown, canonical, or a registry entry that
 * points at a canonical connection or a database outside the candidate naming contract.
 */
export function resolveDestination(
  selector: unknown,
  registryText: string,
  env: Readonly<Record<string, string | undefined>>,
): ResolvedDestination {
  ensure(typeof selector === 'string' && selector.length > 0, 'missing-destination');
  ensure(!CANONICAL_DESTINATIONS.includes(selector), 'canonical-destination');
  ensure(CANDIDATE_DESTINATIONS.includes(selector), 'unknown-destination');
  const registry = parseJson(registryText, 'registry-invalid');
  ensure(
    record(registry) &&
      exactKeys(registry, ['version', 'destinations']) &&
      registry.version === 1 &&
      record(registry.destinations),
    'registry-invalid',
  );
  const entry = Object.hasOwn(registry.destinations, selector)
    ? registry.destinations[selector]
    : undefined;
  ensure(entry !== undefined, 'unknown-destination');
  ensure(record(entry), 'registry-invalid');
  ensure(entry.canonical !== true, 'canonical-destination');
  ensure(
    exactKeys(entry, REGISTRY_ENTRY_KEYS) &&
      typeof entry.writerUrlEnv === 'string' &&
      ENV_NAME.test(entry.writerUrlEnv) &&
      typeof entry.adminUrlEnv === 'string' &&
      ENV_NAME.test(entry.adminUrlEnv) &&
      entry.writerUrlEnv !== entry.adminUrlEnv &&
      typeof entry.writerRole === 'string' &&
      WRITER_ROLE.test(entry.writerRole) &&
      typeof entry.receiptRoot === 'string' &&
      isAbsolute(entry.receiptRoot),
    'registry-invalid',
  );
  ensure(
    !CANONICAL_URL_ENVS.includes(entry.writerUrlEnv) &&
      !CANONICAL_URL_ENVS.includes(entry.adminUrlEnv),
    'canonical-destination',
  );
  const writer = candidateUrl(env[entry.writerUrlEnv], entry.writerRole);
  const admin = candidateUrl(env[entry.adminUrlEnv], null);
  ensure(admin.db === writer.db, 'destination-invalid');
  return {
    id: selector,
    writerUrl: writer.url,
    adminUrl: admin.url,
    writerRole: entry.writerRole,
    database: writer.db,
    receiptRoot: entry.receiptRoot,
  };
}

export function parseAliasKey(raw: string | undefined): Buffer {
  ensure(typeof raw === 'string' && /^[0-9a-f]{64,128}$/.test(raw), 'alias-key');
  return Buffer.from(raw, 'hex');
}

// ── Approved exports ────────────────────────────────────────────────────────────

export interface SourceExport {
  sourceStore: string;
  sequence: number;
  /** sha256 of the exact export bytes: the approved, immutable source revision. */
  revision: string;
  exportedAt: string;
  config: GatewayConfig;
}

const EXPORT_KEYS = [
  'version',
  'kind',
  'sourceStore',
  'gatewayRevision',
  'sequence',
  'exportedAt',
  'config',
];

function validConfig(config: unknown): config is GatewayConfig {
  if (!record(config)) return false;
  const { channels, bindings } = config;
  if (bindings !== undefined && !(Array.isArray(bindings) && bindings.every(record))) return false;
  if (channels === undefined) return true;
  if (!record(channels)) return false;
  const accountOrgs = channels.accountOrgs;
  if (accountOrgs !== undefined) {
    if (!record(accountOrgs)) return false;
    for (const byAccount of Object.values(accountOrgs)) {
      if (!record(byAccount)) return false;
      for (const owners of Object.values(byAccount)) {
        if (!Array.isArray(owners) || !owners.every((owner) => typeof owner === 'string'))
          return false;
      }
    }
  }
  return CHANNEL_TYPES.every((type) => {
    const typeConfig = channels[type];
    return (
      typeConfig === undefined ||
      (record(typeConfig) &&
        (typeConfig.accounts === undefined ||
          (record(typeConfig.accounts) && Object.values(typeConfig.accounts).every(record))))
    );
  });
}

/**
 * Only an export whose exact bytes the manifest approved can enter the job.
 * TODO(handoff): no read-only export producer exists yet; production exports need one that reads
 * config.get through a repeatable read-only path and emits this shape. minion-meta proposals/2026-12-14-spec204-shadow-compare-open-items.md
 */
export function parseExport(text: string, manifest: Manifest): SourceExport {
  const raw = parseJson(text, 'export-invalid');
  ensure(
    record(raw) &&
      exactKeys(raw, EXPORT_KEYS) &&
      raw.version === 1 &&
      raw.kind === 'spec204-source-export' &&
      typeof raw.sourceStore === 'string' &&
      STORE.test(raw.sourceStore) &&
      typeof raw.gatewayRevision === 'string' &&
      positiveInt(raw.sequence) &&
      isoMs(raw.exportedAt) &&
      validConfig(raw.config),
    'export-invalid',
  );
  const revision = sha256(text);
  ensure(
    manifest.exports.some(
      (entry) =>
        entry.sourceStore === raw.sourceStore &&
        entry.sequence === raw.sequence &&
        entry.sha256 === revision,
    ),
    'unapproved-export',
  );
  ensure(raw.gatewayRevision === manifest.gatewayRevision, 'export-revision');
  return {
    sourceStore: raw.sourceStore as string,
    sequence: raw.sequence as number,
    revision,
    exportedAt: raw.exportedAt as string,
    config: raw.config as GatewayConfig,
  };
}

// ── Pure normalization through the Hub's own channel mapping ────────────────────

export interface ChannelValue {
  channel: ChannelRow;
  bindings: BindingRow[];
}
export interface NormalizedRecord {
  family: Family;
  sourceStore: string;
  /** `<type>/<accountId>`, scoped by sourceStore so equal legacy keys never collide. */
  sourceKey: string;
  orgId: string;
  value: ChannelValue;
}
export type ExclusionReason = 'out-of-scope' | 'ownership-unresolved' | 'ownership-ambiguous';
export interface ExcludedRecord {
  family: Family;
  sourceStore: string;
  sourceKey: string;
  reason: ExclusionReason;
}

export function normalizeExport(
  source: SourceExport,
  orgs: readonly string[],
): { records: NormalizedRecord[]; excluded: ExcludedRecord[] } {
  const { config } = source;
  const accountOrgs = config.channels?.accountOrgs ?? {};
  const rowsByOrg = new Map<string, ReturnType<typeof gatewayConfigToChannelRows>>();
  const records: NormalizedRecord[] = [];
  const excluded: ExcludedRecord[] = [];
  for (const type of CHANNEL_TYPES) {
    for (const accountId of Object.keys(config.channels?.[type]?.accounts ?? {}).sort()) {
      const sourceKey = `${type}/${accountId}`;
      const owners = [...new Set(accountOrgs[type]?.[accountId] ?? [])];
      const scope = { family: 'channels' as const, sourceStore: source.sourceStore, sourceKey };
      // Missing or shared ownership fails closed (spec FR-02): quarantined, never copied.
      if (owners.length !== 1) {
        excluded.push({
          ...scope,
          reason: owners.length ? 'ownership-ambiguous' : 'ownership-unresolved',
        });
        continue;
      }
      const [orgId] = owners;
      if (!orgs.includes(orgId)) {
        excluded.push({ ...scope, reason: 'out-of-scope' });
        continue;
      }
      if (!rowsByOrg.has(orgId)) rowsByOrg.set(orgId, gatewayConfigToChannelRows(config, orgId));
      const row = rowsByOrg
        .get(orgId)!
        .find((item) => item.channel.type === type && item.channel.accountId === accountId)!;
      records.push({ ...scope, orgId, value: { channel: row.channel, bindings: row.bindings } });
    }
  }
  return { records, excluded };
}

/** Digest of the resolved state the gateway would hydrate, via the Hub's own projection. */
export function resolvedDigest(orgId: string | null, value: ChannelValue | null): string {
  if (!value) return sha256('null');
  const [item] = toResolvedChannels([{ ...value.channel, tenantId: orgId ?? undefined }]);
  return sha256(
    stableJson({
      item: item ?? null,
      label: value.channel.label,
      status: value.channel.status,
      bindings: value.bindings,
    }),
  );
}

// ── Comparison and receipt ──────────────────────────────────────────────────────

export interface CandidateRow {
  family: Family;
  sourceStore: string;
  sourceKey: string;
  orgId: string | null;
  value: ChannelValue | null;
  tombstone: boolean;
  sourceRevision: string;
  sourceSequence: number;
}
export interface CandidateCursor {
  sourceStore: string;
  sequence: number;
  revision: string;
}
export interface CandidateState {
  rows: CandidateRow[];
  cursors: CandidateCursor[];
}
export interface WriteSummary {
  sourceStore: string;
  sequence: number;
  upserted: number;
  tombstoned: number;
  replay: boolean;
}

export type Disposition = 'missing' | 'stale' | 'divergent' | 'complete';
export interface ReceiptRecord {
  family: Family;
  store: string;
  org: string | null;
  record: string;
  type: string;
  sourceRevision: string;
  candidateRevision: string | null;
  tombstone: boolean;
  disposition: Disposition;
}
export interface Receipt {
  schemaVersion: typeof RECEIPT_SCHEMA_VERSION;
  job: typeof JOB;
  cohort: string;
  runId: string;
  destination: string;
  hubRevision: string;
  gatewayRevision: string;
  bindingRevision: number;
  approvedBy: string;
  generatedAt: string;
  expiresAt: string;
  status: 'complete' | 'incomplete';
  error: RefusalCode | null;
  sources: {
    store: string;
    sequence: number | null;
    revision: string | null;
    exportedAt: string | null;
    evidence: 'current' | 'expired' | 'missing';
  }[];
  candidate: { available: boolean; revision: string | null; cursors: CandidateCursor[] };
  writes: WriteSummary[];
  families: {
    family: Family;
    expected: number;
    compared: number;
    complete: number;
    missing: number;
    stale: number;
    divergent: number;
    quarantined: number;
    excluded: number;
    eligible: boolean;
  }[];
  records: ReceiptRecord[];
  excluded: {
    family: Family;
    store: string;
    record: string;
    type: string;
    reason: ExclusionReason;
    signOff: string | null;
  }[];
}

export function aliasFor(key: Buffer, kind: 'org' | 'record', value: string): string {
  return `${kind}-${createHmac('sha256', key).update(`${kind}\0${value}`).digest('hex').slice(0, 16)}`;
}

export interface CompareInput {
  manifest: Manifest;
  destination: string;
  /** The latest approved export per source store; stores without one are reported missing. */
  exports: SourceExport[];
  /** null when the candidate could not be read: every expected record is then missing. */
  candidate: CandidateState | null;
  writes: WriteSummary[];
  error: RefusalCode | null;
  now: number;
  aliasKey: Buffer;
}

export function buildReceipt(input: CompareInput): Receipt {
  const { manifest, candidate, now, aliasKey } = input;
  const records: ReceiptRecord[] = [];
  const excluded: Receipt['excluded'] = [];
  const sources: Receipt['sources'] = [];
  let expected = 0;
  let quarantined = 0;
  const recordAlias = (store: string, key: string) =>
    aliasFor(aliasKey, 'record', `channels\0${store}\0${key}`);
  const typeOf = (key: string) => key.slice(0, key.indexOf('/'));

  for (const store of manifest.sources) {
    const source = input.exports.find((item) => item.sourceStore === store);
    if (!source) {
      sources.push({
        store,
        sequence: null,
        revision: null,
        exportedAt: null,
        evidence: 'missing',
      });
      continue;
    }
    const expired = Date.parse(source.exportedAt) + manifest.evidenceMaxAgeSeconds * 1000 < now;
    sources.push({
      store,
      sequence: source.sequence,
      revision: source.revision,
      exportedAt: source.exportedAt,
      evidence: expired ? 'expired' : 'current',
    });
    const normalized = normalizeExport(source, manifest.orgs);
    for (const item of normalized.excluded) {
      if (item.reason !== 'out-of-scope') quarantined += 1;
      excluded.push({
        family: item.family,
        store,
        record: recordAlias(store, item.sourceKey),
        type: typeOf(item.sourceKey),
        reason: item.reason,
        // Scope exclusions are covered by the approved manifest; quarantine needs the owner.
        signOff: item.reason === 'out-of-scope' ? manifest.approvedBy : null,
      });
    }
    const rows = new Map(
      (candidate?.rows ?? [])
        .filter((row) => row.family === 'channels' && row.sourceStore === store)
        .map((row) => [row.sourceKey, row]),
    );
    const base = (key: string, orgId: string | null) => ({
      family: 'channels' as const,
      store,
      org: orgId ? aliasFor(aliasKey, 'org', orgId) : null,
      record: recordAlias(store, key),
      type: typeOf(key),
      sourceRevision: source.revision,
    });
    for (const item of normalized.records) {
      expected += 1;
      const row = rows.get(item.sourceKey);
      rows.delete(item.sourceKey);
      let disposition: Disposition;
      if (!row || row.tombstone) disposition = 'missing';
      else if (row.sourceRevision !== source.revision || expired) disposition = 'stale';
      else if (
        row.orgId !== item.orgId ||
        resolvedDigest(row.orgId, row.value) !== resolvedDigest(item.orgId, item.value)
      )
        disposition = 'divergent';
      else disposition = 'complete';
      records.push({
        ...base(item.sourceKey, item.orgId),
        candidateRevision: row?.sourceRevision ?? null,
        tombstone: false,
        disposition,
      });
    }
    // Candidate rows the source no longer has: an agreed tombstone is complete; a live row
    // at the same revision is divergent; anything at another revision is stale.
    for (const row of rows.values()) {
      const current = row.sourceRevision === source.revision && !expired;
      records.push({
        ...base(row.sourceKey, row.orgId),
        candidateRevision: row.sourceRevision,
        tombstone: row.tombstone,
        disposition: !current ? 'stale' : row.tombstone ? 'complete' : 'divergent',
      });
    }
  }
  records.sort((a, b) => a.record.localeCompare(b.record));
  excluded.sort((a, b) => a.record.localeCompare(b.record));

  const count = (disposition: Disposition) =>
    records.filter((item) => item.disposition === disposition).length;
  const missingSource = sources.some((item) => item.evidence === 'missing');
  const family = {
    family: 'channels' as const,
    expected,
    compared: records.filter((item) => !item.tombstone && item.disposition !== 'missing').length,
    complete: count('complete'),
    missing: count('missing'),
    stale: count('stale'),
    divergent: count('divergent'),
    quarantined,
    excluded: excluded.length - quarantined,
    eligible: false,
  };
  family.eligible =
    input.error === null &&
    candidate !== null &&
    !missingSource &&
    quarantined === 0 &&
    family.missing + family.stale + family.divergent === 0;
  const cursors = [...(candidate?.cursors ?? [])].sort((a, b) =>
    a.sourceStore.localeCompare(b.sourceStore),
  );
  return {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    job: JOB,
    cohort: manifest.cohort,
    runId: manifest.runId,
    destination: input.destination,
    hubRevision: manifest.hubRevision,
    gatewayRevision: manifest.gatewayRevision,
    bindingRevision: manifest.bindingRevision,
    approvedBy: manifest.approvedBy,
    generatedAt: new Date(now).toISOString(),
    expiresAt: manifest.expiresAt,
    status: family.eligible ? 'complete' : 'incomplete',
    error: input.error,
    sources,
    candidate: {
      available: candidate !== null,
      revision: candidate ? sha256(stableJson(cursors)) : null,
      cursors,
    },
    writes: input.writes,
    families: [family],
    records,
    excluded,
  };
}

export type RunMarker = 'stop' | 'discard' | 'expired';

/** Whether a receipt may count toward the next gate. Stop, discard and expiry end it. */
export function advancementStatus(
  receipt: Receipt | null,
  markers: readonly RunMarker[],
  now: number,
): { eligible: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!receipt) reasons.push('no-receipt');
  else {
    if (receipt.status !== 'complete') reasons.push('incomplete');
    if (now >= Date.parse(receipt.expiresAt)) reasons.push('expired');
  }
  for (const marker of markers) reasons.push(`marker-${marker}`);
  return { eligible: reasons.length === 0, reasons: [...new Set(reasons)] };
}

/** One line for general logs: counts and codes only. */
export function summaryLine(command: string, receipt: Receipt | null, code: string): string {
  if (!receipt) return `${JOB} ${command} ${code}`;
  const [family] = receipt.families;
  return (
    `${JOB} ${command} ${code} | ${family.family} expected=${family.expected} ` +
    `complete=${family.complete} missing=${family.missing} stale=${family.stale} ` +
    `divergent=${family.divergent} quarantined=${family.quarantined} excluded=${family.excluded}`
  );
}
