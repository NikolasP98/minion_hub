import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { withOrgCoreTransaction, type CoreTx } from '$server/db/with-org-core';
import {
  OperatorAuthorityError,
  readOperatorAuthorityForWriteInTx,
  sqlStateOf,
} from '$server/auth/active-operator-principal';
import { composeFreshCapabilitiesFromAuthorityRows } from './rbac.service';

type Environment = 'dev' | 'prd';
type Operation =
  | 'certifySession'
  | 'certifySessionGrant'
  | 'revokeSessionAuthority'
  | 'readCertifiedSessionByKey'
  | 'readCertifiedSessionById';
type RefusalCode =
  | 'invalid-input'
  | 'inactive-certifier'
  | 'uncertified-delegate'
  | 'not-placed'
  | 'target-scope-mismatch'
  | 'unknown-resource'
  | 'held-resource'
  | 'revoked-resource'
  | 'conflicting-identity'
  | 'stale-generation'
  | 'request-conflict'
  | 'retryable-conflict'
  | 'unavailable';
class Refusal extends Error {
  constructor(readonly code: RefusalCode) {
    super(code);
  }
}
function refuse(code: RefusalCode): never {
  throw new Refusal(code);
}

export interface PolicySelector {
  actorId: string;
  ownerOrgId: string;
  gatewayId: string;
  environment: Environment;
  action: Operation;
  canonicalKey: string;
}
export interface LockedPolicy extends Record<string, unknown> {
  policyId: string;
  revision: string;
  kind: 'owner' | 'delegate';
  actorId: string;
  ownerOrgId: string;
  gatewayId: string;
  environment: Environment;
  canonicalKey: string;
  actions: readonly Operation[];
  delegationRef: string | null;
  /** PostgreSQL timestamp text preserves precision across the policy boundary. */
  notBefore: string;
  expiresAt: string;
  revoked: boolean;
}
/** No implementation is supplied in shipping composition. A policy provider owns
 * its transaction fence, including absent lookups, and returns current SQL rows. */
export interface AuthorityDependencies {
  schema: string;
  transaction<T>(fn: (tx: CoreTx) => Promise<T>): Promise<T>;
  /** Opaque-object identity verification, never structural principal acceptance. */
  readVerifiedHost(
    context: object,
  ): { actorId: string; gatewayId: string; environment: Environment } | null;
  readLockedPolicy(
    tx: CoreTx,
    selector: PolicySelector,
  ): Promise<{
    snapshot: LockedPolicy;
    validateBeforeCommit(): Promise<LockedPolicy | null>;
  } | null>;
}

const bytes = (max: number) =>
  z
    .string()
    .refine(
      (v) =>
        !v.includes('\0') &&
        Buffer.from(v, 'utf8').toString('utf8') === v &&
        Buffer.byteLength(v, 'utf8') >= 1 &&
        Buffer.byteLength(v, 'utf8') <= max,
    );
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const generation = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .max(19)
  .pipe(z.string().refine((v) => BigInt(v) <= 9223372036854775807n));
