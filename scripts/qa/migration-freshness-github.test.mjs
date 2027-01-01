import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { context } from './migration-freshness.mjs';

const controller = fileURLToPath(new URL('./migration-freshness-github.mjs', import.meta.url));
const hash = (letter) => letter.repeat(40);
const base = hash('a'), head = hash('b'), merge = hash('c');
const mock = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.env.MOCK_STATE;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const method = args[args.indexOf('--method') + 1];
const path = args.find(x => x.startsWith('repos/NikolasP98/minion_hub/')).split('?')[0].slice('repos/NikolasP98/minion_hub/'.length);
let result;
if (method === 'POST' && path.startsWith('statuses/')) {
  if (state.writeUnavailable) process.exit(1);
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  const sha = path.split('/')[1];
  result = { ...payload, id: state.writes.length + 1, creator: { login: 'github-actions[bot]', id: 41898282 }, created_at: new Date().toISOString() };
  state.writes.push({ ...result, sha });
  if (payload.state === 'success' && state.bumpDuringWrite) {
    state.deployment += 1;
    state.bumpDuringWrite = false;
  }
  fs.writeFileSync(file, JSON.stringify(state));
} else if (path === 'pulls') {
  result = [state.pr];
} else if (path === 'pulls/123') {
  result = state.pr;
} else if (path === 'git/ref/heads/master') {
  result = { object: { sha: state.base } };
} else if (path === 'git/ref/pull/123/merge') {
  if (state.refUnavailable) process.exit(1);
  result = state.ref ?? { ref: 'refs/pull/123/merge', object: { type: 'commit', sha: state.pr.merge_commit_sha } };
} else if (path.startsWith('git/commits/')) {
  if (state.mergeUnavailable) {
    process.stderr.write('HTTP 404: test merge temporarily unavailable');
    process.exit(1);
  }
  result = { sha: state.pr.merge_commit_sha, parents: [{ sha: state.base }, { sha: state.pr.head.sha }] };
} else if (path === 'deployments') {
  result = [{ id: state.deployment, sha: state.base, environment: 'Production – minion-hub', original_environment: 'Production – minion-hub', task: 'deploy', transient_environment: false, created_at: '2026-12-28T04:00:00Z', creator: { login: 'vercel[bot]', id: 35613825 } }];
} else if (path.startsWith('deployments/')) {
  result = [{ id: state.deployment + 100, state: 'success', environment: 'Production – minion-hub', created_at: '2026-12-28T04:01:00Z', creator: { login: 'vercel[bot]', id: 35613825 } }];
} else if (path.startsWith('compare/')) {
  result = { status: 'identical' };
} else if (path.startsWith('commits/') && path.endsWith('/statuses')) {
  const sha = path.split('/')[1];
  result = state.writes.filter(status => status.sha === sha).reverse();
} else {
  throw Error('Unexpected mocked ' + method + ' ' + path);
}
process.stdout.write(JSON.stringify(args.includes('--slurp') ? [result] : result));
`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hub-freshness-'));
  t.after(() => rmSync(root, { recursive: true }));
  const stateFile = join(root, 'state.json');
  const output = join(root, 'output');
  const gh = join(root, 'gh');
  writeFileSync(gh, mock);
  chmodSync(gh, 0o755);
  const current = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  const store = (patch) => writeFileSync(stateFile, JSON.stringify({ ...current(), ...patch }));
  writeFileSync(stateFile, JSON.stringify({
    base, deployment: 1, writes: [],
    pr: { number: 123, state: 'open', base: { ref: 'master' }, head: { sha: head }, merge_commit_sha: merge },
  }));
  function run(command, arg, env = {}) {
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [controller, command, arg], {
      env: {
        PATH: `${root}:${process.env.PATH}`, MOCK_STATE: stateFile, GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: 'NikolasP98/minion_hub', GITHUB_REF: 'refs/heads/master', GITHUB_RUN_ID: '12345',
        ...env,
      },
      encoding: 'utf8',
    });
    const outputs = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => {
      const index = line.indexOf('=');
      return [line.slice(0, index), line.slice(index + 1)];
    }));
    return { ...result, outputs };
  }
  return { current, store, run };
}

test('trusted adapter pins a formerly missing check and writes only to the verified test merge', (t) => {
  const { run, current } = fixture(t);
  assert.deepEqual(run('list', '').outputs, { prs: '[123]', present: 'true' });
  const prepare = run('prepare', '123');
  assert.equal(prepare.status, 0, prepare.stderr);
  assert.equal(prepare.outputs.qualify, 'true');
  assert.equal(prepare.outputs.receipt, `1:101:${base}`);
  assert.deepEqual(current().writes.map(({ sha, context, state }) => [sha, context, state]), [[merge, context, 'pending']]);
  assert.equal(run('prepare', '123').outputs.qualify, 'false');
  assert.equal(run('settle', prepare.outputs.pin, { REPLAY_RESULT: 'success' }).status, 0);
  assert.deepEqual(current().writes.map(({ state }) => state), ['pending', 'success']);
  assert.equal(run('prepare', '123').outputs.qualify, 'false');
});

test('a new receipt revokes green and a later stale successful job cannot clear pending', (t) => {
  const { run, current, store } = fixture(t);
  const original = run('prepare', '123');
  run('settle', original.outputs.pin, { REPLAY_RESULT: 'success' });
  store({ deployment: 2 });
  const fresh = run('prepare', '123');
  assert.equal(fresh.outputs.receipt, `2:102:${base}`);
  assert.equal(fresh.outputs.qualify, 'true');
  run('settle', original.outputs.pin, { REPLAY_RESULT: 'success' });
  assert.equal(current().writes.at(-1).state, 'pending');
  run('settle', fresh.outputs.pin, { REPLAY_RESULT: 'success' });
  assert.equal(current().writes.at(-1).state, 'success');
});

test('a new receipt during publication replaces the result with pending', (t) => {
  const { run, current, store } = fixture(t);
  const { outputs } = run('prepare', '123');
  store({ bumpDuringWrite: true });
  run('settle', outputs.pin, { REPLAY_RESULT: 'success' });
  assert.deepEqual(current().writes.map(({ state }) => state), ['pending', 'success', 'pending']);
  assert.equal(run('prepare', '123').outputs.qualify, 'true');
});

test('trusted status write distinguishes a conclusive replay failure from a retry', (t) => {
  const { run, current } = fixture(t);
  const { outputs } = run('prepare', '123');
  run('settle', outputs.pin, { REPLAY_RESULT: 'failure', REPLAY_SQLSTATE: '55P03' });
  assert.equal(current().writes.at(-1).state, 'pending');
  assert.equal(run('prepare', '123').outputs.qualify, 'true');
  run('settle', outputs.pin, { REPLAY_RESULT: 'failure', REPLAY_SQLSTATE: '23502' });
  assert.equal(current().writes.at(-1).state, 'failure');
  assert.equal(run('prepare', '123').outputs.qualify, 'false');
});

test('off-master publisher and a stale wake source cannot report', (t) => {
  const { run, current } = fixture(t);
  const offMaster = run('prepare', '123', { GITHUB_REF: 'refs/pull/123/merge' });
  assert.equal(offMaster.status, 1);
  assert.match(offMaster.stderr, /trusted Hub master/);
  assert.deepEqual(run('list', '', { SIGNAL_SOURCE: hash('f') }).outputs, { prs: '[]', present: 'false' });
  assert.equal(current().writes.length, 0);
});

test('an unreadable test merge replaces earlier green on its verified PR ref and recovers on the newest merge', (t) => {
  const { run, current, store } = fixture(t);
  const original = run('prepare', '123');
  run('settle', original.outputs.pin, { REPLAY_RESULT: 'success' });

  // The PR payload can move ahead of GitHub's merge object. The independently
  // read PR merge ref still identifies the commit carrying the old green.
  const latest = hash('d');
  store({
    deployment: 2,
    pr: { ...current().pr, merge_commit_sha: latest },
    mergeUnavailable: true,
    ref: { ref: 'refs/pull/123/merge', object: { type: 'commit', sha: merge } },
  });
  const unavailable = run('prepare', '123');
  assert.equal(unavailable.status, 0, unavailable.stderr);
  assert.equal(unavailable.outputs.qualify, 'false');
  assert.deepEqual(current().writes.map(({ sha, state }) => [sha, state]), [
    [merge, 'pending'], [merge, 'success'], [merge, 'pending'],
  ]);

  store({ mergeUnavailable: false, ref: null });
  const fresh = run('prepare', '123');
  assert.equal(fresh.outputs.qualify, 'true');
  assert.equal(run('settle', fresh.outputs.pin, { REPLAY_RESULT: 'success' }).status, 0);
  assert.deepEqual(current().writes.slice(-2).map(({ sha, state }) => [sha, state]), [
    [latest, 'pending'], [latest, 'success'],
  ]);
});

test('no status is written to the source head or an unverified merge when both GitHub reads fail', (t) => {
  const { run, current, store } = fixture(t);
  store({ mergeUnavailable: true, refUnavailable: true });
  const unavailable = run('prepare', '123');
  assert.equal(unavailable.status, 0, unavailable.stderr);
  assert.equal(unavailable.outputs.qualify, 'false');
  assert.match(unavailable.stderr, /hold admission/i);
  assert.deepEqual(current().writes, []);
});

test('an unavailable status writer holds admission and a subsequent reconcile retries', (t) => {
  const { run, current, store } = fixture(t);
  const original = run('prepare', '123');
  run('settle', original.outputs.pin, { REPLAY_RESULT: 'success' });
  store({ deployment: 2, writeUnavailable: true });

  const blocked = run('prepare', '123');
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /hold admission/i);
  assert.deepEqual(blocked.outputs, {});
  assert.equal(current().writes.at(-1).state, 'success');

  store({ writeUnavailable: false });
  assert.equal(run('prepare', '123').outputs.qualify, 'true');
  assert.equal(current().writes.at(-1).state, 'pending');
});
