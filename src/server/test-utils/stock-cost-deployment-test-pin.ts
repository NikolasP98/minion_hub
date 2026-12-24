import { generateKeyPairSync, sign } from 'node:crypto';
import {
  type CostDeploymentEvidence,
  costDeploymentEvidenceBytes,
  verifyCostDeploymentEvidence,
} from '../services/stock-cost-activation.contract';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
export function syntheticStockDeploymentPin(releaseRef: string, coverageSha256: string) {
  const evidence: CostDeploymentEvidence = {
    releaseRef,
    coverageSha256,
    validUntil: new Date(Date.now() + 300_000).toISOString(),
    processEvidence: {
      'web-and-still-reachable-revisions': '1'.repeat(64),
      'netcup-job-and-retry-workers': '2'.repeat(64),
      'direct-db-writers-and-maintenance': '3'.repeat(64),
    },
  };
  return verifyCostDeploymentEvidence(
    evidence,
    sign(null, costDeploymentEvidenceBytes(evidence), privateKey),
    publicKey,
  );
}
