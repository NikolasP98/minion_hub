import { createHash, verify, type KeyObject } from 'node:crypto';
import { DraftError } from './stock-cost-restatement-draft.logic';

export const costReaderProtocol = 'stock-cost-projection-v3';
export const requiredCostReaders = [
  'append-and-cancel',
  'bin-rebuild-and-integrity',
  'stock-as-posted-and-comparison',
  'receipt-line-comparison',
  'signed-count-adjustment-series',
  'catalog-and-formula-estimates',
  'accrual-and-commitments',
  'finance-as-posted-and-operational-cogs',
  'pos-audit-and-export',
  'agent-stock-export',
  'cache-and-mixed-writers',
  'direct-role-and-maintenance-boundary',
] as const;

type Evidence = { id: string; proofSha256: string };
export type ReaderCoverage = {
  protocol: string;
  releaseRef: string;
  readers: readonly Evidence[];
};

export const costDeploymentAudiences = [
  'web-and-still-reachable-revisions',
  'netcup-job-and-retry-workers',
  'direct-db-writers-and-maintenance',
] as const;

type DeploymentAudience = (typeof costDeploymentAudiences)[number];
export type CostDeploymentEvidence = {
  releaseRef: string;
  coverageSha256: string;
  validUntil: string;
  processEvidence: Readonly<Record<DeploymentAudience, string>>;
};

/** The reviewed intent is the same on admission and on read-only recovery. */
export type CostActivationIntent = {
  draftId: string;
  operationKey: string;
  reviewedDraftSha256: string;
  reviewedPayloadSha256: string;
  reviewedSourceSha256: string;
  reviewedPolicySha256: string;
  reviewedCoverageSha256: string;
};

const operationUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function activationIntentHash(org: string, actorId: string, req: CostActivationIntent) {
  const digests = [
    req.reviewedDraftSha256,
    req.reviewedPayloadSha256,
    req.reviewedSourceSha256,
    req.reviewedPolicySha256,
    req.reviewedCoverageSha256,
  ];
  if (
    ![req.draftId, req.operationKey].every((id) => operationUuid.test(id)) ||
    !digests.every((hash) => hex.test(hash))
  ) {
    throw new DraftError('invalid_draft');
  }
  return createHash('sha256')
    .update(JSON.stringify([org, actorId, req.draftId, req.operationKey, ...digests]))
    .digest('hex');
}

export type StoredCostActivation = {
  id: string;
  intent_hash: string;
  activated_at_utc: string;
};

/** Data projection only. The caller must scope by tenant, actor and operation key. */
export function committedCostActivationReceipt(
  prior: StoredCostActivation | undefined,
  expectedIntent: string,
  operationKey: string,
) {
  if (!prior) return null;
  if (prior.intent_hash !== expectedIntent) throw new DraftError('key_reuse');
  return Object.freeze({
    activationId: prior.id,
    operationKey,
    activatedAt: prior.activated_at_utc,
    state: 'activated' as const,
  });
}

const authenticatedPins = new WeakSet<object>();
const hex = /^[a-f0-9]{64}$/;
declare const deployedPinBrand: unique symbol;
export type DeployedCostReaderPin = Readonly<CostDeploymentEvidence> & { [deployedPinBrand]: true };

export function costDeploymentEvidenceBytes(evidence: CostDeploymentEvidence) {
  return Buffer.from(
    JSON.stringify([
      'minion-stock-cost-deployment-pin-v3',
      costReaderProtocol,
      evidence.releaseRef,
      evidence.coverageSha256,
      evidence.validUntil,
      costDeploymentAudiences.map((audience) => [audience, evidence.processEvidence[audience]]),
    ]),
  );
}

/**
 * Server-only admission. The eventual transport must obtain the verification
 * key from trusted release-operator configuration, never from request fields.
 * This verifies an independent signed observation, not live deployment state.
 * TODO(handoff): provision a trusted deployment verifier and pin distribution
 * in the reviewed Home transport. There is no configured issuer in this patch.
 */
export function verifyCostDeploymentEvidence(
  evidence: CostDeploymentEvidence,
  signature: Uint8Array,
  trustedReleaseKey: KeyObject,
): DeployedCostReaderPin {
  const expiry = Date.parse(evidence.validUntil);
  const now = Date.now();
  if (
    trustedReleaseKey.type !== 'public' ||
    trustedReleaseKey.asymmetricKeyType !== 'ed25519' ||
    !/^[a-f0-9]{40}$/.test(evidence.releaseRef) ||
    !hex.test(evidence.coverageSha256) ||
    !Number.isFinite(expiry) ||
    expiry <= now ||
    expiry - now > 3_600_000 ||
    !evidence.processEvidence ||
    Object.keys(evidence.processEvidence).length !== costDeploymentAudiences.length ||
    !costDeploymentAudiences.every((audience) => hex.test(evidence.processEvidence[audience])) ||
    !verify(null, costDeploymentEvidenceBytes(evidence), trustedReleaseKey, signature)
  )
    throw new DraftError('reader_coverage');
  const pin = Object.freeze({
    ...evidence,
    processEvidence: Object.freeze({ ...evidence.processEvidence }),
  }) as DeployedCostReaderPin;
  authenticatedPins.add(pin);
  return pin;
}

// Coverage binds a signed independent deployment observation supplied by the
// server. Passing the caller's own valid hash into two arguments is insufficient.
export function assertCostReaderCoverage(
  coverage: ReaderCoverage,
  reviewedSha256: string,
  deployed?: DeployedCostReaderPin,
) {
  if (
    !deployed ||
    !authenticatedPins.has(deployed) ||
    Date.parse(deployed.validUntil) <= Date.now() ||
    deployed.releaseRef !== coverage.releaseRef ||
    deployed.coverageSha256 !== reviewedSha256
  )
    throw new DraftError('reader_coverage');
  const readers = [...coverage.readers].sort((a, b) => a.id.localeCompare(b.id, 'en'));
  const ids = [...requiredCostReaders].sort((a, b) => a.localeCompare(b, 'en'));
  if (
    coverage.protocol !== costReaderProtocol ||
    !/^[a-f0-9]{40}$/.test(coverage.releaseRef) ||
    readers.length !== ids.length ||
    readers.some((r, i) => r.id !== ids[i] || !hex.test(r.proofSha256))
  )
    throw new DraftError('reader_coverage');
  const evidence = {
    protocol: coverage.protocol,
    releaseRef: coverage.releaseRef,
    readers: readers.map(({ id, proofSha256 }) => ({ id, proofSha256 })),
  };
  const hash = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
  if (hash !== reviewedSha256) throw new DraftError('reader_coverage');
  return evidence;
}