const provenance = z.array(bytes(512)).min(1).max(32);
const scope = { gatewayId: uuid, environment: z.enum(['dev', 'prd']), ownerOrgId: uuid };
const key = { ...scope, canonicalKey: bytes(512) };
const evidence = {
  requestId: bytes(200),
  expectedGeneration: generation,
  certificationReceipt: bytes(200),
  provenance,
};
const sessionSchema = z.strictObject({
  ...key,
  ...evidence,
  sessionId: bytes(512),
  personalOwnerProfileId: uuid.nullable(),
  storageDomainId: bytes(200),
  storageIncarnation: bytes(200),
  transcriptLocator: bytes(4096).refine(
    (v) => posix.isAbsolute(v) && posix.normalize(v) === v && !/[\\*?[\]\x00-\x1f]/.test(v),
  ),
  state: z.enum(['certified', 'held', 'revoked']),
});
const grantSchema = z.strictObject({
  ...key,
  ...evidence,
  grantId: bytes(200),
  granteeOrgId: uuid,
  subjectId: bytes(200),
  resourceType: z.literal('session'),
  actions: z
    .array(z.enum(['sessions.list', 'sessions.preview', 'chat.history']))
    .min(1)
    .max(3)
    .refine((a) => new Set(a).size === a.length),
  fields: z
    .array(bytes(100).refine((v) => !/[.*[\]\x00-\x1f]/.test(v)))
    .max(64)
    .refine((a) => new Set(a).size === a.length),
  expiresAt: z.iso.datetime({ offset: true }),
});
const revokeSchema = z.strictObject({ ...key, ...evidence, grantId: bytes(200).optional() });
const keySchema = z.strictObject(key);
const idSchema = z.strictObject({ ...scope, sessionId: bytes(512) });
type SessionInput = z.infer<typeof sessionSchema>;
type GrantInput = z.infer<typeof grantSchema>;
type RevokeInput = z.infer<typeof revokeSchema>;
type Mutation = SessionInput | GrantInput | RevokeInput;
type Scope = z.infer<typeof keySchema>;
type Certificate = Omit<SessionInput, 'requestId' | 'expectedGeneration'> & {
  generation: string;
  certifierId: string;
  delegationRef: string | null;
  lastRequestId: string;
  lastRequestDigest: string;
};
export interface SessionReceipt {
  version: 1;
  operation: Operation;
  requestId: string;
  requestDigest: string;
  gatewayId: string;
  environment: Environment;
  ownerOrgId: string;
  canonicalKey: string;
  sessionId: string;
  generation: string;
  state: Certificate['state'];
  grantId?: string;
  certificationReceipt: string;
  certifierId: string;
  delegationRef: string | null;
  provenance: string[];
  certifierPolicyId: string;
  certifierPolicyRevision: string;
  policyCheckedAt: string;
  committedAt: string;
}
type MutationResult =
  { status: 'committed'; receipt: SessionReceipt } | { status: 'refused'; code: RefusalCode };
type ReadResult =
  | { status: 'certified'; record: Certificate & { grants: Record<string, unknown>[] } }
  | { status: 'absent' | 'held' | 'revoked' | 'conflict' | 'unavailable' };
const canonicalJson = (value: unknown): string => {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v))
        .join(',') +
      '}'
    );
  const encoded = JSON.stringify(value);
  if (encoded === undefined) refuse('invalid-input');
  return encoded;
};
const digest = (operation: Operation, input: Mutation) =>
  createHash('sha256').update(canonicalJson({ operation, input })).digest('hex');
function relation(deps: AuthorityDependencies, name: string) {
  if (!/^[a-z_][a-z0-9_]*$/.test(deps.schema)) refuse('unavailable');
  return sql`${sql.identifier(deps.schema)}.${sql.identifier(name)}`;
}
function predicate(s: Scope) {
  return sql`logical_gateway_id=${s.gatewayId}::uuid and environment=${s.environment} and canonical_key=${s.canonicalKey}`;
}
const certificateColumns = sql`logical_gateway_id::text as "gatewayId",environment,canonical_key as "canonicalKey",session_id as "sessionId",
  owner_org_id::text as "ownerOrgId",personal_owner_profile_id::text as "personalOwnerProfileId",storage_domain_id as "storageDomainId",
  storage_incarnation as "storageIncarnation",transcript_locator as "transcriptLocator",generation::text as generation,state,
  certification_receipt as "certificationReceipt",certifier_id::text as "certifierId",delegation_ref as "delegationRef",provenance,
  last_request_id as "lastRequestId",last_request_digest as "lastRequestDigest"`;
