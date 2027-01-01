import assert from 'node:assert/strict';
import test from 'node:test';
import {
  context, currentReceipt, pinMerge, planRecovery, settleRecovery,
} from './migration-freshness.mjs';

const sha = (digit) => digit.repeat(40);
const env = 'Production – minion-hub';
const vercel = { id: 35613825, login: 'vercel[bot]' };
const actions = { id: 41898282, login: 'github-actions[bot]' };
const receipt = { deployment: 10, status: 20, source: sha('1') };
const changed = { ...receipt, deployment: 11, status: 21 };
const pr = { number: 123, state: 'open', head: { sha: sha('2') }, base: { ref: 'master' }, merge_commit_sha: sha('3') };
const merge = { sha: sha('3'), parents: [{ sha: sha('1') }, { sha: sha('2') }] };
const input = { pr, merge, master: sha('1'), receipt, sourceOnMaster: true };
const pinned = pinMerge(input);
const now = Date.parse('2026-12-28T05:00:00Z');
const last = (action, at = now) => ({
  ...action.status, creator: actions, created_at: new Date(at).toISOString(),
});

test('canonical receipt uses only the unique latest project proof', () => {
  const canonical = {
    id: 10, sha: sha('1'), environment: env, original_environment: env,
    task: 'deploy', transient_environment: false, creator: vercel, created_at: '2026-12-28T04:59:01Z',
  };
  const legacy = { ...canonical, id: 9, environment: 'Production', original_environment: 'Production', created_at: '2026-12-28T04:59:00Z' };
  const preview = { ...canonical, id: 30, environment: 'Preview – minion-hub', created_at: '2026-12-28T04:59:04Z' };
  const success = { id: 20, state: 'success', environment: env, creator: vercel, created_at: '2026-12-28T04:59:02Z' };
  assert.deepEqual(currentReceipt([preview, legacy, canonical], [success]), receipt);
  assert.equal(currentReceipt([legacy, preview], [success]), null);
  assert.equal(currentReceipt([canonical, { ...canonical, id: 12 }], [success]), null);
  assert.equal(currentReceipt([canonical], [success, { ...success, id: 21, state: 'failure', created_at: '2026-12-28T04:59:03Z' }]), null);
  assert.equal(currentReceipt([canonical], [{ ...success, creator: actions }]), null);
});

test('missing status on an existing active PR queues exact qualification with pending first', () => {
  const plan = planRecovery(pinned, null, now);
  assert.equal(plan.run, true);
  assert.equal(plan.status.state, 'pending');
  assert.equal(plan.status.context, context);
  assert.equal(plan.status.sha, pr.merge_commit_sha);
  assert.equal(pinned.head, pr.head.sha);
  assert.equal(pinned.base, input.master);
  assert.deepEqual(pinned.receipt, receipt);
});

test('a deployment after earlier green invalidates evidence on the same PR merge SHA', () => {
  const green = last(settleRecovery(pinned, pinned, 'compatible'));
  const live = pinMerge({ ...input, receipt: changed });
  const action = planRecovery(live, green, now);
  assert.equal(action.run, true);
  assert.equal(action.status.state, 'pending');
  assert.equal(action.status.sha, green.sha);
  assert.notEqual(action.status.description, green.description);
});

test('a deployment during qualification cannot settle the obsolete run green', () => {
  const live = pinMerge({ ...input, receipt: changed });
  const action = settleRecovery(pinned, live, 'compatible');
  assert.equal(action.status.state, 'pending');
  assert.equal(action.run, true);
  assert.equal(action.status.sha, live.merge);
  assert.equal(planRecovery(live, last(action), now).run, true);
});

test('duplicate receipt notifications coalesce pending and final evidence', () => {
  assert.equal(planRecovery(pinned, last(planRecovery(pinned, null, now)), now).run, false);
  assert.equal(planRecovery(pinned, last(settleRecovery(pinned, pinned, 'compatible')), now).run, false);
  assert.equal(planRecovery(pinned, { ...last(settleRecovery(pinned, pinned, 'compatible')), creator: { id: 7 } }, now).run, true);
});

test('head movement and base movement require GitHub’s current exact test merge', () => {
  const afterHead = { ...input, pr: { ...pr, head: { sha: sha('4') } } };
  const staleHead = pinMerge(afterHead);
  assert.equal(staleHead.merge, null);
  const action = settleRecovery(pinned, staleHead, 'compatible');
  assert.equal(action.status, null);
  assert.equal(action.run, false);
  const priorRef = settleRecovery(pinned, { ...staleHead, pendingMerge: pinned.merge }, 'compatible');
  assert.equal(priorRef.status.sha, pinned.merge);
  assert.equal(priorRef.status.state, 'pending');
  assert.equal(priorRef.run, false);

  const afterBase = { ...input, master: sha('5') };
  assert.equal(pinMerge(afterBase).merge, null);
  const newMerge = { sha: sha('6'), parents: [{ sha: sha('5') }, { sha: sha('2') }] };
  const live = pinMerge({ ...afterBase, pr: { ...pr, merge_commit_sha: sha('6') }, merge: newMerge });
  assert.equal(settleRecovery(pinned, live, 'compatible').status.sha, newMerge.sha);
  assert.equal(settleRecovery(pinned, live, 'compatible').status.state, 'pending');
});

test('a conclusive incompatibility stays failed and is eligible again only after new inputs', () => {
  const failed = settleRecovery(pinned, pinned, 'incompatible');
  assert.equal(failed.status.state, 'failure');
  assert.equal(planRecovery(pinned, last(failed), now + 60 * 60_000).run, false);
  assert.equal(planRecovery(pinMerge({ ...input, receipt: changed }), last(failed), now).run, true);
});

test('a transient failure stays pending and allows the next automatic reconciliation', () => {
  const temporary = settleRecovery(pinned, pinned, 'transient');
  assert.equal(temporary.status.state, 'pending');
  assert.equal(planRecovery(pinned, last(temporary), now).run, true);
  assert.equal(planRecovery(pinned, last(planRecovery(pinned, null, now)), now + 45 * 60_000).run, true);
});

test('missing live receipt fails closed and closed PRs produce no write', () => {
  const waiting = pinMerge({ ...input, receipt: null });
  const action = settleRecovery(pinned, waiting, 'compatible');
  assert.equal(action.status.state, 'pending');
  assert.equal(action.run, false);
  assert.deepEqual(settleRecovery(pinned, pinMerge({ ...input, pr: { ...pr, state: 'closed' } }), 'compatible'), {
    run: false, status: null,
  });
});
