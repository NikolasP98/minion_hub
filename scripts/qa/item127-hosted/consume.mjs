import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [hub, receipts] = process.argv.slice(2);
const { classifyReplay, planRecovery, settleRecovery, context } = await import(
  pathToFileURL(join(hub, 'scripts/qa/migration-freshness.mjs'))
);

const sha = (c) => c.repeat(40);
const pin = {
  number: 123,
  head: sha('a'),
  base: sha('b'),
  merge: sha('c'),
  receipt: { deployment: 1, status: 2, source: sha('b') },
};
const creator = { login: 'github-actions[bot]', id: 41898282 };
const results = new Map(readFileSync(join(receipts, 'recovery-e7543-postgres-summary.log'), 'utf8')
  .trim().split('\n').filter((line) => line.includes('\t')).map((line) => line.split('\t')));

for (const [label, expectedState, retry] of [
  ['incompatible', 'failure', false],
  ['transient', 'pending', true],
  ['retry', 'success', false],
]) {
  const exitCode = results.get(label);
  assert.equal(exitCode, label === 'retry' ? '0' : '1');
  const line = readFileSync(join(receipts, `recovery-e7543-${label}.output`), 'utf8').trim();
  assert.equal(line, { incompatible: 'sqlstate=23502', transient: 'sqlstate=55P03', retry: '' }[label]);
  const verdict = classifyReplay({ result: exitCode === '0' ? 'success' : 'failure', sqlstate: line.split('=')[1] });
  const { status } = settleRecovery(pin, pin, verdict);
  assert.equal(status.context, context);
  assert.equal(status.state, expectedState);
  assert.equal(status.sha, pin.merge);
  assert.equal(planRecovery(pin, { ...status, creator }, Date.now()).run, retry);
  console.log(`${label}: ${status.state}, automatic reconciliation retries: ${retry}`);
}