function mapError(error: unknown): RefusalCode {
  if (error instanceof Refusal) return error.code;
  if (error instanceof OperatorAuthorityError)
    return error.code === 'operator_authority_unavailable' ? 'unavailable' : 'inactive-certifier';
  const state = sqlStateOf(error);
  if (state && ['40001', '40P01', '55P03', '23505'].includes(state)) return 'retryable-conflict';
  return 'unavailable';
}
async function placements(tx: CoreTx, orgs: string[], gatewayId: string) {
  for (const org of [...new Set(orgs)].sort()) {
    const [row] = await tx.execute(
      sql`select org_id from public.org_binding_placement where org_id=${org}::uuid and gateway_id=${gatewayId}::uuid for share`,
    );
    if (!row) refuse('not-placed');
  }
}
function policyValid(policy: LockedPolicy | null, s: PolicySelector): policy is LockedPolicy {
  return (
    !!policy &&
    bytes(200).safeParse(policy.policyId).success &&
    /^[1-9][0-9]*$/.test(policy.revision) &&
    policy.actorId === s.actorId &&
    policy.ownerOrgId === s.ownerOrgId &&
    policy.gatewayId === s.gatewayId &&
    policy.environment === s.environment &&
    policy.canonicalKey === s.canonicalKey &&
    policy.actions.includes(s.action) &&
    !policy.revoked &&
    (policy.kind === 'owner' ||
      (policy.kind === 'delegate' && bytes(200).safeParse(policy.delegationRef).success))
  );
}
async function policyClock(tx: CoreTx, policy: LockedPolicy): Promise<string> {
  const [row] = await tx.execute<{
    at: string;
    eligible: boolean;
  }>(sql`with sampled as materialized (select clock_timestamp() as checked_at)
    select to_char(checked_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
      (${policy.notBefore}::timestamptz <= checked_at and checked_at < ${policy.expiresAt}::timestamptz) as eligible from sampled`);
  if (!row?.eligible) refuse('uncertified-delegate');
  return row.at;
}
async function expiresAfter(tx: CoreTx, expiry: string, at?: string): Promise<boolean> {
  const instant = at === undefined ? sql`clock_timestamp()` : sql`${at}::timestamptz`;
  const [row] = await tx.execute<{ valid: boolean }>(
    sql`select ${expiry}::timestamptz > ${instant} as valid`,
  );
  return row?.valid === true;
}
async function admitted<T>(
  host: object,
  s: Scope,
  operation: Operation,
  deps: AuthorityDependencies,
  grantee: string | undefined,
  work: (
    tx: CoreTx,
    policy: LockedPolicy,
    actorId: string,
    final: () => Promise<string>,
  ) => Promise<T>,
): Promise<T> {
  const identity = deps.readVerifiedHost(host);
  if (!identity || !uuid.safeParse(identity.actorId).success) refuse('inactive-certifier');
  if (identity.gatewayId !== s.gatewayId || identity.environment !== s.environment)
    refuse('target-scope-mismatch');
  return deps.transaction(async (tx) => {
    // Discover dependencies without taking locks. The final check below rejects a
    // newly introduced dependency rather than reacquiring an earlier lock family.
    const grantTable = relation(deps, 'gateway_session_authority_grants');
    const currentGrantees = () =>
      tx.execute<{ orgId: string }>(
        sql`select distinct grantee_org_id::text as "orgId" from ${grantTable} where ${predicate(s)} and not revoked and expires_at>clock_timestamp()`,
      );
    const required = new Set((await currentGrantees()).map((row) => row.orgId));
    if (grantee) required.add(grantee);
    await withOrgCoreTransaction(
      { tenantId: s.ownerOrgId, profileId: identity.actorId },
      tx,
      async (scoped) => {
        const rows = await readOperatorAuthorityForWriteInTx(
          scoped,
          s.ownerOrgId,
          identity.actorId,
        );
        // Compose the current canonical RBAC ceiling; designation remains an additional
        // policy decision. No new role or implicit platform/admin certifier is introduced.
        await composeFreshCapabilitiesFromAuthorityRows(rows, s.ownerOrgId, identity.actorId);
      },
    );
    const [gateway] = await tx.execute<{ channel: string }>(
      sql`select channel from public.gateway where id=${s.gatewayId}::uuid for share`,
    );
    if (!gateway || gateway.channel !== s.environment) refuse('target-scope-mismatch');
    await placements(tx, [s.ownerOrgId, ...required], s.gatewayId);
    for (const org of required) {
      const [active] = await tx.execute(
        sql`select id from public.organizations where id=${org}::uuid and status='active'`,
      );
      if (!active) refuse('not-placed');
    }
    const selector: PolicySelector = {
      actorId: identity.actorId,
      ownerOrgId: s.ownerOrgId,
      gatewayId: s.gatewayId,
      environment: s.environment,
      action: operation,
      canonicalKey: s.canonicalKey,
    };
    const locked = await deps.readLockedPolicy(tx, selector);
    if (!locked || !policyValid(locked.snapshot, selector)) refuse('uncertified-delegate');
    await policyClock(tx, locked.snapshot);
    const original = canonicalJson(locked.snapshot);
    const final = async () => {
      const nowRequired = await currentGrantees();
      if (nowRequired.some((row) => !required.has(row.orgId))) refuse('retryable-conflict');
      for (const org of required) {
        const [active] = await tx.execute(
          sql`select id from public.organizations where id=${org}::uuid and status='active'`,
        );
        if (!active) refuse('not-placed');
      }
      const current = await locked.validateBeforeCommit();
      if (!policyValid(current, selector) || canonicalJson(current) !== original)
        refuse('uncertified-delegate');
      return policyClock(tx, current);
    };
    return work(tx, locked.snapshot, identity.actorId, final);
  });
}
async function mutate(
  host: object,
  input: Mutation,
  operation: Operation,
  deps: AuthorityDependencies,
): Promise<MutationResult> {
  try {
    return await admitted(
      host,
      input,
      operation,
      deps,
      'granteeOrgId' in input ? input.granteeOrgId : undefined,
      async (tx, policy, actorId, final) => {
        // All absent identities and scoped request IDs participate in the same sorted
        // advisory family. Key/ID collisions and cross-resource request reuse serialize.
        const keys = [`key:${input.canonicalKey}`, `request:${input.requestId}`];
        if ('sessionId' in input) keys.push(`id:${input.sessionId}`);
        for (const item of keys.sort())
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${input.gatewayId + ':' + input.environment + ':' + item},221))`,
          );
        const certs = relation(deps, 'gateway_session_authority'),
          grants = relation(deps, 'gateway_session_authority_grants'),
          receipts = relation(deps, 'gateway_session_authority_receipts');
        const hash = digest(operation, input);
        const [oldReceipt] = await tx.execute<{ requestDigest: string; result: SessionReceipt }>(
          sql`select request_digest as "requestDigest",result from ${receipts} where logical_gateway_id=${input.gatewayId}::uuid and environment=${input.environment} and request_id=${input.requestId} for update`,
        );
        if (oldReceipt) {
          if (oldReceipt.requestDigest !== hash) refuse('request-conflict');
          if (
            oldReceipt.result.certifierId !== actorId ||
            oldReceipt.result.ownerOrgId !== input.ownerOrgId
          )
            refuse('uncertified-delegate');
          await final();
          return { status: 'committed' as const, receipt: oldReceipt.result };
        }
        const [current] = await tx.execute<Certificate>(
          sql`select ${certificateColumns} from ${certs} where ${predicate(input)} for update`,
        );
        if (
          current &&
          (current.ownerOrgId !== input.ownerOrgId ||
            ('sessionId' in input && current.sessionId !== input.sessionId))
        )
          refuse('conflicting-identity');
        if ('sessionId' in input) {
          const [occupied] = await tx.execute<{ canonicalKey: string }>(
            sql`select canonical_key as "canonicalKey" from ${certs} where logical_gateway_id=${input.gatewayId}::uuid and environment=${input.environment} and session_id=${input.sessionId} for update`,
          );
          if (occupied && occupied.canonicalKey !== input.canonicalKey)
            refuse('conflicting-identity');
        }
        if ((current?.generation ?? '0') !== input.expectedGeneration) refuse('stale-generation');
        if (operation !== 'certifySession' && !current) refuse('unknown-resource');
        const nextGeneration = (BigInt(current?.generation ?? '0') + 1n).toString();
        if (BigInt(nextGeneration) > 9223372036854775807n) refuse('invalid-input');
        let record = current;
        if (operation === 'certifySession') {
          const value = input as SessionInput;
          await tx.execute(sql`insert into ${certs}(logical_gateway_id,environment,canonical_key,session_id,owner_org_id,personal_owner_profile_id,storage_domain_id,storage_incarnation,transcript_locator,generation,state,certification_receipt,certifier_id,delegation_ref,provenance,last_request_id,last_request_digest)
          values (${value.gatewayId}::uuid,${value.environment},${value.canonicalKey},${value.sessionId},${value.ownerOrgId}::uuid,${value.personalOwnerProfileId}::uuid,${value.storageDomainId},${value.storageIncarnation},${value.transcriptLocator},${nextGeneration}::bigint,${value.state},${value.certificationReceipt},${actorId}::uuid,${policy.delegationRef},${JSON.stringify(value.provenance)}::jsonb,${value.requestId},${hash})
          on conflict(logical_gateway_id,environment,canonical_key) do update set personal_owner_profile_id=excluded.personal_owner_profile_id,storage_domain_id=excluded.storage_domain_id,storage_incarnation=excluded.storage_incarnation,transcript_locator=excluded.transcript_locator,generation=excluded.generation,state=excluded.state,certification_receipt=excluded.certification_receipt,certifier_id=excluded.certifier_id,delegation_ref=excluded.delegation_ref,provenance=excluded.provenance,last_request_id=excluded.last_request_id,last_request_digest=excluded.last_request_digest`);
          record = {
            ...value,
            generation: nextGeneration,
            certifierId: actorId,
            delegationRef: policy.delegationRef,
            lastRequestId: value.requestId,
            lastRequestDigest: hash,
          };
        } else {
          if (!record) refuse('unknown-resource');
          if (operation === 'certifySessionGrant') {
            const value = input as GrantInput;
            if (record.state !== 'certified')
              refuse(record.state === 'held' ? 'held-resource' : 'revoked-resource');
            if (
              value.granteeOrgId === value.ownerOrgId ||
              !(await expiresAfter(tx, value.expiresAt))
            )
              refuse('invalid-input');
            const matches = await tx.execute<{ grantId: string }>(
              sql`select grant_id as "grantId" from ${grants} where ${predicate(input)} and grantee_org_id=${value.granteeOrgId}::uuid and subject_id=${value.subjectId} and not revoked and expires_at>clock_timestamp() for update`,
            );
            if (matches.some((r) => r.grantId !== value.grantId)) refuse('conflicting-identity');
            await tx.execute(sql`insert into ${grants}(logical_gateway_id,environment,canonical_key,grant_id,owner_org_id,grantee_org_id,subject_id,resource_type,actions,fields,expires_at,revoked,certification_receipt)
            values (${value.gatewayId}::uuid,${value.environment},${value.canonicalKey},${value.grantId},${value.ownerOrgId}::uuid,${value.granteeOrgId}::uuid,${value.subjectId},'session',array[${sql.join(
              value.actions.map((a) => sql`${a}`),
              sql`, `,
            )}]::text[],array[${sql.join(
              value.fields.map((a) => sql`${a}`),
              sql`, `,
            )}]::text[],${value.expiresAt}::timestamptz,false,${value.certificationReceipt})
            on conflict(logical_gateway_id,environment,canonical_key,grant_id) do update set grantee_org_id=excluded.grantee_org_id,subject_id=excluded.subject_id,actions=excluded.actions,fields=excluded.fields,expires_at=excluded.expires_at,revoked=false,certification_receipt=excluded.certification_receipt`);
          } else {
            const value = input as RevokeInput;
            if (value.grantId) {
              const updated = await tx.execute(
                sql`update ${grants} set revoked=true,certification_receipt=${value.certificationReceipt} where ${predicate(input)} and grant_id=${value.grantId} returning grant_id`,
              );
              if (updated.length !== 1) refuse('unknown-resource');
            } else record = { ...record, state: 'revoked' };
          }
          await tx.execute(
            sql`update ${certs} set generation=${nextGeneration}::bigint,state=${record.state},last_request_id=${input.requestId},last_request_digest=${hash} where ${predicate(input)}`,
          );
        }
        if (!record) refuse('unknown-resource');
        const checkedAt = await final();
        if (
          operation === 'certifySessionGrant' &&
          !(await expiresAfter(tx, (input as GrantInput).expiresAt, checkedAt))
        )
          refuse('invalid-input');
        const receipt: SessionReceipt = {
          version: 1,
          operation,
          requestId: input.requestId,
          requestDigest: hash,
          gatewayId: input.gatewayId,
          environment: input.environment,
          ownerOrgId: input.ownerOrgId,
          canonicalKey: input.canonicalKey,
          sessionId: record.sessionId,
          generation: nextGeneration,
          state: record.state,
          ...('grantId' in input && input.grantId ? { grantId: input.grantId } : {}),
          certificationReceipt: input.certificationReceipt,
          certifierId: actorId,
          delegationRef: policy.delegationRef,
          provenance: input.provenance,
          certifierPolicyId: policy.policyId,
          certifierPolicyRevision: policy.revision,
          policyCheckedAt: checkedAt,
          committedAt: checkedAt,
        };
        const [stored] = await tx.execute<{ result: SessionReceipt }>(
          sql`insert into ${receipts}(logical_gateway_id,environment,request_id,request_digest,owner_org_id,canonical_key,generation,result) values (${input.gatewayId}::uuid,${input.environment},${input.requestId},${hash},${input.ownerOrgId}::uuid,${input.canonicalKey},${nextGeneration}::bigint,${JSON.stringify(receipt)}::jsonb) returning result`,
        );
        if (!stored) refuse('unavailable');
        // First response and recovery share PostgreSQL's exact stored representation,
        // including object-key ordering when serialized by the host.
        return { status: 'committed' as const, receipt: stored.result };
      },
    );
  } catch (error) {
    return { status: 'refused', code: mapError(error) };
  }
}

// TODO(handoff): All five exports are unused by shipping composition. Real verified
// host/policy writers, live allocation/read/publication adapters and retention need
// separately reviewed Tasks: minion-meta/proposals/2026-12-20-spec200-enforcement-owner-gates.md#l1-owner-decision-receipt--event-e6427
export async function certifySession(
  host: object,
  input: unknown,
  deps: AuthorityDependencies,
): Promise<MutationResult> {
  const parsed = sessionSchema.safeParse(input);
  return parsed.success
    ? mutate(host, parsed.data, 'certifySession', deps)
    : { status: 'refused', code: 'invalid-input' };
}
// TODO(handoff): Dormant grant store only; L2 must intersect current grantee and field policy. See owner-gates proposal's L1 receipt.
export async function certifySessionGrant(
  host: object,
  input: unknown,
  deps: AuthorityDependencies,
): Promise<MutationResult> {
  const parsed = grantSchema.safeParse(input);
  return parsed.success
    ? mutate(host, parsed.data, 'certifySessionGrant', deps)
    : { status: 'refused', code: 'invalid-input' };
}
// TODO(handoff): No real revocation writer is composed; later writers must prove the fence. See owner-gates proposal's L1 receipt.
export async function revokeSessionAuthority(
  host: object,
  input: unknown,
  deps: AuthorityDependencies,
): Promise<MutationResult> {
  const parsed = revokeSchema.safeParse(input);
  return parsed.success
    ? mutate(host, parsed.data, 'revokeSessionAuthority', deps)
    : { status: 'refused', code: 'invalid-input' };
}
async function read(
  host: object,
  input: unknown,
  byId: boolean,
  deps: AuthorityDependencies,
): Promise<ReadResult> {
  const parsed = (byId ? idSchema : keySchema).safeParse(input);
  if (!parsed.success) return { status: 'conflict' };
  try {
    const value = parsed.data;
    const hostIdentity = deps.readVerifiedHost(host);
    if (!hostIdentity) refuse('inactive-certifier');
    if (
      hostIdentity.gatewayId !== value.gatewayId ||
      hostIdentity.environment !== value.environment
    )
      refuse('target-scope-mismatch');
    // ID resolution is exact and returns no data before locked admission. No key
    // fallback is possible. The identity is rechecked under the resource lock.
    const lookup = 'sessionId' in value ? value.sessionId : value.canonicalKey;
    return await deps.transaction(async (tx) => {
      const certs = relation(deps, 'gateway_session_authority');
      const [index] = await tx.execute<{ canonicalKey: string; ownerOrgId: string }>(
        sql`select canonical_key as "canonicalKey",owner_org_id::text as "ownerOrgId" from ${certs} where logical_gateway_id=${value.gatewayId}::uuid and environment=${value.environment} and ${byId ? sql`session_id=${lookup}` : sql`canonical_key=${lookup}`}`,
      );
      // An unknown ID cannot supply a canonical key for policy admission. Fail
      // closed rather than treating that ID as a candidate key or alternate index.
      if (byId && !index) refuse('unknown-resource');
      const s: Scope = { ...value, canonicalKey: index?.canonicalKey ?? lookup };
      // Reuse this server-owned transaction; never nest a new DB transaction.
      return admitted(
        host,
        s,
        byId ? 'readCertifiedSessionById' : 'readCertifiedSessionByKey',
        { ...deps, transaction: (fn) => fn(tx) },
        undefined,
        async (current, policy, actorId, final) => {
          await current.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${s.gatewayId + ':' + s.environment + ':key:' + s.canonicalKey},221))`,
          );
          const [record] = await current.execute<Certificate>(
            sql`select ${certificateColumns} from ${certs} where logical_gateway_id=${s.gatewayId}::uuid and environment=${s.environment} and ${byId ? sql`session_id=${lookup}` : sql`canonical_key=${lookup}`} for share`,
          );
          if (
            record &&
            (record.ownerOrgId !== s.ownerOrgId ||
              record.canonicalKey !== s.canonicalKey ||
              (byId && record.sessionId !== lookup))
          )
            refuse('conflicting-identity');
          if (!record) {
            await final();
            return { status: 'absent' } as const;
          }
          if (record.state !== 'certified') {
            await final();
            return { status: record.state };
          }
          const grants = await current.execute<Record<string, unknown>>(
            sql`select logical_gateway_id::text as "gatewayId",environment,canonical_key as "canonicalKey",owner_org_id::text as "ownerOrgId",grant_id as "grantId",grantee_org_id::text as "granteeOrgId",subject_id as "subjectId",resource_type as "resourceType",actions,fields,expires_at::text as "expiresAt",revoked,certification_receipt as "certificationReceipt" from ${relation(deps, 'gateway_session_authority_grants')} where ${predicate(s)} order by grant_id for share`,
          );
          // Historical grants are returned only to the admitted certifier; eligibility
          // of any grantee remains a separate L2 decision, never a permit here.
          await final();
          return { status: 'certified' as const, record: { ...record, grants: [...grants] } };
        },
      );
    });
  } catch (error) {
    const code = mapError(error);
    return {
      status: ['not-placed', 'target-scope-mismatch', 'conflicting-identity'].includes(code)
        ? 'conflict'
        : 'unavailable',
    };
  }
}
// TODO(handoff): Evidence only, no transcript opener or live publication permit. See owner-gates proposal's L1 receipt.
export function readCertifiedSessionByKey(
  host: object,
  input: unknown,
  deps: AuthorityDependencies,
) {
  return read(host, input, false, deps);
}
// TODO(handoff): Exact ID index only; later adapters must revalidate before publication. See owner-gates proposal's L1 receipt.
export function readCertifiedSessionById(
  host: object,
  input: unknown,
  deps: AuthorityDependencies,
) {
  return read(host, input, true, deps);
}
