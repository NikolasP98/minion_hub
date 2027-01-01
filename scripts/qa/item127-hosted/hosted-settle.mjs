import assert from 'node:assert/strict';
import { classifyReplay, planRecovery, settleRecovery } from '../migration-freshness.mjs';

const pin = {
  number: 1704,
  head: '8e6d1dc2c5a8d601256c01c1333f9eca8871210e',
  base: '78b3d4209fbefa93d53e89967014c980d48be064',
  merge: '63f355ba8465b20a5b570f7b91dfa636592a4f4d',
  receipt: { deployment: 1, status: 2, source: '78b3d4209fbefa93d53e89967014c980d48be064' },
};
const creator = { login: 'github-actions[bot]', id: 41898282 };
for (const [scenario, expectedResult, expectedCode, state, retry] of [
  ['INCOMPATIBLE', 'failure', '23502', 'failure', false],
  ['TRANSIENT', 'failure', '55P03', 'pending', true],
  ['RETRY', 'success', '', 'success', false],
]) {
  const result = process.env[scenario + '_RESULT'];
  const sqlstate = process.env[scenario + '_SQLSTATE'];
  console.log(scenario, result, sqlstate || 'no SQLSTATE');
  assert.equal(result, expectedResult);
  assert.equal(sqlstate, expectedCode);
  const { status } = settleRecovery(pin, pin, classifyReplay({ result, sqlstate }));
  assert.equal(status.sha, pin.merge);
  assert.equal(status.state, state);
  assert.equal(planRecovery(pin, { ...status, creator }, Date.now()).run, retry);
}
