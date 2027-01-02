// Decision logic for a trusted status publisher. This module never calls an API
// or executes candidate code.
import { createHash } from 'node:crypto';

export const context = 'production-migration-compatibility-freshness';
const environment = 'Production – minion-hub';
const retryAfter = 40 * 60_000;
const validSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validTimestamp = (value) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value);
const vercel = (entry) => entry.creator?.id === 35613825 && entry.creator.login === 'vercel[bot]';
const actions = (status) => status.creator?.id === 41898282 && status.creator.login === 'github-actions[bot]';
const noUpdate = { run: false, status: null };

function latestUnique(entries) {
  if (entries.length === 0 || entries.some((entry) => !validTimestamp(entry.created_at))) return null;
  const dates = entries.map((entry) => entry.created_at).sort();
  const latest = entries.filter((entry) => entry.created_at === dates.at(-1));
  return latest.length === 1 ? latest[0] : null;
}

export function canonicalDeployment(deployments) {
  const deployment = latestUnique(deployments.filter((entry) =>
    entry.environment === environment && entry.task === 'deploy' && vercel(entry)));
  if (
    !deployment || deployment.original_environment !== environment || deployment.transient_environment !== false ||
    !validId(deployment.id) || !validSha(deployment.sha)
  ) return null;
  return deployment;
}

// statuses must have been read from the selected deployment's own endpoint.
export function currentReceipt(deployments, statuses) {
  const deployment = canonicalDeployment(deployments);
  if (!deployment) return null;
  const status = latestUnique(statuses);
  if (!status || status.state !== 'success' || status.environment !== environment || !vercel(status) || !validId(status.id)) return null;
  return { deployment: deployment.id, status: status.id, source: deployment.sha };
}

export function pinMerge({ pr, merge, master, receipt, sourceOnMaster }) {
  if (pr.state !== 'open' || pr.base?.ref !== 'master' || !validId(pr.number) || !validSha(pr.head?.sha)) return null;
  const base = validSha(master) ? master : null;
  const head = pr.head.sha;
  const testedMerge =
    base && validSha(merge?.sha) && merge.sha === pr.merge_commit_sha &&
    merge.parents?.length === 2 && merge.parents[0].sha === base && merge.parents[1].sha === head
      ? merge.sha : null;
  const stable = sourceOnMaster && validId(receipt?.deployment) && validId(receipt.status) && validSha(receipt.source)
    ? { deployment: receipt.deployment, status: receipt.status, source: receipt.source } : null;
  return { number: pr.number, head, base, merge: testedMerge, receipt: stable };
}

function fingerprint(pin) {
  return createHash('sha256').update(JSON.stringify([
    pin.number, pin.head, pin.base, pin.merge, pin.pendingMerge, pin.receipt?.deployment, pin.receipt?.status, pin.receipt?.source,
  ])).digest('hex');
}

function statusFor(pin, state, evaluating = false) {
  const description = `Hub migration evidence ${fingerprint(pin)}${evaluating ? ' running' : ''}`;
  return { context, state, sha: pin.merge ?? pin.pendingMerge, description };
}

export function planRecovery(pin, latestStatus, now) {
  if (!pin?.merge && !pin?.pendingMerge) return noUpdate;
  const pending = statusFor(pin, 'pending');
  const evaluating = statusFor(pin, 'pending', true);
  const trusted = latestStatus?.context === context && latestStatus.sha === pending.sha && actions(latestStatus);
  const matches = trusted && latestStatus.description === pending.description;

  if (matches && (latestStatus.state === 'success' || latestStatus.state === 'failure')) return noUpdate;
  if (!pin.merge || !pin.receipt) return { run: false, status: matches && latestStatus.state === 'pending' ? null : pending };

  if (trusted && latestStatus.state === 'pending' && latestStatus.description === evaluating.description &&
      now - Date.parse(latestStatus.created_at) < retryAfter) return noUpdate;
  return { run: true, status: evaluating };
}

const incompatibleSqlstates = new Set(['22P02', '23502', '23503', '23505', '42601', '42703', '42P01', '42804', '42883']);

export function classifyReplay({ result, incompatible, sqlstate }) {
  const conclusive = incompatible === 'true' || incompatibleSqlstates.has(sqlstate);
  if (result === 'failure' && conclusive) return 'incompatible';
  if (result === 'success' && !conclusive && !sqlstate) return 'compatible';
  return 'transient';
}

export function settleRecovery(started, live, verdict) {
  if (!live?.merge && !live?.pendingMerge) return noUpdate;
  if (!started?.merge || !started.receipt || fingerprint(started) !== fingerprint(live)) {
    return { run: Boolean(live.merge && live.receipt), status: statusFor(live, 'pending') };
  }
  const state = verdict === 'compatible' ? 'success' : verdict === 'incompatible' ? 'failure' : 'pending';
  return { run: false, status: statusFor(live, state) };
}
